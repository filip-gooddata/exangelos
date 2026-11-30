import { Context, Effect, Layer, Option, Ref } from "effect"
import type { DateTime } from "effect"
import type { Ids, Lifecycle } from "@exangelos/domain"

export interface Told extends Lifecycle.FailingHistory {
  readonly failingSince: Option.Option<DateTime.Utc>
}

export class WaitNotices extends Context.Service<WaitNotices, {
  readonly told: (id: Ids.SubscriptionId) => Effect.Effect<Told>
  readonly record: (id: Ids.SubscriptionId, told: Told) => Effect.Effect<void>
}>()("@exangelos/application/WaitNotices") {}

const nothing: Told = { unresolved: false, lastFailingWake: Option.none(), failingSince: Option.none() }

export const layerWaitNotices: Layer.Layer<WaitNotices> = Layer.effect(
  WaitNotices,
  Effect.gen(function*() {
    const told = yield* Ref.make<ReadonlyMap<Ids.SubscriptionId, Told>>(new Map())
    return {
      told: (id) => Effect.map(Ref.get(told), (all) => all.get(id) ?? nothing),
      record: (id, entry) => Ref.update(told, (all) => new Map(all).set(id, entry))
    }
  })
)
