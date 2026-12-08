import { describe, expect, it } from "@effect/vitest"
import { DateTime, Effect, Exit, Layer } from "effect"
import { WakeTarget } from "@exangelos/application"
import { layerSettingsStore } from "@exangelos/application/testing"
import { Ids } from "@exangelos/domain"
import type { Event, Session } from "@exangelos/domain"
import { layer, T3Workflow } from "../src/index.ts"
import type { Answer, Spawned } from "./fixtures.ts"
import { content, exited, fakeBin, recordingSpawner } from "./fixtures.ts"

const target: Session.WorkflowRun = { harness: "t3-workflow", sessionId: "run_1/pr-drive/exangelos-run_1" }
const wake = Ids.WakeId.make("wake_a1")
const event: Event.Event = {
  id: Ids.EventId.make("evt_a1"),
  subscription: content.subscription,
  number: Ids.EventNumber.make(4),
  type: Ids.EventType.make("checks.failed"),
  occurredAt: DateTime.makeUnsafe("2026-12-08T10:00:00Z"),
  receivedAt: DateTime.makeUnsafe("2026-12-08T10:00:01Z"),
  summary: "build and e2e failed",
  payload: { failed: ["build", "e2e"] },
  link: "https://github.com/acme/app/pull/123/checks",
  dedupeKey: "checks:1"
}

const deliver = (answer: (command: Spawned) => Answer) =>
  Effect.gen(function*() {
    const runner = yield* recordingSpawner(answer)
    const exit = yield* Effect.exit(
      Effect.flatMap(WakeTarget.WakeTarget, (sender) => sender.deliver(target, content, { wake, events: [event] })).pipe(
        Effect.provide(layer({ lookup: () => fakeBin }).pipe(Layer.provide([runner.layer, layerSettingsStore()])))
      )
    )
    return { exit, spawned: yield* runner.spawned }
  })

const isShow = (command: Spawned) => command.args.includes("show")

describe("T3 Code workflow run", () => {
  it("reads the run's state from show", () => {
    expect(T3Workflow.runState("r", exited(0, JSON.stringify({ run: { status: "waiting" } })))._tag).toBe("Live")
    expect(T3Workflow.runState("r", exited(0, JSON.stringify({ status: "cancelled" })))).toEqual({
      _tag: "Gone",
      reason: "workflow run r is cancelled"
    })
    expect(T3Workflow.runState("r", exited(1, "Workflow run r was not found.\n"))).toEqual({
      _tag: "Gone",
      reason: "workflow run r was not found"
    })
    expect(T3Workflow.runState("r", exited(1, "", "connect ECONNREFUSED\n"))._tag).toBe("Unknown")
    expect(T3Workflow.runState("r", exited(0, "not json"))._tag).toBe("Live")
  })

  it("keeps the signal id across retries of one wake and changes it with the range", () => {
    const first = T3Workflow.signalId(content, wake)
    expect(first).toBe("exangelos:sub_7f3k:wake_a1:events:4-4")
    expect(T3Workflow.signalId(content, wake)).toBe(first)
    const more = { ...content, pending: [...content.pending, { number: 5, type: "comment.added", summary: "hi" }] }
    expect(T3Workflow.signalId(more, wake)).not.toBe(first)
  })

  it.effect("signals the channel with the full events after the run shows live", () =>
    Effect.gen(function*() {
      const { exit, spawned } = yield* deliver((command) =>
        isShow(command) ? { exitCode: 0, stdout: JSON.stringify({ status: "waiting" }) } : { exitCode: 0 })
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(spawned.map((command) => command.args.slice(2, 4))).toEqual([["workflow", "show"], ["workflow", "signal"]])
      const signal = spawned[1]!.args
      expect(signal.slice(4, -1)).toEqual([
        "--workflow",
        "pr-drive",
        "--channel",
        "exangelos-run_1",
        "--id",
        "exangelos:sub_7f3k:wake_a1:events:4-4",
        "--"
      ])
      expect(JSON.parse(signal.at(-1)!)).toEqual({
        source: "exangelos",
        subscription: "sub_7f3k",
        connector: "github-pr",
        subject: "acme/app#123",
        reason: "Events",
        why: { _tag: "Events" },
        events: [{
          number: 4,
          type: "checks.failed",
          occurredAt: "2026-12-08T10:00:00.000Z",
          summary: "build and e2e failed",
          payload: { failed: ["build", "e2e"] },
          link: "https://github.com/acme/app/pull/123/checks"
        }],
        through: 4,
        ack: "exangelos ack sub_7f3k --through 4"
      })
    }))

  it.effect("fails as gone without signalling an ended run", () =>
    Effect.gen(function*() {
      const { exit, spawned } = yield* deliver(() => ({ exitCode: 0, stdout: JSON.stringify({ status: "completed" }) }))
      expect(exit).toEqual(Exit.fail(new WakeTarget.TargetGone({ reason: "workflow run run_1 is completed" })))
      expect(spawned.length).toBe(1)
    }))

  it.effect("retries when show or signal fails", () =>
    Effect.gen(function*() {
      const { exit } = yield* deliver((command) =>
        isShow(command) ? { exitCode: 0, stdout: "{}" } : { exitCode: 1, stderr: "server unavailable\n" })
      expect(exit).toEqual(Exit.fail(new WakeTarget.DeliveryFailed({ reason: "t3 exited with 1: server unavailable" })))
    }))
})
