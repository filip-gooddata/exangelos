import { DateTime, Duration, Effect, Option } from "effect"
import { Delivery, Lifecycle } from "@exangelos/domain"
import type { Event, Ids, Session, Subscription, Wake } from "@exangelos/domain"
import { eventsForDisplay } from "../eventPreviews.ts"
import { EventRepository } from "../../ports/EventRepository.ts"
import { ConnectorRepository } from "../../ports/ConnectorRepository.ts"
import { ConnectorAccess } from "../../seam/ConnectorAccess.ts"
import { currentLimits } from "../Limits.ts"
import { RemovedConnectors } from "../RemovedConnectors.ts"
import { SubscriptionSignals } from "../Signals.ts"
import { WaitNotices } from "../WaitNotices.ts"
import { load } from "./shared.ts"

const recheck = Duration.minutes(1)

const observationNotice = (subscription: Subscription.Subscription, pending: ReadonlyArray<Event.Event>, now: DateTime.Utc) =>
  Effect.gen(function*() {
    if (subscription.state._tag !== "Active") return Option.none<Wake.WakeContent>()
    const access = yield* ConnectorAccess
    const notices = yield* WaitNotices
    const told = yield* notices.told(subscription.id)
    const failure = yield* access.observation(subscription.id)
    if (told.unresolved) {
      const sameFailure = Option.exists(failure, (current) =>
        Option.exists(told.failingSince, (since) => DateTime.isLessThanOrEqualTo(current.since, since)))
      if (sameFailure || (Option.isNone(failure) && !(yield* access.reading(subscription.id)))) return Option.none<Wake.WakeContent>()
      yield* notices.record(subscription.id, { ...told, unresolved: false, failingSince: Option.none() })
      return Option.some(Delivery.content(subscription, { _tag: "Recovered" }, pending))
    }
    const failing = Option.flatMap(failure, (current) => Lifecycle.failingWake(subscription, current, told, now))
    if (Option.isNone(failing)) return Option.none<Wake.WakeContent>()
    yield* notices.record(subscription.id, {
      unresolved: true,
      lastFailingWake: Option.some(now),
      failingSince: Option.map(failure, (current) => current.since)
    })
    return Option.some(Delivery.content(subscription, failing.value, pending))
  })

export const wait = (_actor: Session.Actor, request: { readonly id: Ids.SubscriptionId }) =>
  Effect.scoped(Effect.gen(function*() {
    const changes = yield* (yield* SubscriptionSignals).listen(request.id)
    const events = yield* EventRepository
    const connectors = yield* ConnectorRepository
    const removed = yield* RemovedConnectors
    while (true) {
      const subscription = yield* load(request.id)
      const pending = yield* eventsForDisplay(subscription.connector, yield* events.list(subscription.id, subscription.ackedThrough), "wake")
      const connector = yield* connectors.find(subscription.connector)
      const now = yield* DateTime.now
      const limits = yield* currentLimits
      const suspension: Option.Option<Wake.Why> = Option.isSome(connector)
        ? Lifecycle.suspensionWake(subscription, connector.value, Option.none(), now, limits)
        : Lifecycle.suspensionWakeWhen(subscription, yield* removed.find(subscription.connector), Option.none(), now, limits)
      const notice = yield* observationNotice(subscription, pending, now)
      const content = Option.isSome(notice) ? notice : Delivery.waitContent(subscription, pending, suspension)
      if (Option.isSome(content)) return content.value
      yield* Effect.race(changes.next, Effect.sleep(recheck))
    }
  }))
