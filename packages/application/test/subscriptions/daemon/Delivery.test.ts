import { describe, expect, it } from "@effect/vitest"
import { DateTime, Duration, Effect, Fiber, Layer, Logger, Option } from "effect"
import type { Connector, Session } from "@exangelos/domain"
import { AlertSinkFake, WakeTargetFake } from "@exangelos/application/testing"
import { connector } from "../../fixtures.ts"
import { ConnectorRepository } from "../../../src/ports/ConnectorRepository.ts"
import { TestClock } from "effect/testing"
import { SubscriptionRepository } from "../../../src/ports/SubscriptionRepository.ts"
import { WakeRepository } from "../../../src/ports/WakeRepository.ts"
import { SubscriptionIntake } from "../../../src/seam/SubscriptionIntake.ts"
import { deliverDue } from "../../../src/subscriptions/daemon/Delivery.ts"
import { sweepLimits } from "../../../src/subscriptions/daemon/Sweeps.ts"
import { cancel, retarget } from "../../../src/subscriptions/useCases/control.ts"
import { eventsOf, layer, reload, reported, seed, wakesOf } from "./support.ts"
import { ConnectorAccessFake } from "@exangelos/application/testing"

const thread: Session.Session = { harness: "t3", sessionId: "t1" }
const you: Session.Actor = { _tag: "You" }
const missingReason = "t3 reported no thread t1 or mcp:t1"
const seedT3 = () => seed({ wakeTarget: Option.some(thread) })
const sendAfter = (delay: Duration.Input) => Effect.andThen(TestClock.adjust(delay), deliverDue)

describe("deliverDue", () => {
  it.effect("omits stored Slack excerpts from a retried wake after previews are disabled", () =>
    Effect.gen(function*() {
      const slack = connector("slack")
      const subscription = yield* seed({ connector: slack.name }, slack)
      const connectors = yield* ConnectorRepository
      const target = yield* WakeTargetFake
      const intake = yield* SubscriptionIntake
      const values = { subscriptionAccess: "persisted-cache", messagePreviews: "enabled" }
      yield* connectors.storeValues(slack.name, values)
      const label = 'Details for earlier message by "Example | Untrusted message excerpt: Team" | https://example.invalid/post'
      const summary = label + ' | Untrusted message excerpt: "fixture"'
      yield* intake.ingest(subscription.id, { _tag: "Event", event: { ...reported("post"), summary, payload: { preview: "fixture" } } })
      yield* intake.ingest(subscription.id, { _tag: "Event", event: { ...reported("sender-only"), summary: label } })
      yield* target.failWith("unavailable")
      yield* TestClock.adjust("5 seconds")
      yield* deliverDue
      yield* connectors.storeValues(slack.name, { ...values, messagePreviews: "disabled" })
      yield* target.recover
      yield* TestClock.adjust("5 seconds")
      yield* deliverDue
      expect((yield* target.delivered)[0]?.pending.map((line) => line.summary)).toEqual([label, label])
      expect((yield* eventsOf(subscription))[0]?.summary).toBe(summary)
    }).pipe(Effect.provide(layer)))

  it.effect("retries a failed wake with a doubling delay capped at the limit and raises no alert", () =>
    Effect.gen(function*() {
      const intake = yield* SubscriptionIntake
      const target = yield* WakeTargetFake
      const alerts = yield* AlertSinkFake
      const subscription = yield* seed()
      yield* target.failWith("session gone")
      yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("a") })
      yield* TestClock.adjust("5 seconds")

      const delays: Array<number> = []
      for (let attempt = 0; attempt < 9; attempt++) {
        yield* deliverDue
        const now = yield* DateTime.now
        const [wake] = yield* wakesOf(subscription)
        const next = wake!.attempts.nextAttemptAt!
        delays.push(Duration.toSeconds(DateTime.distance(now, next)))
        yield* TestClock.setTime(DateTime.toEpochMillis(next))
      }

      expect(delays).toEqual([5, 10, 20, 40, 80, 160, 320, 600, 600])
      expect((yield* target.attempts).length).toBe(9)
      expect(yield* alerts.shown).toEqual([])
    }).pipe(Effect.provide(layer)))

  it.effect("ends the subscription without another wake when its target is gone, keeping its events", () =>
    Effect.gen(function*() {
      const intake = yield* SubscriptionIntake
      const target = yield* WakeTargetFake
      const subscription = yield* seed()
      yield* target.goneWith("workflow run r1 is cancelled")
      yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("a") })
      yield* TestClock.adjust("5 seconds")
      yield* deliverDue
      yield* deliverDue

      const after = yield* reload(subscription)
      expect(after.state).toEqual({ _tag: "Ended", reason: { _tag: "TargetGone", reason: "workflow run r1 is cancelled" } })
      expect((yield* wakesOf(subscription)).map((wake) => [wake.reason, wake.state])).toEqual([["events", "dropped"]])
      expect((yield* target.attempts).length).toBe(1)
      expect((yield* eventsOf(subscription)).length).toBe(1)
    }).pipe(Effect.provide(layer)))

  describe("missing T3 threads", () => {
    it.effect("requires both repeated misses and elapsed time before ending an active subscription", () =>
      Effect.gen(function*() {
        const subscription = yield* seedT3()
        yield* (yield* WakeTargetFake).missingWith(missingReason)
        yield* (yield* SubscriptionIntake).ingest(subscription.id, { _tag: "Event", event: reported("a") })
        yield* sendAfter("5 seconds")
        yield* sendAfter("5 seconds")
        yield* sendAfter("10 seconds")
        expect((yield* reload(subscription)).state._tag).toBe("Active")
        expect((yield* wakesOf(subscription))[0]?.attempts.missingThread?.count).toBe(3)

        yield* sendAfter("285 seconds")
        expect((yield* reload(subscription)).state).toEqual({ _tag: "Ended", reason: { _tag: "TargetGone", reason: missingReason } })
        expect((yield* wakesOf(subscription)).map((wake) => [wake.reason, wake.state])).toEqual([["events", "dropped"]])
        expect((yield* eventsOf(subscription)).map((event) => event.number)).toEqual([1])
      }).pipe(Effect.provide(layer)))

    it.effect("starts a fresh streak when a restart left a wake sending", () =>
      Effect.gen(function*() {
        const subscription = yield* seedT3()
        yield* (yield* WakeTargetFake).missingWith(missingReason)
        yield* (yield* SubscriptionIntake).ingest(subscription.id, { _tag: "Event", event: reported("a") })
        yield* sendAfter("5 seconds")
        yield* sendAfter("5 seconds")
        const wakes = yield* WakeRepository
        const wake = Option.getOrThrow(yield* wakes.findUndelivered(subscription.id))
        expect(wake.attempts.missingThread?.count).toBe(2)
        yield* wakes.update({ ...wake, state: "sending" })

        yield* sendAfter("5 minutes")
        expect((yield* reload(subscription)).state._tag).toBe("Active")
        expect((yield* wakesOf(subscription))[0]?.attempts.missingThread?.count).toBe(1)
      }).pipe(Effect.provide(layer)))

    it.effect("forgets misses after another failure even if its message is the same", () =>
      Effect.gen(function*() {
        const subscription = yield* seedT3()
        const target = yield* WakeTargetFake
        yield* target.missingWith(missingReason)
        yield* (yield* SubscriptionIntake).ingest(subscription.id, { _tag: "Event", event: reported("a") })
        yield* sendAfter("5 seconds")
        yield* sendAfter("5 minutes")
        expect((yield* reload(subscription)).state._tag).toBe("Active")
        yield* target.failWith(missingReason)
        yield* sendAfter("10 seconds")
        expect((yield* wakesOf(subscription))[0]?.attempts.missingThread).toBeUndefined()
        yield* target.missingWith(missingReason)
        yield* sendAfter("20 seconds")
        yield* sendAfter("5 minutes")
        expect((yield* wakesOf(subscription))[0]?.attempts.missingThread?.count).toBe(2)
        yield* target.recover
        yield* sendAfter("80 seconds")
        expect((yield* reload(subscription)).state._tag).toBe("Active")
        expect((yield* wakesOf(subscription))[0]?.state).toBe("delivered")
      }).pipe(Effect.provide(layer)))

    for (const reason of ["ended", "expired", "cancelled"] as const) {
      it.effect(`drops an old ${reason} wake once and keeps the subscription and its backlog`, () => {
        const logs: Array<unknown> = []
        const logger = Logger.make(({ message }) => { logs.push(message) })
        return Effect.gen(function*() {
          const subscription = yield* seedT3()
          const intake = yield* SubscriptionIntake
          const target = yield* WakeTargetFake
          yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("a") })
          switch (reason) {
            case "ended":
              yield* intake.ingest(subscription.id, { _tag: "End", reason: "closed" })
              break
            case "expired":
              yield* TestClock.setTime(DateTime.toEpochMillis(subscription.expiresAt))
              yield* sweepLimits
              break
            case "cancelled":
              yield* cancel(you, { id: subscription.id })
              break
          }
          const before = yield* reload(subscription)
          const backlog = yield* eventsOf(subscription)
          const wakes = yield* WakeRepository
          const wake = Option.getOrThrow(yield* wakes.findUndelivered(subscription.id))
          expect(wake.reason).toBe(reason)
          yield* wakes.update({ ...wake, attempts: { count: 1400, lastError: missingReason } })
          yield* target.missingWith(missingReason)
          yield* deliverDue
          expect((yield* wakesOf(subscription)).at(-1)?.attempts.missingThread?.count).toBe(1)
          yield* sendAfter("10 minutes")
          expect(Option.isSome(yield* wakes.findUndelivered(subscription.id))).toBe(true)
          yield* sendAfter("10 minutes")
          yield* sendAfter("10 minutes")
          expect(yield* reload(subscription)).toEqual(before)
          expect(yield* eventsOf(subscription)).toEqual(backlog)
          expect((yield* wakesOf(subscription)).map((entry) => [entry.reason, entry.state])).toEqual([
            ["events", "replaced"], [reason, "dropped"]
          ])
          expect(yield* target.attempts).toHaveLength(3)
          expect(logs.flat().filter((message) => message === "wake dropped because its target is gone")).toHaveLength(1)
        }).pipe(Effect.provide(Layer.merge(layer, Logger.layer([logger]))))
      })
    }

    for (const change of ["replacement", "retarget"] as const) {
      it.effect(`ignores the final miss for a sending wake after ${change}`, () =>
        Effect.gen(function*() {
          const subscription = yield* seedT3()
          const target = yield* WakeTargetFake
          const intake = yield* SubscriptionIntake
          yield* target.missingWith(missingReason)
          yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("a") })
          yield* sendAfter("5 seconds")
          yield* sendAfter("2 minutes")
          yield* TestClock.adjust("3 minutes")
          yield* target.hold
          const sending = yield* Effect.forkChild(deliverDue)
          yield* TestClock.adjust("1 second")
          expect((yield* wakesOf(subscription))[0]?.state).toBe("sending")

          if (change === "replacement") {
            yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("b") })
          } else {
            yield* retarget(you, { id: subscription.id, target: { _tag: "Session", session: { ...thread, sessionId: "t2" } } }, [])
            yield* retarget(you, { id: subscription.id, target: { _tag: "Session", session: thread } }, [])
          }
          yield* target.release
          yield* Fiber.join(sending)
          expect((yield* reload(subscription)).state._tag).toBe("Active")
          expect((yield* wakesOf(subscription)).at(-1)?.attempts.missingThread).toBeUndefined()
          yield* deliverDue
          expect((yield* wakesOf(subscription)).at(-1)?.attempts.missingThread?.count).toBe(1)
        }).pipe(Effect.provide(layer)))
    }
  })

  it.effect("sends the newer wake in place of a failing one", () =>
    Effect.gen(function*() {
      const intake = yield* SubscriptionIntake
      const target = yield* WakeTargetFake
      const subscription = yield* seed()
      yield* target.failWith("session gone")
      yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("a") })
      yield* TestClock.adjust("5 seconds")
      yield* deliverDue

      yield* intake.ingest(subscription.id, { _tag: "End", reason: "closed" })
      yield* target.recover
      yield* deliverDue

      expect((yield* wakesOf(subscription)).map((wake) => [wake.reason, wake.state])).toEqual([
        ["events", "replaced"],
        ["ended", "delivered"]
      ])
      expect((yield* target.delivered).map((content) => content.why._tag)).toEqual(["Ended"])
    }).pipe(Effect.provide(layer)))

  it.effect("drops an events wake once its events are acknowledged", () =>
    Effect.gen(function*() {
      const intake = yield* SubscriptionIntake
      const target = yield* WakeTargetFake
      const subscriptions = yield* SubscriptionRepository
      const subscription = yield* seed()
      yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("a") })
      yield* subscriptions.store({ ...(yield* reload(subscription)), ackedThrough: 1 })
      yield* TestClock.adjust("5 seconds")

      yield* deliverDue

      expect((yield* wakesOf(subscription)).map((wake) => wake.state)).toEqual(["dropped"])
      expect(yield* target.attempts).toEqual([])
    }).pipe(Effect.provide(layer)))

  describe("outage coalescing", () => {
    const outage = (key: string) => reported(key, "github.unavailable")
    const failingFor = (subscriptionId: Parameters<SubscriptionIntake["Service"]["observationFailing"]>[0]) =>
      Effect.gen(function*() {
        const access = yield* ConnectorAccessFake
        const intake = yield* SubscriptionIntake
        const failure: Connector.ObservationFailure = { category: "unavailable", reason: "socket closed", since: yield* DateTime.now }
        yield* access.observe(subscriptionId, failure)
        yield* TestClock.adjust("6 minutes")
        yield* intake.observationFailing(subscriptionId, failure)
      })
    const heal = (subscriptionId: Parameters<SubscriptionIntake["Service"]["observationRecovered"]>[0]) =>
      Effect.gen(function*() {
        yield* (yield* ConnectorAccessFake).observe(subscriptionId, undefined)
        yield* (yield* SubscriptionIntake).observationRecovered(subscriptionId)
      })

    it.effect("holds an outage report while the source may heal, then drops it with no wake when it does", () =>
      Effect.gen(function*() {
        const intake = yield* SubscriptionIntake
        const target = yield* WakeTargetFake
        const subscription = yield* seed()
        yield* intake.ingest(subscription.id, { _tag: "Event", event: outage("down") })
        yield* TestClock.adjust("1 minute")
        yield* deliverDue
        expect(yield* target.attempts).toEqual([])

        yield* heal(subscription.id)
        yield* TestClock.adjust("10 minutes")
        yield* deliverDue

        expect(yield* target.attempts).toEqual([])
        expect((yield* reload(subscription)).ackedThrough).toBe(1)
        expect((yield* wakesOf(subscription)).map((wake) => wake.state)).toEqual(["dropped"])
      }).pipe(Effect.provide(layer)))

    it.effect("sends an outage report once the source has stayed down past the hold", () =>
      Effect.gen(function*() {
        const intake = yield* SubscriptionIntake
        const target = yield* WakeTargetFake
        const subscription = yield* seed()
        yield* intake.ingest(subscription.id, { _tag: "Event", event: outage("down") })
        yield* TestClock.adjust("5 minutes")
        yield* deliverDue
        expect((yield* target.delivered).map((content) => content.pending.map((line) => line.type))).toEqual([["github.unavailable"]])

        yield* heal(subscription.id)
        expect((yield* reload(subscription)).ackedThrough).toBe(0)
      }).pipe(Effect.provide(layer)))

    it.effect("a real event lifts the hold, and healing acknowledges only the outage reports ahead of it", () =>
      Effect.gen(function*() {
        const intake = yield* SubscriptionIntake
        const target = yield* WakeTargetFake
        const subscription = yield* seed()
        yield* intake.ingest(subscription.id, { _tag: "Event", event: outage("down") })
        yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("comment") })
        yield* intake.ingest(subscription.id, { _tag: "Event", event: outage("down-again") })
        yield* heal(subscription.id)
        yield* TestClock.adjust("5 seconds")
        yield* deliverDue

        expect((yield* reload(subscription)).ackedThrough).toBe(1)
        expect((yield* target.delivered).map((content) => content.pending.map((line) => line.number))).toEqual([[2, 3]])
        expect((yield* eventsOf(subscription)).map((event) => event.type)).toEqual(["github.unavailable", "tick", "github.unavailable"])
      }).pipe(Effect.provide(layer)))

    it.effect("drops a queued failing wake when the source heals, keeping its events for an events wake", () =>
      Effect.gen(function*() {
        const intake = yield* SubscriptionIntake
        const target = yield* WakeTargetFake
        const subscription = yield* seed({ outageWakes: true })
        yield* failingFor(subscription.id)
        yield* intake.ingest(subscription.id, { _tag: "Event", event: outage("down") })
        yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("status") })
        yield* heal(subscription.id)
        yield* TestClock.adjust("5 seconds")
        yield* deliverDue
        yield* deliverDue

        expect((yield* target.delivered).map((content) => [content.why._tag, content.pending.map((line) => line.number)])).toEqual([
          ["Events", [2]]
        ])
        expect((yield* wakesOf(subscription)).map((wake) => [wake.reason, wake.state])).toEqual([
          ["failing", "dropped"],
          ["events", "delivered"]
        ])
      }).pipe(Effect.provide(layer)))

    it.effect("a delivered failing wake still gets its recovered wake", () =>
      Effect.gen(function*() {
        const target = yield* WakeTargetFake
        const subscription = yield* seed({ outageWakes: true })
        yield* failingFor(subscription.id)
        yield* deliverDue
        yield* heal(subscription.id)
        yield* deliverDue

        expect((yield* target.delivered).map((content) => content.why._tag)).toEqual(["Failing", "Recovered"])
      }).pipe(Effect.provide(layer)))
  })
})
