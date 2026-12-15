import {
  ConnectorAccess,
  ConnectorRepository,
  ConnectorSupervisor,
  Harnesses,
  SettingsStore,
  SubscriptionNotFound,
  SubscriptionRepository,
  SubscriptionSignals,
  Subscriptions
} from "@exangelos/application"
import { ConnectorRules, Ids, Refusal, Session, Settings, Subscription } from "@exangelos/domain"
import type { Connector } from "@exangelos/domain"
import { Server, Token } from "@exangelos/local-api"
import { Redact, Secrets } from "@exangelos/logging"
import { Paths } from "@exangelos/paths"
import { Cause, DateTime, Duration, Effect, Layer, Option, Schema, Stream, SubscriptionRef } from "effect"
import { HttpServerResponse } from "effect/http"
import { version } from "./Build.ts"

const encodeListed = Schema.encodeSync(Schema.toCodecJson(Subscription.Listed))
const decodeSession = Schema.decodeUnknownOption(Session.Session)
const decodeTarget = Schema.decodeUnknownOption(Session.Target)
const decodeId = Schema.decodeUnknownOption(Ids.SubscriptionId)

const targetLimit = 32

const targetsOf = (url: URL): Option.Option<ReadonlyArray<Session.Target>> => {
  const harness = url.searchParams.getAll("harness")
  const session = url.searchParams.getAll("session")
  const targets = url.searchParams.getAll("target")
  if (targets.length === 0) {
    return harness.length === 1 && session.length === 1
      ? Option.map(decodeSession({ harness: harness[0], sessionId: session[0] }), (one) => [one])
      : Option.none()
  }
  if (harness.length > 0 || session.length > 0 || targets.length > targetLimit) return Option.none()
  const decoded: Array<Session.Target> = []
  for (const text of targets) {
    const colon = text.indexOf(":")
    if (colon <= 0) return Option.none()
    const target = decodeTarget({ harness: text.slice(0, colon), sessionId: text.slice(colon + 1) })
    if (Option.isNone(target)) return Option.none()
    if (!decoded.some((seen) => Session.sameSession(seen, target.value))) decoded.push(target.value)
  }
  return Option.some(decoded)
}

const invalidTargets = () =>
  Server.errorResponse(
    400,
    "invalid_request",
    `Give harness (t3, claude-code or codex) and session, each once and not empty, or 1 to ${targetLimit} target parameters as <harness>:<session> with a built-in, workflow or configured harness.`
  )

const allKnown = (targets: ReadonlyArray<Session.Target>) =>
  Effect.forEach(targets, Harnesses.requireKnown, { discard: true }).pipe(
    Effect.as(true),
    Effect.catchTag("UnknownHarness", () => Effect.succeed(false))
  )

const opaqueConversation = /^(?:(?:slack|teams):|scope-)?[a-f0-9]{64}$/i
const jiraIssue = /^issue:([A-Z][A-Z0-9_]*-[1-9][0-9]*)$/
const displayNameLimit = 160

const nameOf = (subscription: Subscription.Listed): string | undefined => {
  const { connector, label, renamed, subject } = subscription
  const issue = connector === "jira" ? jiraIssue.exec(renamed ?? subject)?.[1] : undefined
  const text = Redact.sanitise(issue ?? label).replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, " ").trim()
  if (connector === "slack" || connector === "teams") {
    if (text === "" || opaqueConversation.test(text)) return connector === "slack" ? "Slack conversation" : "Teams conversation"
  }
  if (text === "") return undefined
  const characters = Array.from(text)
  return characters.length <= displayNameLimit ? text : `${characters.slice(0, displayNameLimit - 1).join("")}…`
}

const iso = (time: DateTime.Utc) => DateTime.formatIso(time)

const byOf = (actor: Session.Actor) => actor._tag === "You" ? "human" : "session"

const isOpen = (subscription: Subscription.Listed) =>
  subscription.state._tag === "Active" || subscription.state._tag === "Paused"

const isOverdue = (subscription: Subscription.Listed, now: DateTime.Utc) =>
  isOpen(subscription) && DateTime.isGreaterThanOrEqualTo(now, subscription.expiresAt)

const nextDeadline = (listed: ReadonlyArray<Subscription.Listed>, now: DateTime.Utc) =>
  listed.reduce<Option.Option<DateTime.Utc>>(
    (soonest, subscription) =>
      !isOpen(subscription) || isOverdue(subscription, now) || Option.exists(soonest, (at) => DateTime.isLessThanOrEqualTo(at, subscription.expiresAt))
        ? soonest
        : Option.some(subscription.expiresAt),
    Option.none()
  )

const healthOf = (subscription: Subscription.Listed, connector: Option.Option<Connector.Connector>, now: DateTime.Utc) => {
  if (isOverdue(subscription, now)) return { status: "expired" }
  const state = subscription.state
  switch (state._tag) {
    case "Active": {
      if (Option.isNone(connector) || !ConnectorRules.isAvailable(connector.value)) {
        const since = Option.flatMap(connector, (found) => Option.fromUndefinedOr(found.unavailableSince))
        return { status: "suspended", ...Option.match(since, { onNone: () => ({}), onSome: (at) => ({ since: iso(at) }) }) }
      }
      if (subscription.observation !== undefined) {
        return { status: "failing", category: subscription.observation.category, since: iso(subscription.observation.since) }
      }
      return { status: "watching" }
    }
    case "Paused":
      return { status: "paused", by: state.reason._tag === "Actor" ? byOf(state.reason.actor) : "backlog" }
    case "Expired":
      return { status: "expired" }
    case "Ended":
      return {
        status: "ended",
        reason: state.reason._tag === "Connector" ? "connector" : state.reason._tag === "MaxEvents" ? "maxEvents" : "targetGone"
      }
    case "Cancelled":
      return { status: "cancelled", by: byOf(state.actor) }
  }
}

const cleaner = () => {
  const secrets = Secrets.values()
  return (text: string) => Redact.redactAnywhere(text, secrets)
}

const rows = (listed: ReadonlyArray<Subscription.Listed>, now: DateTime.Utc) =>
  Effect.gen(function*() {
    const supervisor = yield* ConnectorSupervisor.ConnectorSupervisor
    const connectors = yield* ConnectorRepository.ConnectorRepository
    const found = new Map<string, Option.Option<Connector.Connector>>()
    for (const name of new Set(listed.map((subscription) => subscription.connector))) {
      found.set(name, yield* connectors.find(name))
    }
    const clean = cleaner()
    const metadata = (value: unknown): unknown => {
      if (typeof value === "string") return clean(value)
      if (Array.isArray(value)) return value.map(metadata)
      if (typeof value !== "object" || value === null) return value
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [clean(key), metadata(item)]))
    }
    const actor = (value: Session.Actor) => value._tag === "Session"
      ? { ...value, session: { ...value.session, sessionId: clean(value.session.sessionId) } }
      : value
    return listed.map((subscription) => {
      const row = encodeListed(subscription) as Schema.JsonObject
      const state = subscription.state
      const safeState = () => {
        if (state._tag === "Cancelled") return { ...state, actor: actor(state.actor) }
        if (state._tag === "Paused" && state.reason._tag === "Actor") {
          return { ...state, reason: { ...state.reason, actor: actor(state.reason.actor) } }
        }
        if (state._tag === "Ended" && state.reason._tag !== "MaxEvents") {
          return { ...state, reason: { ...state.reason, reason: clean(state.reason.reason) } }
        }
        return row.state
      }
      return {
        ...row,
        parameters: metadata(row.parameters),
        label: clean(subscription.label),
        subject: clean(subscription.subject),
        intent: clean(subscription.intent),
        renamed: subscription.renamed === undefined ? undefined : clean(subscription.renamed),
        waiting: subscription.waiting === undefined ? undefined : clean(subscription.waiting),
        cursor: subscription.cursor === undefined ? undefined : clean(subscription.cursor),
        state: safeState(),
        displayName: nameOf(subscription),
        icon: supervisor.icon(subscription.connector),
        health: healthOf(subscription, found.get(subscription.connector) ?? Option.none(), now),
        revision: Subscription.revision(subscription),
        actions: Subscription.controlActions(subscription)
      }
    })
  })

const listedFor = (targets: ReadonlyArray<Session.Target>) =>
  Effect.map(Subscriptions.list({ _tag: "You" }, { all: true }), (listed) =>
    listed.filter((subscription) => {
      const target = subscription.wakeTarget
      return target !== undefined && targets.some((wanted) => Session.sameSession(wanted, target))
    }))

const snapshot = (targets: ReadonlyArray<Session.Target>) =>
  Effect.gen(function*() {
    const listed = yield* listedFor(targets)
    const now = yield* DateTime.now
    const subscriptions = yield* rows(listed, now)
    return { json: JSON.stringify({ subscriptions }), deadline: nextDeadline(listed, now) }
  })

const rowOf = (id: Ids.SubscriptionId) =>
  Effect.gen(function*() {
    const listed = (yield* Subscriptions.list({ _tag: "You" }, { all: true })).filter((subscription) => subscription.id === id)
    return (yield* rows(listed, yield* DateTime.now))[0]
  })

const frame = (json: string) => `event: subscriptions\ndata: ${json}\n\n`
const keepAliveFrame = ": keep-alive\n\n"
const keepAliveEvery = Duration.seconds(25)
const burst = Duration.millis(100)

const changes = (targets: ReadonlyArray<Session.Target>, stopping: Effect.Effect<void>) =>
  Stream.unwrap(Effect.gen(function*() {
    const listening = yield* (yield* SubscriptionSignals).listenAll
    const nextIconChange = yield* (yield* ConnectorSupervisor.ConnectorSupervisor).listenForIconChanges
    const first = yield* snapshot(targets)
    const deadline = yield* SubscriptionRef.make(first.deadline)
    const changed = Stream.merge(Stream.fromEffectRepeat(listening.next), Stream.fromEffectRepeat(nextIconChange)).pipe(
      Stream.buffer({ capacity: 1, strategy: "sliding" }),
      Stream.groupedWithin(1024, burst)
    )
    const due = SubscriptionRef.changes(deadline).pipe(
      Stream.changes,
      Stream.switchMap(Option.match({
        onNone: () => Stream.never,
        onSome: (at) => Stream.fromEffect(Effect.gen(function*() {
          while (true) {
            const now = yield* DateTime.now
            if (DateTime.isGreaterThanOrEqualTo(now, at)) return
            yield* Effect.sleep(DateTime.distance(now, at))
          }
        }))
      }))
    )
    const later = Stream.merge(changed, due).pipe(
      Stream.mapEffect(() => Effect.tap(snapshot(targets), (next) => SubscriptionRef.set(deadline, next.deadline)))
    )
    const lists = Stream.concat(Stream.make(first), later).pipe(Stream.map((next) => next.json), Stream.changes, Stream.map(frame))
    const note = Effect.annotateLogs({
      targets: targets.map((target) => `${target.harness}:${target.sessionId}`).join(" ")
    })
    return Stream.merge(lists, Stream.tick(keepAliveEvery).pipe(Stream.drop(1), Stream.map(() => keepAliveFrame))).pipe(
      Stream.encodeText,
      Stream.interruptWhen(stopping),
      Stream.onStart(note(Effect.logDebug("local API stream opened"))),
      Stream.ensuring(note(Effect.logDebug("local API stream closed")))
    )
  }))

export interface Options {
  readonly control: boolean
}

const problemOf = (connector: Connector.Connector): Option.Option<string> => {
  if (ConnectorRules.isAvailable(connector)) return Option.none()
  if (connector.trust === "inert") return Option.some("it waits to be enabled")
  if (connector.configuration._tag === "Missing") return Option.some("its configuration is missing")
  if (connector.configuration._tag === "Rejected") return Option.some("its configuration was rejected")
  if (connector.process === "failing") return Option.some("it keeps failing")
  return Option.some("its process is not running")
}

const health = (options: Options) =>
  Effect.gen(function*() {
    const connectors = yield* (yield* ConnectorRepository.ConnectorRepository).list
    return {
      api: 2,
      daemon: { version },
      capabilities: [
        "subscriptions.read",
        "subscriptions.targets",
        "subscriptions.health",
        ...(options.control ? ["subscriptions.control"] : [])
      ],
      connectors: connectors.map((connector) => {
        const problem = problemOf(connector)
        return {
          name: connector.name,
          available: Option.isNone(problem),
          ...(Option.isSome(problem) ? { problem: problem.value } : {}),
          ...(connector.unavailableSince === undefined ? {} : { unavailableSince: iso(connector.unavailableSince) })
        }
      })
    }
  })

const ControlBody = Schema.Struct({
  expectedRevision: Schema.NonEmptyString,
  expectedTarget: Schema.NullOr(Session.Target)
})
const decodeControlBody = Schema.decodeUnknownOption(Schema.fromJsonString(ControlBody))

const controlRoute = /^\/v1\/subscriptions\/([^/]+)\/(pause|resume|cancel)$/

const controlBodyLimit = 4096

const json = (body: unknown, status = 200) => HttpServerResponse.jsonUnsafe(body, { status })

const conflict = (id: Ids.SubscriptionId, error: string, message: string, extra: Record<string, unknown> = {}) =>
  Effect.map(rowOf(id), (subscription) => json({ error, message, ...extra, subscription }, 409))

const control = (url: URL, request: Server.Allowed) =>
  Effect.gen(function*() {
    const match = controlRoute.exec(url.pathname)
    const id = Option.flatMap(Option.fromNullishOr(match?.[1]), decodeId)
    const action = match?.[2] as Subscription.ControlAction | undefined
    if (Option.isNone(id) || action === undefined || url.search !== "") {
      return Server.errorResponse(400, "invalid_request", "Give the subscription as /v1/subscriptions/<id>/<pause|resume|cancel>.")
    }
    if (!/^application\/json(?:\s*;|$)/i.test(request.contentType ?? "")) {
      return Server.errorResponse(415, "unsupported_media_type", "Send the body as Content-Type: application/json.")
    }
    const text = yield* request.text(controlBodyLimit)
    if (Option.isNone(text)) return Server.errorResponse(413, "payload_too_large", `Keep the body within ${controlBodyLimit} bytes.`)
    const body = decodeControlBody(text.value)
    if (Option.isNone(body)) {
      return Server.errorResponse(400, "invalid_request", "Give expectedRevision and expectedTarget (a target or null).")
    }
    const outcome = yield* Subscriptions.controlChecked({ _tag: "You" }, {
      id: id.value,
      action,
      expected: { revision: body.value.expectedRevision, target: Option.fromNullishOr(body.value.expectedTarget) },
      detail: "local-api"
    }).pipe(Effect.result)
    if (outcome._tag === "Success") {
      yield* Effect.logInfo("local API control").pipe(
        Effect.annotateLogs({ subscription: id.value, action, applied: outcome.success.applied })
      )
      return json({ applied: outcome.success.applied, subscription: yield* rowOf(id.value) })
    }
    const error = outcome.failure
    if (error instanceof SubscriptionNotFound) return Server.errorResponse(404, "not_found", "There is no such subscription.")
    if (error instanceof Subscriptions.ExpectationFailed) {
      return yield* error.kind === "target"
        ? conflict(id.value, "target_mismatch", "The subscription now wakes another target. Read it again.")
        : conflict(id.value, "revision_mismatch", "The subscription changed since it was read. Read it again.")
    }
    if (error instanceof Refusal.BacklogOverLimit) {
      return yield* conflict(
        id.value,
        "backlog_over_limit",
        "Too many events wait to be acknowledged; the session it wakes must acknowledge them before it resumes.",
        { pending: error.pending, through: error.through }
      )
    }
    if (error instanceof Refusal.NotAllowed) {
      return yield* conflict(id.value, "not_allowed", `A ${error.state} subscription cannot be given ${action}.`, { state: error.state })
    }
    yield* Effect.logError("local API control failed", Cause.fail(Redact.describeFailure(error)))
    return Server.errorResponse(500, "internal", "The control failed. Read the subscription again.")
  })

export const routes = (options: Options) => (url: URL, stopping: Effect.Effect<void>, request: Server.Allowed) =>
  Effect.gen(function*() {
    if (request.grant === "control") {
      return request.method === "POST"
        ? yield* control(url, request)
        : Server.errorResponse(405, "method_not_allowed", "Only POST is served here.", { allow: "POST" })
    }
    if (url.pathname === "/v1/health") return json(yield* health(options))
    const route = url.pathname === "/v1/subscriptions" ? "list" : url.pathname === "/v1/subscriptions/stream" ? "stream" : undefined
    if (route === undefined) return Server.errorResponse(404, "not_found", "There is no such path.")
    const targets = targetsOf(url)
    if (Option.isNone(targets) || !(yield* allKnown(targets.value))) return invalidTargets()
    if (route === "list") {
      return HttpServerResponse.text((yield* snapshot(targets.value)).json, { contentType: "application/json" })
    }
    const context = yield* Effect.context<
      | ConnectorAccess.ConnectorAccess
      | ConnectorRepository.ConnectorRepository
      | ConnectorSupervisor.ConnectorSupervisor
      | SubscriptionRepository.SubscriptionRepository
      | SubscriptionSignals
    >()
    return HttpServerResponse.stream(
      Stream.provideContext(changes(targets.value, stopping), context),
      { contentType: "text/event-stream; charset=utf-8" }
    )
  })

export const layer = Layer.effectDiscard(
  Effect.gen(function*() {
    const settings = yield* (yield* SettingsStore.SettingsStore).read
    const port = settings.localApiPort
    if (port === undefined) return
    const paths = yield* Paths.Paths
    const system = Token.system(process.platform)
    const token = yield* Token.ensure(paths.localApiTokenFile).pipe(Effect.provide(system))
    const controlToken = settings.localApiControl === true
      ? yield* Token.ensure(paths.localApiTokenFile, "control").pipe(Effect.provide(system))
      : undefined
    Secrets.register(controlToken === undefined ? [token] : [token, controlToken])
    const origins = settings.localApiOrigins ?? Settings.defaultLocalApiOrigins
    const controlOrigins = settings.localApiControlOrigins ?? Settings.defaultLocalApiControlOrigins
    const control = controlToken === undefined ? undefined : { token: controlToken, origins: controlOrigins }
    yield* Server.serve({ port, origins, token, control }, routes({ control: control !== undefined }))
    yield* Effect.logInfo("local API listening").pipe(
      Effect.annotateLogs({
        port,
        origins: origins.join(" "),
        control: control === undefined ? "off" : controlOrigins.join(" ")
      })
    )
  }).pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) => Effect.logError("local API not started", Cause.map(cause, (error) => Redact.describeFailure(error)))
    )
  )
)
