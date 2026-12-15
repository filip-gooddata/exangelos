import {
  ConnectorAccess,
  ConnectorSupervisor,
  SettingsStore,
  SubscriptionRepository,
  SubscriptionSignals,
  Subscriptions
} from "@exangelos/application"
import { Session, Settings, Subscription } from "@exangelos/domain"
import { Server, Token } from "@exangelos/local-api"
import { Redact, Secrets } from "@exangelos/logging"
import { Paths } from "@exangelos/paths"
import { Cause, Duration, Effect, Layer, Option, Schema, Stream } from "effect"
import { HttpServerResponse } from "effect/http"

const encodeListed = Schema.encodeSync(Schema.toCodecJson(Subscription.Listed))
const decodeSession = Schema.decodeUnknownOption(Session.Session)

const sessionOf = (url: URL): Option.Option<Session.Session> => {
  const harness = url.searchParams.getAll("harness")
  const session = url.searchParams.getAll("session")
  return harness.length === 1 && session.length === 1
    ? decodeSession({ harness: harness[0], sessionId: session[0] })
    : Option.none()
}

const invalidSession = () =>
  Server.errorResponse(
    400,
    "invalid_request",
    "Give harness (t3, claude-code or codex) and session, each once and not empty."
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

const snapshot = (session: Session.Session) =>
  Effect.gen(function*() {
    const supervisor = yield* ConnectorSupervisor.ConnectorSupervisor
    const listed = yield* Subscriptions.list({ _tag: "Session", session }, { all: false })
    const secrets = Secrets.values()
    const clean = (text: string) => Redact.redactAnywhere(text, secrets)
    const metadata = (value: unknown): unknown => {
      if (typeof value === "string") return clean(value)
      if (Array.isArray(value)) return value.map(metadata)
      if (typeof value !== "object" || value === null) return value
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [clean(key), metadata(item)]))
    }
    const actor = (value: Session.Actor) => value._tag === "Session"
      ? { ...value, session: { ...value.session, sessionId: clean(value.session.sessionId) } }
      : value
    const subscriptions = listed.map((subscription) => {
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
        icon: supervisor.icon(subscription.connector)
      }
    })
    return JSON.stringify({ subscriptions })
  })

const frame = (json: string) => `event: subscriptions\ndata: ${json}\n\n`
const keepAliveFrame = ": keep-alive\n\n"
const keepAliveEvery = Duration.seconds(25)
const burst = Duration.millis(100)

const changes = (session: Session.Session, stopping: Effect.Effect<void>) =>
  Stream.unwrap(Effect.gen(function*() {
    const listening = yield* (yield* SubscriptionSignals).listenAll
    const nextIconChange = yield* (yield* ConnectorSupervisor.ConnectorSupervisor).listenForIconChanges
    const first = yield* snapshot(session)
    const later = Stream.merge(Stream.fromEffectRepeat(listening.next), Stream.fromEffectRepeat(nextIconChange)).pipe(
      Stream.buffer({ capacity: 1, strategy: "sliding" }),
      Stream.groupedWithin(1024, burst),
      Stream.mapEffect(() => snapshot(session))
    )
    const lists = Stream.concat(Stream.make(first), later).pipe(Stream.changes, Stream.map(frame))
    const note = Effect.annotateLogs({ harness: session.harness, session: session.sessionId })
    return Stream.merge(lists, Stream.tick(keepAliveEvery).pipe(Stream.drop(1), Stream.map(() => keepAliveFrame))).pipe(
      Stream.encodeText,
      Stream.interruptWhen(stopping),
      Stream.onStart(note(Effect.logDebug("local API stream opened"))),
      Stream.ensuring(note(Effect.logDebug("local API stream closed")))
    )
  }))

export const routes = (url: URL, stopping: Effect.Effect<void>) =>
  Effect.gen(function*() {
    const route = url.pathname === "/v1/subscriptions" ? "list" : url.pathname === "/v1/subscriptions/stream" ? "stream" : undefined
    if (route === undefined) return Server.errorResponse(404, "not_found", "There is no such path.")
    const session = sessionOf(url)
    if (Option.isNone(session)) return invalidSession()
    if (route === "list") {
      return HttpServerResponse.text(yield* snapshot(session.value), { contentType: "application/json" })
    }
    const context = yield* Effect.context<
      ConnectorAccess.ConnectorAccess | ConnectorSupervisor.ConnectorSupervisor | SubscriptionRepository.SubscriptionRepository | SubscriptionSignals
    >()
    return HttpServerResponse.stream(
      Stream.provideContext(changes(session.value, stopping), context),
      { contentType: "text/event-stream; charset=utf-8" }
    )
  })

export const layer = Layer.effectDiscard(
  Effect.gen(function*() {
    const settings = yield* (yield* SettingsStore.SettingsStore).read
    const port = settings.localApiPort
    if (port === undefined) return
    const token = yield* Token.ensure((yield* Paths.Paths).localApiTokenFile).pipe(Effect.provide(Token.system(process.platform)))
    Secrets.register([token])
    const origins = settings.localApiOrigins ?? Settings.defaultLocalApiOrigins
    yield* Server.serve({ port, origins, token }, routes)
    yield* Effect.logInfo("local API listening").pipe(Effect.annotateLogs({ port, origins: origins.join(" ") }))
  }).pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) => Effect.logError("local API not started", Cause.map(cause, (error) => Redact.describeFailure(error)))
    )
  )
)
