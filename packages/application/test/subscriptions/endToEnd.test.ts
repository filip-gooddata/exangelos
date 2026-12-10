import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { Ids } from "@exangelos/domain"
import type { Catalogue, Connector, Session } from "@exangelos/domain"
import { ConnectorAccessFake, WakeTargetFake } from "@exangelos/application/testing"
import { ConnectorRepository } from "../../src/ports/ConnectorRepository.ts"
import { SubscriptionIntake } from "../../src/seam/SubscriptionIntake.ts"
import { deliverDue } from "../../src/subscriptions/daemon/Delivery.ts"
import { list, show, subscribe, update } from "../../src/subscriptions/useCases/index.ts"
import { catalogue, connector } from "../fixtures.ts"
import { layer, reported, wakesOf } from "./daemon/support.ts"

const own: Session.Session = { harness: "t3", sessionId: "own" }
const prs = Ids.ConnectorName.make("github-pr")

describe("a subscription end to end", () => {
  it.effect("subscribe, ingest and a delivered wake", () =>
    Effect.gen(function*() {
      yield* (yield* ConnectorRepository).store(connector("github-pr"))
      const access = yield* ConnectorAccessFake
      yield* access.define(prs, {
        catalogue,
        describe: (parameters: Catalogue.Parameters) =>
          Effect.succeed({ catalogue, parameters, subject: "pr 7", label: "PR" })
      })
      const subscription = yield* subscribe({ _tag: "Session", session: own }, {
        connector: prs,
        parameters: { pr: 7 },
        intent: "Merge once CI is green",
        target: { _tag: "Caller" },
        similarOk: []
      }, [own])

      const intake = yield* SubscriptionIntake
      expect(yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("ci") })).toBe("continue")
      yield* TestClock.adjust("5 seconds")
      yield* deliverDue

      const delivered = yield* (yield* WakeTargetFake).delivered
      expect(delivered.map((content) => content.why._tag)).toEqual(["Events"])
    }).pipe(Effect.provide(layer)))

  it.effect("an observation outage: visible in list and show, one failing wake, one recovered wake, quiet when it flaps", () =>
    Effect.gen(function*() {
      yield* (yield* ConnectorRepository).store(connector("github-pr"))
      const access = yield* ConnectorAccessFake
      yield* access.define(prs, {
        catalogue,
        describe: (parameters: Catalogue.Parameters) =>
          Effect.succeed({ catalogue, parameters, subject: "pr 7", label: "PR" })
      })
      const actor = { _tag: "Session", session: own } as const
      const subscription = yield* subscribe(actor, {
        outageWakes: true,
        connector: prs,
        parameters: { pr: 7 },
        intent: "Merge once CI is green",
        target: { _tag: "Caller" },
        similarOk: []
      }, [own])
      const intake = yield* SubscriptionIntake
      const target = yield* WakeTargetFake
      const whys = Effect.map(target.delivered, (all) => all.map((content) => content.why._tag))
      const outage = (minutes: number) =>
        Effect.gen(function*() {
          const failure: Connector.ObservationFailure = {
            category: "unavailable",
            reason: "socket closed",
            since: yield* DateTime.now
          }
          yield* access.observe(subscription.id, failure)
          for (let minute = 0; minute <= minutes; minute++) {
            yield* intake.observationFailing(subscription.id, failure)
            yield* deliverDue
            if (minute < minutes) yield* TestClock.adjust("1 minute")
          }
        })
      const recover = Effect.gen(function*() {
        yield* access.observe(subscription.id, undefined)
        yield* intake.observationRecovered(subscription.id)
        yield* deliverDue
      })

      yield* outage(4)
      expect(yield* whys).toEqual([])
      yield* outage(6)
      expect(yield* whys).toEqual(["Failing"])
      expect((yield* target.delivered)[0]?.why).toMatchObject({ category: "unavailable", reason: "socket closed" })
      const [listed] = yield* list(actor, { all: false })
      expect(listed?.observation).toEqual({ category: "unavailable", since: expect.anything() })
      expect((yield* show(actor, { id: subscription.id })).subscription.observation).toMatchObject({ reason: "socket closed" })

      yield* recover
      yield* recover
      expect(yield* whys).toEqual(["Failing", "Recovered"])

      yield* outage(10)
      yield* recover
      expect(yield* whys).toEqual(["Failing", "Recovered"])
      const [quiet] = yield* list(actor, { all: false })
      expect(quiet?.observation).toBeUndefined()
    }).pipe(Effect.provide(layer)))

  it.effect("without outage wakes an outage and its recovery wake nobody", () =>
    Effect.gen(function*() {
      yield* (yield* ConnectorRepository).store(connector("github-pr"))
      const access = yield* ConnectorAccessFake
      yield* access.define(prs, {
        catalogue,
        describe: (parameters: Catalogue.Parameters) =>
          Effect.succeed({ catalogue, parameters, subject: "pr 7", label: "PR" })
      })
      const subscription = yield* subscribe({ _tag: "Session", session: own }, {
        connector: prs,
        parameters: { pr: 7 },
        intent: "Merge once CI is green",
        target: { _tag: "Caller" },
        similarOk: []
      }, [own])
      const intake = yield* SubscriptionIntake
      const target = yield* WakeTargetFake
      const failure: Connector.ObservationFailure = { category: "unavailable", reason: "socket closed", since: yield* DateTime.now }
      yield* access.observe(subscription.id, failure)
      for (let minute = 0; minute <= 10; minute++) {
        yield* intake.observationFailing(subscription.id, failure)
        yield* deliverDue
        yield* TestClock.adjust("1 minute")
      }
      yield* access.observe(subscription.id, undefined)
      yield* intake.observationRecovered(subscription.id)
      yield* deliverDue

      expect(subscription.outageWakes).toBeUndefined()
      expect(yield* target.delivered).toEqual([])
    }).pipe(Effect.provide(layer)))

  it.effect("failing and recovered wakes wait for queued events and an outage is not reported twice", () =>
    Effect.gen(function*() {
      yield* (yield* ConnectorRepository).store(connector("github-pr"))
      const access = yield* ConnectorAccessFake
      yield* access.define(prs, {
        catalogue,
        describe: (parameters: Catalogue.Parameters) =>
          Effect.succeed({ catalogue, parameters, subject: "pr 7", label: "PR" })
      })
      const subscription = yield* subscribe({ _tag: "Session", session: own }, {
        outageWakes: true,
        connector: prs,
        parameters: { pr: 7 },
        intent: "Merge once CI is green",
        target: { _tag: "Caller" },
        similarOk: []
      }, [own])
      const intake = yield* SubscriptionIntake
      const target = yield* WakeTargetFake
      const whys = Effect.map(target.delivered, (all) => all.map((content) => content.why._tag))
      const fail = (failure: Connector.ObservationFailure) =>
        Effect.gen(function*() {
          yield* access.observe(subscription.id, failure)
          yield* intake.observationFailing(subscription.id, failure)
        })
      const failure: Connector.ObservationFailure = { category: "unavailable", reason: "socket closed", since: yield* DateTime.now }

      yield* TestClock.adjust("6 minutes")
      expect(yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("ci") })).toBe("continue")
      yield* fail(failure)
      yield* TestClock.adjust("5 seconds")
      yield* deliverDue
      expect(yield* whys).toEqual(["Events"])
      yield* fail(failure)
      yield* deliverDue
      expect(yield* whys).toEqual(["Events", "Failing"])

      yield* TestClock.adjust("2 hours")
      const afterRestart = { ...failure, since: yield* DateTime.now }
      yield* fail(afterRestart)
      yield* TestClock.adjust("6 minutes")
      yield* fail(afterRestart)
      yield* deliverDue
      expect(yield* whys).toEqual(["Events", "Failing"])

      expect(yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("ci-2") })).toBe("continue")
      yield* access.observe(subscription.id, undefined)
      yield* intake.observationRecovered(subscription.id)
      yield* TestClock.adjust("5 seconds")
      yield* deliverDue
      yield* deliverDue
      expect(yield* whys).toEqual(["Events", "Failing", "Events", "Recovered"])
    }).pipe(Effect.provide(layer)))

  it.effect("a failing wake dropped when the stream recovers before it is sent owes no recovered wake", () =>
    Effect.gen(function*() {
      yield* (yield* ConnectorRepository).store(connector("github-pr"))
      const access = yield* ConnectorAccessFake
      yield* access.define(prs, {
        catalogue,
        describe: (parameters: Catalogue.Parameters) =>
          Effect.succeed({ catalogue, parameters, subject: "pr 7", label: "PR" })
      })
      const subscription = yield* subscribe({ _tag: "Session", session: own }, {
        outageWakes: true,
        connector: prs,
        parameters: { pr: 7 },
        intent: "Merge once CI is green",
        target: { _tag: "Caller" },
        similarOk: []
      }, [own])
      const intake = yield* SubscriptionIntake
      const target = yield* WakeTargetFake
      const fail = (failure: Connector.ObservationFailure) =>
        Effect.gen(function*() {
          yield* access.observe(subscription.id, failure)
          yield* intake.observationFailing(subscription.id, failure)
        })

      const failure: Connector.ObservationFailure = { category: "unavailable", reason: "socket closed", since: yield* DateTime.now }
      yield* TestClock.adjust("6 minutes")
      yield* fail(failure)
      yield* access.observe(subscription.id, undefined)
      yield* intake.observationRecovered(subscription.id)
      yield* deliverDue
      yield* deliverDue
      expect(yield* target.attempts).toEqual([])
      expect((yield* wakesOf(subscription)).map((wake) => [wake.reason, wake.state])).toEqual([["failing", "dropped"]])
    }).pipe(Effect.provide(layer)))

  it.effect("a brief read while the failing wake waits drops it and sends its event in an events wake", () =>
    Effect.gen(function*() {
      yield* (yield* ConnectorRepository).store(connector("github-pr"))
      const access = yield* ConnectorAccessFake
      yield* access.define(prs, {
        catalogue,
        describe: (parameters: Catalogue.Parameters) =>
          Effect.succeed({ catalogue, parameters, subject: "pr 7", label: "PR" })
      })
      const subscription = yield* subscribe({ _tag: "Session", session: own }, {
        outageWakes: true,
        connector: prs,
        parameters: { pr: 7 },
        intent: "Merge once CI is green",
        target: { _tag: "Caller" },
        similarOk: []
      }, [own])
      const intake = yield* SubscriptionIntake
      const target = yield* WakeTargetFake
      const failure: Connector.ObservationFailure = { category: "unavailable", reason: "socket closed", since: yield* DateTime.now }
      yield* access.observe(subscription.id, failure)
      yield* TestClock.adjust("6 minutes")
      yield* intake.observationFailing(subscription.id, failure)
      expect((yield* wakesOf(subscription)).map((wake) => [wake.reason, wake.state])).toEqual([["failing", "waiting"]])

      expect(yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("ci") })).toBe("continue")
      yield* access.observe(subscription.id, undefined)
      yield* intake.observationRecovered(subscription.id)
      yield* access.observe(subscription.id, { ...failure, since: yield* DateTime.now })
      yield* TestClock.adjust("5 seconds")
      yield* deliverDue
      yield* deliverDue
      expect(yield* target.delivered).toMatchObject([{ why: { _tag: "Events" }, pending: [{ number: 1 }] }])
    }).pipe(Effect.provide(layer)))

  it.effect("turning outage wakes off sends the events a queued failing wake took in as an events wake", () =>
    Effect.gen(function*() {
      yield* (yield* ConnectorRepository).store(connector("github-pr"))
      const access = yield* ConnectorAccessFake
      yield* access.define(prs, {
        catalogue,
        describe: (parameters: Catalogue.Parameters) =>
          Effect.succeed({ catalogue, parameters, subject: "pr 7", label: "PR" })
      })
      const subscription = yield* subscribe({ _tag: "Session", session: own }, {
        outageWakes: true,
        connector: prs,
        parameters: { pr: 7 },
        intent: "Merge once CI is green",
        target: { _tag: "Caller" },
        similarOk: []
      }, [own])
      const intake = yield* SubscriptionIntake
      const target = yield* WakeTargetFake
      const failure: Connector.ObservationFailure = { category: "unavailable", reason: "socket closed", since: yield* DateTime.now }
      yield* access.observe(subscription.id, failure)
      yield* TestClock.adjust("6 minutes")
      yield* intake.observationFailing(subscription.id, failure)
      expect((yield* wakesOf(subscription)).map((wake) => [wake.reason, wake.state])).toEqual([["failing", "waiting"]])

      expect(yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("ci") })).toBe("continue")
      yield* update({ _tag: "Session", session: own }, { id: subscription.id, outageWakes: false })
      yield* TestClock.adjust("5 seconds")
      yield* deliverDue
      yield* deliverDue
      expect(yield* target.delivered).toMatchObject([{ why: { _tag: "Events" }, pending: [{ number: 1 }] }])
    }).pipe(Effect.provide(layer)))

  it.effect("turning outage wakes off does not wake again for an event a failing wake carried", () =>
    Effect.gen(function*() {
      yield* (yield* ConnectorRepository).store(connector("github-pr"))
      const access = yield* ConnectorAccessFake
      yield* access.define(prs, {
        catalogue,
        describe: (parameters: Catalogue.Parameters) =>
          Effect.succeed({ catalogue, parameters, subject: "pr 7", label: "PR" })
      })
      const subscription = yield* subscribe({ _tag: "Session", session: own }, {
        outageWakes: true,
        connector: prs,
        parameters: { pr: 7 },
        intent: "Merge once CI is green",
        target: { _tag: "Caller" },
        similarOk: []
      }, [own])
      const intake = yield* SubscriptionIntake
      const target = yield* WakeTargetFake
      const wakes = Effect.map(wakesOf(subscription), (all) => all.map((wake) => [wake.reason, wake.state, wake.through]))
      const failure: Connector.ObservationFailure = { category: "unavailable", reason: "socket closed", since: yield* DateTime.now }
      yield* access.observe(subscription.id, failure)
      yield* TestClock.adjust("6 minutes")
      yield* intake.observationFailing(subscription.id, failure)
      expect(yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("ci") })).toBe("continue")
      yield* deliverDue
      expect(yield* target.delivered).toMatchObject([{ why: { _tag: "Failing" }, pending: [{ number: 1 }] }])

      yield* access.observe(subscription.id, undefined)
      yield* intake.observationRecovered(subscription.id)
      expect(yield* wakes).toEqual([["failing", "delivered", 1], ["recovered", "waiting", 1]])
      yield* update({ _tag: "Session", session: own }, { id: subscription.id, outageWakes: false })
      yield* TestClock.adjust("5 seconds")
      yield* deliverDue
      yield* deliverDue

      expect((yield* target.delivered).map((content) => content.why._tag)).toEqual(["Failing"])
      expect(yield* wakes).toEqual([["failing", "delivered", 1], ["recovered", "dropped", 1]])
    }).pipe(Effect.provide(layer)))

  it.effect("turning outage wakes off does not wake again for an event already sent", () =>
    Effect.gen(function*() {
      yield* (yield* ConnectorRepository).store(connector("github-pr"))
      const access = yield* ConnectorAccessFake
      yield* access.define(prs, {
        catalogue,
        describe: (parameters: Catalogue.Parameters) =>
          Effect.succeed({ catalogue, parameters, subject: "pr 7", label: "PR" })
      })
      const subscription = yield* subscribe({ _tag: "Session", session: own }, {
        outageWakes: true,
        connector: prs,
        parameters: { pr: 7 },
        intent: "Merge once CI is green",
        target: { _tag: "Caller" },
        similarOk: []
      }, [own])
      const intake = yield* SubscriptionIntake
      const target = yield* WakeTargetFake
      const failure: Connector.ObservationFailure = { category: "unavailable", reason: "socket closed", since: yield* DateTime.now }
      expect(yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("ci") })).toBe("continue")
      yield* TestClock.adjust("5 seconds")
      yield* deliverDue
      yield* access.observe(subscription.id, failure)
      yield* TestClock.adjust("6 minutes")
      yield* intake.observationFailing(subscription.id, failure)
      expect((yield* wakesOf(subscription)).map((wake) => [wake.reason, wake.state])).toEqual([["events", "delivered"], ["failing", "waiting"]])
      yield* update({ _tag: "Session", session: own }, { id: subscription.id, outageWakes: false })
      yield* TestClock.adjust("5 seconds")
      yield* deliverDue
      yield* deliverDue
      expect(yield* target.delivered).toMatchObject([{ why: { _tag: "Events" }, pending: [{ number: 1 }] }])
    }).pipe(Effect.provide(layer)))

  it.effect("a failing wake replaced by an event while it is sent still counts, and recovery wakes once", () =>
    Effect.gen(function*() {
      yield* (yield* ConnectorRepository).store(connector("github-pr"))
      const access = yield* ConnectorAccessFake
      yield* access.define(prs, {
        catalogue,
        describe: (parameters: Catalogue.Parameters) =>
          Effect.succeed({ catalogue, parameters, subject: "pr 7", label: "PR" })
      })
      const subscription = yield* subscribe({ _tag: "Session", session: own }, {
        outageWakes: true,
        connector: prs,
        parameters: { pr: 7 },
        intent: "Merge once CI is green",
        target: { _tag: "Caller" },
        similarOk: []
      }, [own])
      const intake = yield* SubscriptionIntake
      const target = yield* WakeTargetFake
      const whys = Effect.map(target.delivered, (all) => all.map((content) => content.why._tag))
      const failure: Connector.ObservationFailure = { category: "unavailable", reason: "socket closed", since: yield* DateTime.now }
      yield* access.observe(subscription.id, failure)
      yield* TestClock.adjust("6 minutes")
      yield* intake.observationFailing(subscription.id, failure)

      yield* target.hold
      const sending = yield* Effect.forkChild(deliverDue)
      yield* Effect.yieldNow
      expect(yield* intake.ingest(subscription.id, { _tag: "Event", event: reported("ci") })).toBe("continue")
      yield* access.observe(subscription.id, undefined)
      yield* intake.observationRecovered(subscription.id)
      yield* target.release
      yield* Fiber.join(sending)
      yield* TestClock.adjust("5 seconds")
      yield* deliverDue
      yield* deliverDue
      yield* intake.observationRecovered(subscription.id)
      yield* deliverDue
      expect(yield* whys).toEqual(["Failing", "Events", "Recovered"])
    }).pipe(Effect.provide(layer)))
})
