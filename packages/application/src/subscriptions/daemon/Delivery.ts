import { Array as Arr, Cause, Clock, DateTime, Duration, Effect, Option, Result } from "effect"
import { Delivery, Lifecycle, ConnectorRules, Session, Subscription, Wake } from "@exangelos/domain"
import type { Event, Ids, Limits, Connector } from "@exangelos/domain"
import { eventsForDisplay } from "../eventPreviews.ts"
import { EventRepository } from "../../ports/EventRepository.ts"
import { ConnectorRepository } from "../../ports/ConnectorRepository.ts"
import type { SettingsStore } from "../../ports/SettingsStore.ts"
import { SubscriptionRepository } from "../../ports/SubscriptionRepository.ts"
import { WakeRepository } from "../../ports/WakeRepository.ts"
import { DeliveryFailed, WakeTarget } from "../../ports/WakeTarget.ts"
import { currentLimits } from "../Limits.ts"
import type { SubscriptionLocks } from "../Locks.ts"
import { type CommitServices, commit, logAnnotations } from "../Transitions.ts"
import { followRecovery, toldThrough, withSubscription } from "./Intake.ts"
import { RemovedConnectors } from "../RemovedConnectors.ts"
import { ConnectorAccess } from "../../seam/ConnectorAccess.ts"

export type DeliveryServices =
  | WakeRepository
  | SubscriptionRepository
  | EventRepository
  | ConnectorRepository
  | WakeTarget
  | SettingsStore
  | SubscriptionLocks
  | RemovedConnectors
  | ConnectorAccess
  | CommitServices

/**
 * How long one attempt may take before it counts as failed, so a hung session cannot stall delivery. It
 * sits above every wake command's own limit, so the command's limit decides and its outcome is logged.
 */
export const deliveryTimeout = Duration.minutes(3)
const missingThreadMinimum = 3
const missingThreadWindow = Duration.minutes(5)

const isDue = (wake: Wake.Wake, now: DateTime.Utc): boolean =>
  wake.attempts.nextAttemptAt === undefined || DateTime.isLessThanOrEqualTo(wake.attempts.nextAttemptAt, now)

export type Decision =
  | { readonly _tag: "Send"; readonly content: Wake.WakeContent }
  | { readonly _tag: "Drop" }
  | { readonly _tag: "Wait" }

const drop: Decision = { _tag: "Drop" }
const wait: Decision = { _tag: "Wait" }

const suspensionOf = (
  subscription: Subscription.Subscription,
  connector: Option.Option<Connector.Connector>,
  now: DateTime.Utc,
  limits: Limits.Limits
) =>
  Effect.gen(function*() {
    if (Option.isSome(connector)) {
      return Option.some(Lifecycle.suspensionWake(subscription, connector.value, Option.none(), now, limits))
    }
    const removed = yield* RemovedConnectors
    const unavailable = yield* removed.find(subscription.connector)
    if (Option.isNone(unavailable)) return Option.none()
    return Option.some(Lifecycle.suspensionWakeWhen(subscription, unavailable, Option.none(), now, limits))
  })

/**
 * What to do with the wake now. A suspended wake of a removed connector waits while the connector half
 * has not yet said why it is gone after a restart, and an events wake with only fresh outage reports
 * waits for the source to heal. An outage wake of a subscription with outage wakes off goes out as an
 * events wake for events no sent wake covered, or is dropped.
 */
export const decide = (
  wake: Wake.Wake,
  subscription: Subscription.Subscription,
  pending: ReadonlyArray<Event.Event>,
  now: DateTime.Utc,
  limits: Limits.Limits
) =>
  Effect.gen(function*() {
    // A restart can leave the wake queued after its subscription was ended for a gone target.
    if (subscription.state._tag === "Ended" && subscription.state.reason._tag === "TargetGone") return drop
    const connectors = yield* ConnectorRepository
    const connector = yield* connectors.find(subscription.connector)
    const available = Option.exists(connector, ConnectorRules.isAvailable)
    const send = (content: Option.Option<Wake.WakeContent>): Decision =>
      Option.match(content, { onNone: () => drop, onSome: (c) => ({ _tag: "Send", content: c }) })
    const eventsOnly = Wake.isOutageReason(wake.reason) && !Subscription.wantsOutageWakes(subscription)
    if (eventsOnly) {
      const told = Math.max(subscription.ackedThrough, toldThrough(yield* (yield* WakeRepository).list(subscription.id)))
      if (subscription.lastNumber <= told) return drop
      if (Delivery.holdsOutage(subscription, pending, now)) return wait
      return send(Option.some(Delivery.content(subscription, { _tag: "Events" }, pending)))
    }
    const observing = wake.reason === "failing" || wake.reason === "recovered"
    if (observing && subscription.state._tag === "Active" && !available) return wait
    if (!Delivery.hasSomethingToSayWhen(wake, subscription, available)) return drop
    switch (wake.reason) {
      case "events":
        if (Delivery.holdsOutage(subscription, pending, now)) return wait
        return send(Option.some(Delivery.content(subscription, { _tag: "Events" }, pending)))
      case "suspended": {
        const why = yield* suspensionOf(subscription, connector, now, limits)
        if (Option.isNone(why)) return wait
        return send(Option.map(why.value, (w) => Delivery.content(subscription, w, pending)))
      }
      case "failing": {
        const current = yield* (yield* ConnectorAccess).observation(subscription.id)
        const failure = Option.orElse(current, () => Option.fromUndefinedOr(wake.failure))
        return send(Option.map(failure, (f) => Delivery.content(subscription, { _tag: "Failing", ...f }, pending)))
      }
      case "recovered": {
        return send(Option.some(Delivery.content(subscription, { _tag: "Recovered" }, pending)))
      }
      default:
        return send(Delivery.waitContent(subscription, pending, Option.none()))
    }
  })

interface Claim {
  readonly wake: Wake.Wake
  readonly session: Session.Target
  readonly content: Wake.WakeContent
  readonly events: ReadonlyArray<Event.Event>
}

const findWake = (subscription: Ids.SubscriptionId, id: Ids.WakeId) =>
  Effect.gen(function*() {
    const wakes = yield* WakeRepository
    return Arr.findFirst(yield* wakes.list(subscription), (wake) => wake.id === id)
  })

/** Under the subscription's lock: marks the wake sending when it has something to say, else drops it. */
const claim = (listed: Wake.Wake, now: DateTime.Utc, limits: Limits.Limits) =>
  Effect.map(
    withSubscription(listed.subscription, (subscription) =>
      Effect.gen(function*() {
        const latest = Option.filter(yield* findWake(subscription.id, listed.id), Delivery.isUndelivered)
        if (Option.isNone(latest) || subscription.wakeTarget === undefined) return Option.none<Claim>()
        const wake = latest.value
        const events = yield* EventRepository
        const pending = yield* eventsForDisplay(subscription.connector, yield* events.list(subscription.id, subscription.ackedThrough), "wake")
        const decision = yield* decide(wake, subscription, pending, now, limits)
        const wakes = yield* WakeRepository
        if (decision._tag === "Wait") return Option.none<Claim>()
        if (decision._tag === "Drop") {
          yield* wakes.update({ ...wake, state: "dropped" })
          yield* Effect.logDebug("wake dropped").pipe(Effect.annotateLogs(logAnnotations(subscription)))
          return Option.none<Claim>()
        }
        // After a restart a sending wake has an unknown outcome, which breaks a run of misses.
        const { missingThread, ...attempts } = wake.attempts
        const sending: Wake.Wake = {
          ...wake,
          state: "sending",
          attempts: wake.state === "waiting" && missingThread?.sessionId === subscription.wakeTarget.sessionId
            ? wake.attempts
            : attempts
        }
        yield* wakes.update(sending)
        return Option.some<Claim>({ wake: sending, session: subscription.wakeTarget, content: decision.content, events: pending })
      })),
    Option.flatten
  )

/**
 * Under the subscription's lock: stores the outcome while the wake is still being sent; a newer wake
 * or a drop wins, except that a wake replaced while it was sent still records that it arrived.
 */
const settle = (wake: Wake.Wake) =>
  withSubscription(wake.subscription, () =>
    Effect.gen(function*() {
      const current = yield* findWake(wake.subscription, wake.id)
      const recordable = Option.exists(current, (found) =>
        found.state === "sending" || (found.state === "replaced" && wake.state === "delivered"))
      if (!recordable || Option.isNone(current)) return
      const wakes = yield* WakeRepository
      const { readAgainAt } = current.value
      yield* wakes.update(readAgainAt === undefined ? wake : { ...wake, readAgainAt })
    }))

/**
 * The current wake is still being sent to the current target. Drop it and, if active, end the
 * subscription without requesting another wake. Its events and any existing terminal state stay.
 */
const giveUp = (subscription: Subscription.Subscription, wake: Wake.Wake, reason: string, now: DateTime.Utc) =>
  Effect.uninterruptible(Effect.gen(function*() {
    const ended = Lifecycle.end(subscription, { _tag: "TargetGone", reason }, now)
    if (Result.isSuccess(ended)) {
      yield* commit(Option.some(subscription), { ...ended.success, wake: Option.none() })
    }
    yield* (yield* WakeRepository).update({ ...wake, state: "dropped" })
    yield* Effect.logWarning(Result.isSuccess(ended) ? "wake target gone; subscription ended" : "wake dropped because its target is gone").pipe(
      Effect.annotateLogs({ ...logAnnotations(subscription), error: reason, state: subscription.state._tag })
    )
  }))

/** Under the subscription's lock: acts on evidence only while the same wake and target are current. */
const withCurrentSend = <R>(
  { wake, session }: Claim,
  act: (subscription: Subscription.Subscription, current: Wake.Wake) => Effect.Effect<void, never, R>
) =>
  withSubscription(wake.subscription, (subscription) =>
    Effect.gen(function*() {
      if (subscription.wakeTarget === undefined || !Session.sameSession(subscription.wakeTarget, session)) return
      const current = yield* findWake(wake.subscription, wake.id)
      if (Option.isSome(current) && current.value.state === "sending") yield* act(subscription, current.value)
    }))

const logRetry = (durationMs: number, attempt: number) =>
  Effect.logInfo("wake not delivered").pipe(Effect.annotateLogs({ outcome: "error", durationMs, attempt }))

const threadMissing = (claim: Claim, reason: string, durationMs: number, now: DateTime.Utc, limits: Limits.Limits) =>
  withCurrentSend(claim, (subscription, wake) =>
    Effect.gen(function*() {
      const previous = wake.attempts.missingThread
      const missingThread = { sessionId: claim.session.sessionId, count: (previous?.count ?? 0) + 1, since: previous?.since ?? now }
      const retry = Delivery.retry(wake, reason, now, limits)
      const attempts = { ...retry.attempts, missingThread }
      if (missingThread.count >= missingThreadMinimum &&
        DateTime.isGreaterThanOrEqualTo(now, DateTime.addDuration(missingThread.since, missingThreadWindow))) {
        const { nextAttemptAt: _nextAttemptAt, ...completed } = attempts
        yield* giveUp(subscription, { ...wake, attempts: completed }, reason, now)
      } else {
        yield* (yield* WakeRepository).update({ ...retry, attempts })
        yield* logRetry(durationMs, attempts.count)
      }
    }))

const attempt = (listed: Wake.Wake, now: DateTime.Utc, limits: Limits.Limits) =>
  Effect.andThen(attemptOnce(listed, now, limits), followRecovery(listed.subscription))

const attemptOnce = (listed: Wake.Wake, now: DateTime.Utc, limits: Limits.Limits) =>
  Effect.gen(function*() {
    const claimed = yield* claim(listed, now, limits)
    if (Option.isNone(claimed)) return
    const send = claimed.value
    const { content, events, session, wake } = send
    const sender = yield* WakeTarget
    const started = yield* Clock.currentTimeMillis
    const elapsed = Effect.map(Clock.currentTimeMillis, (now) => now - started)
    yield* sender.deliver(session, content, { wake: wake.id, events }).pipe(
      Effect.timeoutOrElse({
        duration: deliveryTimeout,
        orElse: () => {
          const failure = new DeliveryFailed({ reason: "timed out" })
          return Effect.logWarning("wake timed out", Cause.fail(failure)).pipe(
            Effect.annotateLogs("error", failure.reason),
            Effect.andThen(Effect.fail(failure))
          )
        }
      }),
      Effect.andThen(Effect.flatMap(elapsed, (durationMs) =>
        Effect.logInfo("wake delivered").pipe(Effect.annotateLogs({ outcome: "ok", durationMs })))),
      Effect.andThen(Effect.flatMap(DateTime.now, (deliveredAt) => settle({ ...wake, state: "delivered", deliveredAt }))),
      Effect.catchTags({
        DeliveryFailed: (failure) => elapsed.pipe(
          Effect.flatMap((durationMs) => logRetry(durationMs, wake.attempts.count + 1)),
          Effect.andThen(DateTime.now),
          Effect.flatMap((failedAt) => settle(Delivery.retry(wake, failure.reason, failedAt, limits)))
        ),
        ThreadMissing: ({ reason }) => Effect.gen(function*() {
          yield* threadMissing(send, reason, yield* elapsed, yield* DateTime.now, limits)
        }),
        TargetGone: ({ reason }) => withCurrentSend(send, (subscription, current) =>
          Effect.flatMap(DateTime.now, (now) => giveUp(subscription, current, reason, now)))
      }),
      Effect.annotateLogs({ connector: content.connector, session: session.sessionId, target: session.harness })
    )
  }).pipe(Effect.annotateLogs({ subscription: listed.subscription, wake: listed.id, reason: listed.reason }))

/**
 * Sends every undelivered wake whose time has come, drops one with nothing left to say, and puts a
 * failed one back with its next attempt pushed out. A failure raises no alert.
 */
export const deliverDue: Effect.Effect<void, never, DeliveryServices> = Effect.gen(function*() {
  const wakes = yield* WakeRepository
  const limits = yield* currentLimits
  const now = yield* DateTime.now
  for (const wake of yield* wakes.listUndelivered) {
    if (isDue(wake, now)) yield* attempt(wake, now, limits)
  }
})
