import { describe, expect, it } from "@effect/vitest"
import { Subscription } from "../src/index.ts"
import { alice, bob, later, start, subscription } from "./fixtures.ts"

describe("subscription revision", () => {
  it("is stable for the same lifecycle and ignores events and acks", () => {
    const base = subscription()
    expect(Subscription.revision(base)).toMatch(/^r1-[0-9a-f]{16}$/)
    expect(Subscription.revision({ ...base })).toBe(Subscription.revision(base))
    expect(Subscription.revision({ ...base, lastNumber: 9, ackedThrough: 4, cursor: "c" })).toBe(Subscription.revision(base))
  })

  it("changes with the state, its time, the expiry and the wake target", () => {
    const base = subscription()
    const changed = [
      { ...base, state: { _tag: "Paused", reason: { _tag: "Actor", actor: { _tag: "You" } } } },
      { ...base, stateSince: later(start, "1 minute") },
      { ...base, expiresAt: later(start, "8 days") },
      { ...base, wakeTarget: bob },
      { ...base, wakeTarget: { harness: "t3-workflow", sessionId: "run_1/pr-drive/wake-run_1" } },
      (({ wakeTarget: _, ...rest }) => rest)(base)
    ] satisfies ReadonlyArray<Subscription.Subscription>
    const revisions = new Set([Subscription.revision(base), ...changed.map(Subscription.revision)])
    expect(revisions.size).toBe(changed.length + 1)
    expect(Subscription.revision({ ...base, wakeTarget: alice })).toBe(Subscription.revision(base))
  })
})

describe("control actions", () => {
  it("offers pause or resume with cancel while open and nothing once closed", () => {
    const you = { _tag: "You" } as const
    expect(Subscription.controlActions(subscription())).toEqual(["pause", "cancel"])
    expect(Subscription.controlActions(subscription({ state: { _tag: "Paused", reason: { _tag: "Actor", actor: you } } })))
      .toEqual(["resume", "cancel"])
    expect(Subscription.controlActions(subscription({ state: { _tag: "Paused", reason: { _tag: "BacklogCount", limit: 3 } } })))
      .toEqual(["resume", "cancel"])
    expect(Subscription.controlActions(subscription({ state: { _tag: "Expired" } }))).toEqual(["resume", "cancel"])
    expect(Subscription.controlActions(subscription({ state: { _tag: "Ended", reason: { _tag: "MaxEvents" } } }))).toEqual([])
    expect(Subscription.controlActions(subscription({ state: { _tag: "Cancelled", actor: you } }))).toEqual([])
  })

  it("knows when a control is already in effect", () => {
    const you = { _tag: "You" } as const
    expect(Subscription.controlReached(subscription(), "resume")).toBe(true)
    expect(Subscription.controlReached(subscription(), "pause")).toBe(false)
    expect(Subscription.controlReached(subscription({ state: { _tag: "Cancelled", actor: you } }), "cancel")).toBe(true)
    expect(Subscription.controlReached(subscription({ state: { _tag: "Expired" } }), "resume")).toBe(false)
  })
})
