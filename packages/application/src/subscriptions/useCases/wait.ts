import { DateTime, Duration, Effect, Option } from "effect"
import { Delivery, Lifecycle, Subscription } from "@exangelos/domain"
import type { Ids, Session, Wake } from "@exangelos/domain"
import { eventsForDisplay } from "../eventPreviews.ts"
import { EventRepository } from "../../ports/EventRepository.ts"
import { ConnectorRepository } from "../../ports/ConnectorRepository.ts"
import { WakeRepository } from "../../ports/WakeRepository.ts"
import { decide } from "../daemon/Delivery.ts"
import { followRecovery, withSubscription } from "../daemon/Intake.ts"
import { currentLimits } from "../Limits.ts"
import { RemovedConnectors } from "../RemovedConnectors.ts"
import { SubscriptionSignals } from "../Signals.ts"
import { load } from "./shared.ts"

const recheck = Duration.minutes(1)

const handOver = (subscription: Subscription.Subscription) =>
  Effect.gen(function*() {
    const wakes = yield* WakeRepository
    const open = Option.filter(yield* wakes.findUndelivered(subscription.id), (wake) =>
      wake.state === "waiting" && (wake.reason === "failing" || wake.reason === "recovered"))
    if (Option.isNone(open)) return Option.none<Wake.WakeContent>()
    const stored = yield* (yield* EventRepository).list(subscription.id, subscription.ackedThrough)
    const pending = yield* eventsForDisplay(subscription.connector, stored, "wake")
    const now = yield* DateTime.now
    const decision = yield* decide(open.value, subscription, pending, now, yield* currentLimits)
    if (decision._tag === "Drop") yield* wakes.update({ ...open.value, state: "dropped" })
    if (decision._tag !== "Send") return Option.none<Wake.WakeContent>()
    yield* wakes.update({ ...open.value, state: "delivered", deliveredAt: now })
    return Option.some(decision.content)
  })

const observationNotice = (id: Ids.SubscriptionId) =>
  Effect.gen(function*() {
    const handed = Option.flatten(yield* withSubscription(id, handOver))
    if (Option.isSome(handed)) yield* followRecovery(id)
    return handed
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
      const suspension: Option.Option<Wake.Why> = !Subscription.wantsOutageWakes(subscription)
        ? Option.none()
        : Option.isSome(connector)
        ? Lifecycle.suspensionWake(subscription, connector.value, Option.none(), now, limits)
        : Lifecycle.suspensionWakeWhen(subscription, yield* removed.find(subscription.connector), Option.none(), now, limits)
      const notice = yield* observationNotice(subscription.id)
      const content = Option.isSome(notice) ? notice : Delivery.waitContent(subscription, pending, suspension)
      if (Option.isSome(content)) return content.value
      yield* Effect.race(changes.next, Effect.sleep(recheck))
    }
  }))
