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

/** A connector outage or a failing Watch stream becomes worth reporting with no change to the subscription, so waits recheck. */
const recheck = Duration.minutes(1)

/**
 * The failing or recovered notice the subscription's waiters are owed, recorded as told: a failure
 * once it lasted long enough, at most once an hour, then its recovery once the stream reads again.
 */
const observationNotice = (subscription: Subscription.Subscription, pending: ReadonlyArray<Event.Event>, now: DateTime.Utc) =>
  Effect.gen(function*() {
    const access = yield* ConnectorAccess
    const notices = yield* WaitNotices
    const history = yield* notices.history(subscription.id)
    if (history.unresolved) {
      if (subscription.state._tag !== "Active" || !(yield* access.reading(subscription.id))) return Option.none()
      yield* notices.record(subscription.id, { ...history, unresolved: false })
      return Option.some(Delivery.content(subscription, { _tag: "Recovered" }, pending))
    }
    const failing = Option.flatMap(
      yield* access.observation(subscription.id),
      (failure) => Lifecycle.failingWake(subscription, failure, history, now)
    )
    if (Option.isNone(failing)) return Option.none()
    yield* notices.record(subscription.id, { unresolved: true, lastFailingWake: Option.some(now) })
    return Option.some(Delivery.content(subscription, failing.value, pending))
  })

/** Blocks until the subscription has something to say and returns what its wake would contain. */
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
      const stated = Delivery.waitContent(subscription, pending, suspension)
      const content = Option.isSome(stated) ? stated : yield* observationNotice(subscription, pending, now)
      if (Option.isSome(content)) return content.value
      yield* Effect.race(changes.next, Effect.sleep(recheck))
    }
  }))
