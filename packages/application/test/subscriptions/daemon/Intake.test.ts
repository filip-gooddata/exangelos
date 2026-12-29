import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Option } from "effect"
import { Ids } from "@exangelos/domain"
import { AlertSinkFake, ConnectorAccessFake, WakeTargetFake } from "@exangelos/application/testing"
import { TestClock } from "effect/testing"
import { ConnectorRepository } from "../../../src/ports/ConnectorRepository.ts"
import { SubscriptionIntake } from "../../../src/seam/SubscriptionIntake.ts"
import { SubscriptionSignals } from "../../../src/subscriptions/Signals.ts"
import { deliverDue } from "../../../src/subscriptions/daemon/Delivery.ts"
import { connector } from "../../fixtures.ts"
import { eventsOf, github, layer, reload, reported, seed, wakesOf } from "./support.ts"

const pendingNumbers = Effect.gen(function*() {
  const target = yield* WakeTargetFake
  return (yield* target.delivered).map((content) => content.pending.map((line) => line.number))
})

describe("SubscriptionIntake", () => {
  it.effect("keeps new selected events with their cursor and wakes once per window", () =>
    Effect.gen(function*() {
      const intake = yield* SubscriptionIntake
      const subscription = yield* seed({ eventTypes: [Ids.EventType.make("tick")] })

      yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("a"), cursor: "c1" })
      yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("a") })
      yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("b", "other") })
      yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("c"), cursor: "c2" })

      expect((yield* eventsOf(subscription)).map((event) => [event.number, event.dedupeKey])).toEqual([[1, "a"], [2, "c"]])
      expect((yield* reload(subscription)).cursor).toBe("c2")

      yield* deliverDue
      expect(yield* pendingNumbers).toEqual([])
      yield* TestClock.adjust("5 seconds")
      yield* deliverDue
      expect(yield* pendingNumbers).toEqual([[1, 2]])

      yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("d") })
      yield* deliverDue
      expect(yield* pendingNumbers).toEqual([[1, 2], [1, 2, 3]])
    }).pipe(Effect.provide(layer)))

  it.effect("raises an event alert for a subscription with event alerts on while they are off globally", () =>
    Effect.gen(function*() {
      const intake = yield* SubscriptionIntake
      const alerted = yield* seed({ eventAlerts: true })
      const quiet = yield* seed()

      yield* intake.ingest(alerted.id, { _tag: "Event", event: reported("a") })
      yield* intake.ingest(quiet.id, { _tag: "Event", event: reported("b") })

      const shown = yield* (yield* AlertSinkFake).shown
      expect(shown.map((alert) => alert._tag === "Event" ? [alert.subscription, alert.event.dedupeKey] : alert._tag))
        .toEqual([[alerted.id, "a"]])
    }).pipe(Effect.provide(layer)))

  it.effect("pauses at the backlog count with one paused wake and stops the stream", () =>
    Effect.gen(function*() {
      const intake = yield* SubscriptionIntake
      const access = yield* ConnectorAccessFake
      const subscription = yield* seed()

      const verdicts: Array<string> = []
      for (let index = 1; index <= 20; index++) {
        verdicts.push(yield* intake.ingest(subscription.id, { _tag: "Event", event: reported(`k${index}`) }))
      }

      expect(verdicts.filter((verdict) => verdict === "stop")).toHaveLength(1)
      expect(verdicts.at(-1)).toBe("stop")
      expect((yield* reload(subscription)).state).toEqual({
        _tag: "Paused",
        reason: { _tag: "BacklogCount", limit: 20 }
      })
      const undelivered = (yield* wakesOf(subscription)).filter((wake) => wake.state === "waiting")
      expect(undelivered.map((wake) => wake.reason)).toEqual(["paused"])
      expect(yield* access.watched).not.toContain(subscription.id)
    }).pipe(Effect.provide(layer)))

  it.effect("ends at max events and on an End item with one ended wake", () =>
    Effect.gen(function*() {
      const intake = yield* SubscriptionIntake
      const capped = yield* seed({ maxEvents: 2 })
      const ending = yield* seed()

      expect(yield* intake.ingest(capped.id, { _tag: "Event", event: reported("a") })).toBe("continue")
      expect(yield* intake.ingest(capped.id, { _tag: "Event", event: reported("b") })).toBe("stop")
      expect(yield* intake.ingest(ending.id, { _tag: "End", reason: "the repository was deleted" })).toBe("stop")

      expect((yield* reload(capped)).state).toEqual({ _tag: "Ended", reason: { _tag: "MaxEvents" } })
      expect((yield* reload(ending)).state).toEqual({
        _tag: "Ended",
        reason: { _tag: "Connector", reason: "the repository was deleted" }
      })
      for (const subscription of [capped, ending]) {
        const undelivered = (yield* wakesOf(subscription)).filter((wake) => wake.state === "waiting")
        expect(undelivered.map((wake) => wake.reason)).toEqual(["ended"])
      }
    }).pipe(Effect.provide(layer)))

  it.effect("waits on a Pending item without an event or wake, once, until a Cursor or Event clears it", () =>
    Effect.gen(function*() {
      const intake = yield* SubscriptionIntake
      const once = yield* seed({ maxEvents: 1 })
      const waiting = { _tag: "Pending", reason: "Not in the local cache yet", cursor: "c1" } as const

      expect(yield* intake.ingest(once.id, waiting)).toBe("continue")
      const stored = yield* reload(once)
      expect(stored).toMatchObject({ state: { _tag: "Active" }, cursor: "c1", waiting: "Not in the local cache yet", lastNumber: 0 })
      expect(yield* intake.ingest(once.id, waiting)).toBe("continue")
      expect(yield* reload(once)).toBe(stored)
      yield* TestClock.adjust("5 seconds")
      yield* deliverDue
      expect(yield* eventsOf(once)).toEqual([])
      expect(yield* wakesOf(once)).toEqual([])

      yield* intake.ingest(once.id, { _tag: "Cursor", cursor: "c1" })
      expect((yield* reload(once)).waiting).toBeUndefined()
      yield* intake.ingest(once.id, waiting)
      expect(yield* intake.ingest(once.id, { _tag: "Event", event: reported("a") })).toBe("stop")
      expect(yield* reload(once)).toMatchObject({ state: { _tag: "Ended" }, cursor: "c1", lastNumber: 1 })
      expect((yield* reload(once)).waiting).toBeUndefined()
    }).pipe(Effect.provide(layer)))

  it.effect("ignores Pending and End from a stream with a stale workflow hint", () =>
    Effect.gen(function*() {
      const intake = yield* SubscriptionIntake
      const subscription = yield* seed({
        wakeTarget: Option.some({ harness: "t3-workflow", sessionId: "run_1/conversation-watch/wake" })
      })
      const pending = { _tag: "Pending", cursor: "c1", reason: "Waiting for this thread" } as const
      const end = { _tag: "End", reason: "Couldn't find this thread" } as const

      expect(yield* intake.ingest(subscription.id, pending, false)).toBe("continue")
      expect(yield* intake.ingest(subscription.id, end, false)).toBe("continue")
      expect(yield* reload(subscription)).toEqual(subscription)
      expect(yield* wakesOf(subscription)).toEqual([])

      expect(yield* intake.ingest(subscription.id, pending, true)).toBe("continue")
      expect(yield* reload(subscription)).toMatchObject({ cursor: "c1", waiting: pending.reason })
    }).pipe(Effect.provide(layer)))

  it.effect("keeps a Renamed subject beside the original, wakes with both, and clears it when the original returns", () =>
    Effect.gen(function*() {
      const intake = yield* SubscriptionIntake
      const target = yield* WakeTargetFake
      const subscription = yield* seed()
      yield* intake.ingest(subscription.id, { _tag: "Cursor", cursor: "c1" })

      expect(yield* intake.ingest(subscription.id, { _tag: "Renamed", subject: "c/d" })).toBe("continue")
      const stored = yield* reload(subscription)
      expect(stored).toMatchObject({ id: subscription.id, subject: "a/b", renamed: "c/d", cursor: "c1", lastNumber: 0 })
      yield* intake.ingest(subscription.id, { _tag: "Renamed", subject: "c/d" })
      expect(yield* reload(subscription)).toBe(stored)
      expect(yield* eventsOf(subscription)).toEqual([])

      yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("a"), cursor: "c2" })
      yield* TestClock.adjust("5 seconds")
      yield* deliverDue
      expect((yield* target.delivered).map((content) => content.subject)).toEqual(["c/d (was a/b)"])

      yield* intake.ingest(subscription.id, { _tag: "Renamed", subject: "a/b" })
      expect((yield* reload(subscription)).renamed).toBeUndefined()
      expect(yield* reload(subscription)).toMatchObject({ cursor: "c2", lastNumber: 1 })
    }).pipe(Effect.provide(layer)))

  it.effect("sends one suspended wake once the connector has been unavailable an hour to subscriptions with outage wakes, and drops it on return", () =>
    Effect.gen(function*() {
      const intake = yield* SubscriptionIntake
      const since = yield* DateTime.now
      const failing = { ...connector("github"), process: "failing" as const, unavailableSince: since }
      const first = yield* seed({ outageWakes: true }, failing)
      const second = yield* seed({ outageWakes: true }, failing)
      const quiet = yield* seed({}, failing)

      yield* intake.connectorChanged(failing)
      expect(yield* wakesOf(first)).toEqual([])

      yield* TestClock.adjust("1 hour")
      yield* intake.connectorChanged(failing)
      yield* intake.connectorChanged(failing)
      for (const subscription of [first, second]) {
        expect((yield* wakesOf(subscription)).map((wake) => [wake.reason, wake.state])).toEqual([["suspended", "waiting"]])
      }
      expect(yield* wakesOf(quiet)).toEqual([])

      yield* intake.connectorChanged(connector("github"))
      expect((yield* wakesOf(first)).map((wake) => wake.state)).toEqual(["dropped"])
    }).pipe(Effect.provide(layer)))

  it.effect("still sends event wakes for a removed connector and one suspended wake after an hour", () =>
    Effect.gen(function*() {
      const intake = yield* SubscriptionIntake
      const connectors = yield* ConnectorRepository
      const target = yield* WakeTargetFake
      const subscription = yield* seed({ outageWakes: true })
      yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("a") })
      const since = yield* DateTime.now
      yield* connectors.remove(github, { connector: github, kind: "remove", actor: { _tag: "You" }, at: since })
      yield* intake.connectorRemoved(github, since, "it was removed")

      yield* TestClock.adjust("5 seconds")
      yield* deliverDue
      yield* TestClock.adjust("1 hour")
      yield* intake.connectorRemoved(github, since, "it was removed")
      yield* intake.connectorRemoved(github, since, "it was removed")
      yield* deliverDue
      yield* intake.connectorRemoved(github, since, "it was removed")

      expect((yield* wakesOf(subscription)).map((wake) => [wake.reason, wake.state])).toEqual([
        ["events", "delivered"],
        ["suspended", "delivered"]
      ])
      expect((yield* target.delivered).map((content) => content.why)).toEqual([
        { _tag: "Events" },
        { _tag: "Suspended", since, problem: "it was removed" }
      ])
    }).pipe(Effect.provide(layer)))

  it.effect("tells listeners when the observation of a subscription starts failing and when it recovers", () =>
    Effect.gen(function*() {
      const intake = yield* SubscriptionIntake
      const subscription = yield* seed()
      const listening = yield* (yield* SubscriptionSignals).listen(subscription.id)
      const failure = { category: "unavailable", reason: "socket closed", since: yield* DateTime.now } as const

      yield* intake.observationFailing(subscription.id, failure)
      yield* listening.next
      yield* intake.observationRecovered(subscription.id)
      yield* listening.next
    }).pipe(Effect.scoped, Effect.provide(layer)))
})
