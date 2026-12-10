import { describe, expect, it } from "@effect/vitest"
import { DateTime, Duration, Effect } from "effect"
import type { Connector } from "@exangelos/domain"
import { AlertSinkFake, WakeTargetFake } from "@exangelos/application/testing"
import { connector } from "../../fixtures.ts"
import { ConnectorRepository } from "../../../src/ports/ConnectorRepository.ts"
import { TestClock } from "effect/testing"
import { SubscriptionRepository } from "../../../src/ports/SubscriptionRepository.ts"
import { SubscriptionIntake } from "../../../src/seam/SubscriptionIntake.ts"
import { deliverDue } from "../../../src/subscriptions/daemon/Delivery.ts"
import { eventsOf, layer, reload, reported, seed, wakesOf } from "./support.ts"
import { ConnectorAccessFake } from "@exangelos/application/testing"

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
