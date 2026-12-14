import {
  ConnectorAccess,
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

const encodeListed = Schema.encodeSync(Schema.toCodecJson(Schema.Array(Subscription.Listed)))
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

const snapshot = (session: Session.Session) =>
  Effect.map(
    Subscriptions.list({ _tag: "Session", session }, { all: false }),
    (subscriptions) => JSON.stringify({ subscriptions: encodeListed(subscriptions) })
  )

const frame = (json: string) => `event: subscriptions\ndata: ${json}\n\n`
const keepAliveFrame = ": keep-alive\n\n"
const keepAliveEvery = Duration.seconds(25)
const burst = Duration.millis(100)

/** The session's list now, then again each time a change makes it differ, with a comment every 25 seconds between. */
const changes = (session: Session.Session, stopping: Effect.Effect<void>) =>
  Stream.unwrap(Effect.gen(function*() {
    const listening = yield* (yield* SubscriptionSignals).listenAll
    const first = yield* snapshot(session)
    const later = Stream.fromEffectRepeat(listening.next).pipe(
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
      ConnectorAccess.ConnectorAccess | SubscriptionRepository.SubscriptionRepository | SubscriptionSignals
    >()
    return HttpServerResponse.stream(
      Stream.provideContext(changes(session.value, stopping), context),
      { contentType: "text/event-stream; charset=utf-8" }
    )
  })

/**
 * Starts the loopback HTTP API when localApiPort is set, once, as the daemon starts. A failure to start
 * it, such as a port in use, is logged and leaves the daemon serving its socket.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function*() {
    const settings = yield* (yield* SettingsStore.SettingsStore).read
    const port = settings.localApiPort
    if (port === undefined) return
    const token = yield* Token.ensure((yield* Paths.Paths).localApiTokenFile)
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
