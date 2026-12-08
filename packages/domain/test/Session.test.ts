import { describe, expect, it } from "@effect/vitest"
import { Schema } from "effect"
import { Session } from "../src/index.ts"

const isTarget = Schema.is(Session.Target)

describe("workflow run targets", () => {
  it("accepts a run, a workflow and a channel, and splits them", () => {
    const target = { harness: "t3-workflow", sessionId: "run_1/pr-drive/exangelos-run_1" } as const
    expect(isTarget(target)).toBe(true)
    expect(Session.isWorkflowRun(target)).toBe(true)
    expect(Session.workflowAddress(target)).toEqual({ run: "run_1", workflow: "pr-drive", channel: "exangelos-run_1" })
  })

  it("refuses a missing part, an extra one or a leading dash, and t3-workflow as a harness name", () => {
    expect(isTarget({ harness: "t3-workflow", sessionId: "run_1/pr-drive" })).toBe(false)
    expect(isTarget({ harness: "t3-workflow", sessionId: "run_1/pr-drive/a/b" })).toBe(false)
    expect(isTarget({ harness: "t3-workflow", sessionId: "-run/pr-drive/c" })).toBe(false)
    expect(Schema.is(Session.HarnessName)("t3-workflow")).toBe(false)
  })
})
