import { describe, expect, it } from "@effect/vitest"
import { Option, Result } from "effect"
import type { Subscription } from "../src/index.ts"
import { Ids, Subscribe } from "../src/index.ts"
import { alice, bob, later, limits, connector, start, subscription } from "./fixtures.ts"

const failure = <A, E>(result: Result.Result<A, E>): E | undefined =>
  Result.isFailure(result) ? result.failure : undefined

describe("Subscribe", () => {
  it("rule 1: needs an available connector and an intent of one non-empty line", () => {
    expect(Subscribe.check(connector(), "  Fix the build when CI fails ")).toEqual(Result.succeed("Fix the build when CI fails"))
    expect(failure(Subscribe.check(connector(), " "))).toMatchObject({ _tag: "IntentRequired" })
    expect(failure(Subscribe.check(connector(), "one\ntwo"))).toMatchObject({ _tag: "IntentRequired" })
    expect(failure(Subscribe.check(connector({ trust: "inert" }), "Watch"))).toMatchObject({
      _tag: "ConnectorUnavailable",
      problem: "it waits to be enabled"
    })
  })

  it("rule 2: the wake target is the calling session, a T3 thread when nested, a named one, or none for pull-only", () => {
    expect(Subscribe.wakeTarget([bob, alice], Option.none())).toEqual(Result.succeed(Option.some(alice)))
    expect(Subscribe.wakeTarget([bob], Option.none())).toEqual(Result.succeed(Option.some(bob)))
    expect(Subscribe.wakeTarget([], Option.some({ _tag: "Session", session: bob }))).toEqual(
      Result.succeed(Option.some(bob))
    )
    expect(Subscribe.wakeTarget([alice], Option.some({ _tag: "PullOnly" }))).toEqual(Result.succeed(Option.none()))
    expect(failure(Subscribe.wakeTarget([], Option.none()))).toMatchObject({ _tag: "NoWakeTarget" })
  })

  it("rule 3: refuses a similar open subscription of the same session unless every match is acknowledged", () => {
    const first = subscription({ id: Ids.SubscriptionId.make("sub_a") })
    const others: ReadonlyArray<Subscription.Subscription> = [
      first,
      subscription({ id: Ids.SubscriptionId.make("sub_b"), wakeTarget: bob }),
      subscription({ id: Ids.SubscriptionId.make("sub_c"), state: { _tag: "Ended", reason: { _tag: "MaxEvents" } } }),
      subscription({ id: Ids.SubscriptionId.make("sub_d"), subject: "acme/app#124" })
    ]
    const candidate = { connector: first.connector, subject: first.subject, wakeTarget: Option.some(alice) }
    expect(failure(Subscribe.similar(others, candidate, []))).toMatchObject({
      _tag: "SimilarSubscriptions",
      matches: [{ id: "sub_a", parameters: first.parameters }]
    })
    expect(Result.isSuccess(Subscribe.similar(others, candidate, [Ids.SubscriptionId.make("sub_a")]))).toBe(true)
  })

  it("rule 3: a renamed subject is similar under its current name as under the one it was subscribed with", () => {
    const moved = subscription({ id: Ids.SubscriptionId.make("sub_m"), subject: "issue:GDAI-2977", renamed: "issue:CCF-144" })
    for (const subject of ["issue:GDAI-2977", "issue:CCF-144"]) {
      expect(failure(Subscribe.similar([moved], { connector: moved.connector, subject, wakeTarget: Option.some(alice) }, []))).toMatchObject({
        matches: [{ id: "sub_m" }]
      })
    }
  })

  it("rule 5: an update applies while the connector reports the same subject, within the lifetime", () => {
    const context = { reportedSubject: "acme/app#123", lastStart: start, now: later(start, "1 day"), limits }
    const updated = Subscribe.update(
      subscription(),
      { intent: "Only care about reviews", until: later(start, "30 days") },
      context
    )
    expect(Result.getOrThrow(updated).subscription).toMatchObject({
      intent: "Only care about reviews",
      expiresAt: later(start, "7 days")
    })
    const lowered = Result.getOrThrow(Subscribe.update(subscription({ lastNumber: 2 }), { maxEvents: 2 }, context))
    expect(lowered.wake).toEqual(Option.some({ _tag: "Ended", reason: { _tag: "MaxEvents" } }))
    expect(
      failure(Subscribe.update(subscription(), { parameters: { pr: "acme/app#9" } }, { ...context, reportedSubject: "acme/app#9" }))
    ).toMatchObject({ _tag: "SubjectChanged", subject: "acme/app#123", reported: "acme/app#9" })
  })

  it("rule 18: the default list shows the caller's own subscriptions", () => {
    expect(Subscribe.isOwn(subscription(), alice)).toBe(true)
    expect(Subscribe.isOwn(subscription(), bob)).toBe(false)
  })

  it("puts the main parameter under the catalogue's main key and refuses a different value under that key", () => {
    expect(Subscribe.withMain({ state: "open" }, "pr", Option.some("acme/app#1"))).toEqual(
      Result.succeed({ state: "open", pr: "acme/app#1" })
    )
    expect(Subscribe.withMain({ pr: "acme/app#1" }, "pr", Option.some("acme/app#1"))).toEqual(
      Result.succeed({ pr: "acme/app#1" })
    )
    expect(Subscribe.withMain({ pr: "acme/app#2" }, "pr", Option.none())).toEqual(Result.succeed({ pr: "acme/app#2" }))
    expect(failure(Subscribe.withMain({ pr: "acme/app#2" }, "pr", Option.some("acme/app#1")))?._tag).toBe(
      "ParametersInvalid"
    )
  })
})
