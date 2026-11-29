import { Context, Effect, Layer, Option, Ref } from "effect"
import type { Ids, Lifecycle } from "@exangelos/domain"

/**
 * What `wait` has told each subscription's waiters about its failing Watch stream, so it reports a
 * failure once, then its recovery, under the same limits as the failing wake. Kept in memory: after a
 * daemon restart a failure that still lasts is reported again.
 */
export class WaitNotices extends Context.Service<WaitNotices, {
  readonly history: (id: Ids.SubscriptionId) => Effect.Effect<Lifecycle.FailingHistory>
  readonly record: (id: Ids.SubscriptionId, history: Lifecycle.FailingHistory) => Effect.Effect<void>
}>()("@exangelos/application/WaitNotices") {}

const untold: Lifecycle.FailingHistory = { unresolved: false, lastFailingWake: Option.none() }

export const layerWaitNotices: Layer.Layer<WaitNotices> = Layer.effect(
  WaitNotices,
  Effect.gen(function*() {
    const told = yield* Ref.make<ReadonlyMap<Ids.SubscriptionId, Lifecycle.FailingHistory>>(new Map())
    return {
      history: (id) => Effect.map(Ref.get(told), (all) => all.get(id) ?? untold),
      record: (id, history) => Ref.update(told, (all) => new Map(all).set(id, history))
    }
  })
)
