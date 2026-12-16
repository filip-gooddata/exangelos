import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Option } from "effect"
import { Ids, Subscription } from "@exangelos/domain"
import type { Catalogue, Event, Session } from "@exangelos/domain"
import { ConnectorAccessFake } from "@exangelos/application/testing"
import { ConnectorRepository } from "../../../src/ports/ConnectorRepository.ts"
import { SubscriptionRepository } from "../../../src/ports/SubscriptionRepository.ts"
import { WakeRepository } from "../../../src/ports/WakeRepository.ts"
import { commit } from "../../../src/subscriptions/Transitions.ts"
import { controlChecked, retarget, subscribe } from "../../../src/subscriptions/useCases/index.ts"
import { catalogue, connector } from "../../fixtures.ts"
import { layerHarness } from "../harness.ts"

const own: Session.Session = { harness: "t3", sessionId: "own" }
const other: Session.Session = { harness: "codex", sessionId: "other" }
const ownActor: Session.Actor = { _tag: "Session", session: own }
const you: Session.Actor = { _tag: "You" }
const prs = Ids.ConnectorName.make("github-pr")

const subscribed = Effect.gen(function*() {
  yield* (yield* ConnectorRepository).store(connector("github-pr"))
  yield* (yield* ConnectorAccessFake).define(prs, {
    catalogue,
    describe: (parameters: Catalogue.Parameters) =>
      Effect.succeed({ catalogue, parameters, subject: `pr ${String(parameters.pr)}`, label: "PR" })
  })
  return yield* subscribe(
    ownActor,
    { connector: prs, parameters: { pr: 7 }, intent: "Merge once CI is green", target: { _tag: "Caller" }, similarOk: [] },
    [own]
  )
})

const expect_ = (subscription: Subscription.Subscription) => ({
  target: Option.fromUndefinedOr(subscription.wakeTarget),
  revision: Subscription.revision(subscription)
})

const changesOf = (id: Ids.SubscriptionId) =>
  Effect.gen(function*() {
    return yield* (yield* SubscriptionRepository).changes(id)
  })

describe("checked controls", () => {
  it.effect("pause as you records a human change with its detail and wakes the target", () =>
    Effect.gen(function*() {
      const subscription = yield* subscribed
      const outcome = yield* controlChecked(you, {
        id: subscription.id,
        action: "pause",
        expected: expect_(subscription),
        detail: "local-api"
      })
      expect(outcome.applied).toBe(true)
      expect(outcome.subscription.state).toEqual({ _tag: "Paused", reason: { _tag: "Actor", actor: you } })
      expect((yield* changesOf(subscription.id)).at(-1)).toMatchObject({ kind: "pause", actor: you, detail: "local-api" })
      expect((yield* (yield* WakeRepository).list(subscription.id)).map((wake) => wake.reason)).toEqual(["paused"])
    }).pipe(Effect.provide(layerHarness)))

  it.effect("returns an already applied control unchanged, even with an old revision", () =>
    Effect.gen(function*() {
      const subscription = yield* subscribed
      const first = yield* controlChecked(you, { id: subscription.id, action: "pause", expected: expect_(subscription) })
      const again = yield* controlChecked(you, { id: subscription.id, action: "pause", expected: expect_(subscription) })
      expect(again).toEqual({ applied: false, subscription: first.subscription })
      expect((yield* changesOf(subscription.id)).filter((change) => change.kind === "pause")).toHaveLength(1)
    }).pipe(Effect.provide(layerHarness)))

  it.effect("refuses a stale revision and a changed target without changing anything", () =>
    Effect.gen(function*() {
      const subscription = yield* subscribed
      const stale = expect_(subscription)
      const paused = yield* controlChecked(you, { id: subscription.id, action: "pause", expected: stale })
      const resumeStale = yield* Effect.flip(controlChecked(you, { id: subscription.id, action: "resume", expected: stale }))
      expect(resumeStale).toMatchObject({ _tag: "ExpectationFailed", kind: "revision" })

      const wrongTarget = yield* Effect.flip(controlChecked(you, {
        id: subscription.id,
        action: "cancel",
        expected: { ...expect_(paused.subscription), target: Option.some(other) }
      }))
      expect(wrongTarget).toMatchObject({ _tag: "ExpectationFailed", kind: "target" })
      const pullOnly = yield* Effect.flip(controlChecked(you, {
        id: subscription.id,
        action: "cancel",
        expected: { ...expect_(paused.subscription), target: Option.none() }
      }))
      expect(pullOnly).toMatchObject({ kind: "target" })

      const retargeted = yield* retarget(you, { id: subscription.id, target: { _tag: "Session", session: other } }, [])
      const afterRetarget = yield* Effect.flip(controlChecked(you, {
        id: subscription.id,
        action: "cancel",
        expected: expect_(paused.subscription)
      }))
      expect(afterRetarget).toMatchObject({ kind: "target" })
      expect(retargeted.state._tag).toBe("Paused")
      const kept = Option.getOrThrow(yield* (yield* SubscriptionRepository).find(subscription.id))
      expect(kept.state._tag).toBe("Paused")
    }).pipe(Effect.provide(layerHarness)))

  it.effect("resume keeps the backlog refusal and cancel is terminal", () =>
    Effect.gen(function*() {
      const subscription = yield* subscribed
      const now = yield* DateTime.now
      const events: Array<Event.Event> = Array.from({ length: 20 }, (_, index) => ({
        id: Ids.EventId.make(`evt_${index + 1}`),
        subscription: subscription.id,
        number: index + 1,
        type: Ids.EventType.make("tick"),
        occurredAt: now,
        receivedAt: now,
        summary: `tick ${index + 1}`,
        payload: {},
        dedupeKey: `tick-${index + 1}`
      }))
      const loaded = { ...subscription, lastNumber: 20 }
      yield* commit(Option.some(subscription), { subscription: loaded, wake: Option.none(), events })
      const paused = yield* controlChecked(you, { id: subscription.id, action: "pause", expected: expect_(loaded) })
      const refused = yield* Effect.flip(controlChecked(you, {
        id: subscription.id,
        action: "resume",
        expected: expect_(paused.subscription)
      }))
      expect(refused).toMatchObject({ _tag: "BacklogOverLimit", pending: 20 })
      expect((yield* (yield* WakeRepository).list(subscription.id)).length).toBeGreaterThan(0)

      const cancelled = yield* controlChecked(you, { id: subscription.id, action: "cancel", expected: expect_(paused.subscription) })
      expect(cancelled.subscription.state).toEqual({ _tag: "Cancelled", actor: you })
      const resumeCancelled = yield* Effect.flip(controlChecked(you, {
        id: subscription.id,
        action: "resume",
        expected: expect_(cancelled.subscription)
      }))
      expect(resumeCancelled).toMatchObject({ _tag: "NotAllowed", action: "resume", state: "Cancelled" })
    }).pipe(Effect.provide(layerHarness)))

  it.effect("fails for an unknown subscription", () =>
    Effect.gen(function*() {
      const missing = yield* Effect.flip(controlChecked(you, {
        id: Ids.SubscriptionId.make("sub_missing"),
        action: "pause",
        expected: { target: Option.none(), revision: "r1-0" }
      }))
      expect(missing._tag).toBe("SubscriptionNotFound")
    }).pipe(Effect.provide(layerHarness)))
})
