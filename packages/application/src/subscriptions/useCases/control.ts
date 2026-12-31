import { DateTime, Effect, Option } from "effect"
import { Lifecycle, Refusal, Session, Subscribe, Subscription } from "@exangelos/domain"
import type { Ids } from "@exangelos/domain"
import { EventRepository } from "../../ports/EventRepository.ts"
import { SubscriptionRepository } from "../../ports/SubscriptionRepository.ts"
import { WakeRepository } from "../../ports/WakeRepository.ts"
import { ConnectorAccess } from "../../seam/ConnectorAccess.ts"
import { ExpectationFailed, HumanRequired } from "../Errors.ts"
import { currentLimits } from "../Limits.ts"
import { commit } from "../Transitions.ts"
import { load, locked, record, type Target, targetFlag } from "./shared.ts"
import { requireKnown } from "../../settings/harnesses.ts"

interface ById {
  readonly id: Ids.SubscriptionId
}

const pauseStep = (subscription: Subscription.Subscription, actor: Session.Actor) =>
  Effect.flatMap(DateTime.now, (now) => Effect.fromResult(Lifecycle.pause(subscription, actor, now)))

const resumeStep = (subscription: Subscription.Subscription, _actor: Session.Actor) =>
  Effect.gen(function*() {
    const pending = yield* (yield* EventRepository).list(subscription.id, subscription.ackedThrough)
    const oldestPending = Option.fromNullishOr(pending[0]?.receivedAt)
    return yield* Effect.fromResult(
      Lifecycle.resume(subscription, oldestPending, yield* DateTime.now, yield* currentLimits)
    )
  })

const cancelStep = (subscription: Subscription.Subscription, actor: Session.Actor) =>
  Effect.flatMap(DateTime.now, (now) => Effect.fromResult(Lifecycle.cancel(subscription, actor, now)))

export const pause = (actor: Session.Actor, request: ById) =>
  locked(request.id, Effect.gen(function*() {
    const subscription = yield* load(request.id)
    return yield* record(actor, "pause", Option.some(subscription), yield* pauseStep(subscription, actor))
  }))

/** Restarts a paused or expired subscription with a fresh expiry; refused while the backlog is over the limit. */
export const resume = (actor: Session.Actor, request: ById) =>
  locked(request.id, Effect.gen(function*() {
    const subscription = yield* load(request.id)
    return yield* record(actor, "resume", Option.some(subscription), yield* resumeStep(subscription, actor))
  }))

export const renew = (actor: Session.Actor, request: ById) =>
  locked(request.id, Effect.gen(function*() {
    const subscription = yield* load(request.id)
    const limits = yield* currentLimits
    const now = yield* DateTime.now
    if (subscription.state._tag === "Active") {
      const expired = Lifecycle.expire(subscription, now)
      if (Option.isSome(expired)) {
        yield* Effect.uninterruptible(commit(Option.some(subscription), expired.value))
        return yield* new Refusal.NotAllowed({ action: "renew", state: "Expired" })
      }
    }
    const step = yield* Effect.fromResult(Lifecycle.renew(subscription, now, limits))
    return yield* record(actor, "renew", Option.some(subscription), step, { at: now })
  }))

export const cancel = (actor: Session.Actor, request: ById) =>
  locked(request.id, Effect.gen(function*() {
    const subscription = yield* load(request.id)
    return yield* record(actor, "cancel", Option.some(subscription), yield* cancelStep(subscription, actor))
  }))

export interface Expectation {
  readonly target: Option.Option<Session.Target>
  readonly revision: string
}

export interface Controlled {
  readonly applied: boolean
  readonly subscription: Subscription.Subscription
}

const steps = { pause: pauseStep, resume: resumeStep, cancel: cancelStep } as const

export const controlChecked = (
  actor: Session.Actor,
  request: ById & {
    readonly action: Subscription.ControlAction
    readonly expected: Expectation
    readonly detail?: string
  }
) =>
  locked(request.id, Effect.gen(function*() {
    const subscription = yield* load(request.id)
    const target = Option.fromUndefinedOr(subscription.wakeTarget)
    const sameTarget = Option.isNone(target)
      ? Option.isNone(request.expected.target)
      : Option.exists(request.expected.target, (expected) => Session.sameSession(expected, target.value))
    if (!sameTarget) return yield* new ExpectationFailed({ kind: "target", subscription: subscription.id })
    if (Subscription.controlReached(subscription, request.action)) {
      return { applied: false, subscription } satisfies Controlled
    }
    if (Subscription.revision(subscription) !== request.expected.revision) {
      return yield* new ExpectationFailed({ kind: "revision", subscription: subscription.id })
    }
    const step = yield* steps[request.action](subscription, actor)
    const recorded = yield* record(
      actor,
      request.action,
      Option.some(subscription),
      step,
      request.detail === undefined ? {} : { detail: request.detail }
    )
    return { applied: true, subscription: recorded } satisfies Controlled
  }))

/** Sends the subscription's later wakes to another session, or to none. */
export const retarget = (
  actor: Session.Actor,
  request: ById & { readonly target: Target },
  detected: ReadonlyArray<Session.Session>
) =>
  Effect.gen(function*() {
    const { before, after } = yield* changeTarget(actor, request, detected)
    if (after.state._tag === "Active" &&
      (before.wakeTarget?.harness === "t3-workflow") !== (after.wakeTarget?.harness === "t3-workflow")) {
      yield* (yield* ConnectorAccess).rewatch(after.id)
    }
    return after
  })

const changeTarget = (
  actor: Session.Actor,
  request: ById & { readonly target: Target },
  detected: ReadonlyArray<Session.Session>
) =>
  locked(request.id, Effect.gen(function*() {
    const subscription = yield* load(request.id)
    const target = yield* Effect.fromResult(Subscribe.wakeTarget(detected, targetFlag(request.target)))
    yield* requireKnown(Option.getOrUndefined(target))
    const { wakeTarget: previous, ...rest } = subscription
    const retargeted: Subscription.Subscription = Option.match(target, {
      onNone: () => rest,
      onSome: (wakeTarget) => ({ ...rest, wakeTarget })
    })
    return yield* Effect.uninterruptible(Effect.gen(function*() {
      if (previous?.harness === "t3" && !Option.exists(target, (next) => Session.sameSession(previous, next))) {
        const wakes = yield* WakeRepository
        const open = yield* wakes.findUndelivered(subscription.id)
        if (Option.isSome(open) && (open.value.state === "sending" || open.value.attempts.missingThread !== undefined)) {
          const { missingThread: _missingThread, ...attempts } = open.value.attempts
          yield* wakes.update({ ...open.value, state: "waiting", attempts })
        }
      }
      const after = yield* record(actor, "retarget", Option.some(subscription), {
        subscription: retargeted,
        wake: Option.none()
      })
      return { before: subscription, after }
    }))
  }))

const createdBy = (id: Ids.SubscriptionId, session: Session.Session) =>
  Effect.gen(function*() {
    const changes = yield* (yield* SubscriptionRepository).changes(id)
    return changes.some((change) =>
      change.kind === "create" && change.actor._tag === "Session" && Session.sameSession(change.actor.session, session)
    )
  })

/** Turns event alerts on or off for one subscription; you may for any, a session only for one it created. */
export const setEventAlerts = (actor: Session.Actor, request: ById & { readonly eventAlerts: boolean }) =>
  locked(request.id, Effect.gen(function*() {
    const subscription = yield* load(request.id)
    if (actor._tag === "Session" && !(yield* createdBy(subscription.id, actor.session))) {
      return yield* new HumanRequired({ subscription: request.id })
    }
    return yield* record(actor, "eventAlerts", Option.some(subscription), {
      subscription: { ...subscription, eventAlerts: request.eventAlerts },
      wake: Option.none()
    }, { detail: request.eventAlerts ? "on" : "off" })
  }))
