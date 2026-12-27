import { Context, Deferred, Effect, Layer, Option, Ref } from "effect"
import type { Session, Wake } from "@exangelos/domain"
import { DeliveryFailed, TargetGone, ThreadMissing, WakeTarget } from "../ports/WakeTarget.ts"

type Failure = DeliveryFailed | ThreadMissing | TargetGone

export interface Delivery {
  readonly session: Session.Target
  readonly content: Wake.WakeContent
  /** Set when the attempt failed. */
  readonly failure?: string
}

export class WakeTargetFake extends Context.Service<WakeTargetFake, {
  /** Every attempt, delivered or failed, in order. */
  readonly attempts: Effect.Effect<ReadonlyArray<Delivery>>
  /** Contents that reached their session, in order. */
  readonly delivered: Effect.Effect<ReadonlyArray<Wake.WakeContent>>
  /** Every later attempt fails with the reason until `recover`. */
  readonly failWith: (reason: string) => Effect.Effect<void>
  /** Every later attempt reports that T3 has no such thread, until `recover`. */
  readonly missingWith: (reason: string) => Effect.Effect<void>
  /** Every later attempt says the target is gone for good, until `recover`. */
  readonly goneWith: (reason: string) => Effect.Effect<void>
  readonly recover: Effect.Effect<void>
  /** Every later attempt waits, as if the session were slow to answer, until `release`. */
  readonly hold: Effect.Effect<void>
  readonly release: Effect.Effect<void>
}>()("@exangelos/application/testing/WakeTargetFake") {}

export const layerWakeTarget: Layer.Layer<WakeTarget | WakeTargetFake> = Layer.unwrap(Effect.gen(function*() {
  const attempts = yield* Ref.make<ReadonlyArray<Delivery>>([])
  const failure = yield* Ref.make(Option.none<Failure>())
  const gate = yield* Ref.make(Option.none<Deferred.Deferred<void>>())
  return Layer.merge(
    Layer.succeed(WakeTarget, {
      deliver: (session, content) =>
        Effect.flatMap(
          Effect.andThen(
            Effect.flatMap(Ref.get(gate), Option.match({ onNone: () => Effect.void, onSome: Deferred.await })),
            Ref.get(failure)
          ),
          Option.match({
          onNone: (): Effect.Effect<void, Failure> => Ref.update(attempts, (all) => [...all, { session, content }]),
          onSome: (error) =>
            Effect.andThen(
              Ref.update(attempts, (all) => [...all, { session, content, failure: error.reason }]),
              Effect.fail(error)
            )
        }))
    }),
    Layer.succeed(WakeTargetFake, {
      attempts: Ref.get(attempts),
      delivered: Effect.map(Ref.get(attempts), (all) =>
        all.filter((attempt) => attempt.failure === undefined).map((attempt) => attempt.content)),
      failWith: (reason) => Ref.set(failure, Option.some(new DeliveryFailed({ reason }))),
      missingWith: (reason) => Ref.set(failure, Option.some(new ThreadMissing({ reason }))),
      goneWith: (reason) => Ref.set(failure, Option.some(new TargetGone({ reason }))),
      recover: Ref.set(failure, Option.none()),
      hold: Effect.flatMap(Deferred.make<void>(), (deferred) => Ref.set(gate, Option.some(deferred))),
      release: Effect.flatMap(Ref.getAndSet(gate, Option.none()), Option.match({
        onNone: () => Effect.void,
        onSome: (deferred) => Effect.asVoid(Deferred.succeed(deferred, undefined))
      }))
    })
  )
}))
