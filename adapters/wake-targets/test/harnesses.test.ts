import { describe, expect, it } from "@effect/vitest"
import { Duration, Effect, Exit, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { WakeTarget } from "@exangelos/application"
import { layerSettingsStore } from "@exangelos/application/testing"
import { WakeText } from "@exangelos/contracts"
import type { Session } from "@exangelos/domain"
import { Codex, layer, T3 } from "../src/index.ts"
import type { Answer, Spawned } from "./fixtures.ts"
import { content, exited, fakeBin, recordingSpawner } from "./fixtures.ts"

const timedOut = { _tag: "TimedOut", limit: Duration.seconds(30) } as const
const text = WakeText.render(content)

const deliverTo = (session: Session.Session, exitCode = 0) =>
  Effect.gen(function*() {
    const runner = yield* recordingSpawner({ exitCode })
    const exit = yield* Effect.exit(
      Effect.gen(function*() {
        const target = yield* WakeTarget.WakeTarget
        yield* target.deliver(session, content)
      }).pipe(
        Effect.provide(layer({ lookup: () => fakeBin }).pipe(Layer.provide([runner.layer, layerSettingsStore()])))
      )
    )
    return { exit, spawned: yield* runner.spawned }
  })

describe("T3 Code", () => {
  it("maps what t3 returns", () => {
    expect(T3.interpret(exited(0))).toEqual({ _tag: "Delivered" })
    expect(T3.interpret(exited(0, "WARN Database migration history diverges\nQueued.\n"))).toEqual({ _tag: "Delivered" })
    expect(T3.interpret(exited(1, "WARN Database migration history diverges\n", "Thread t1 is archived and cannot receive messages.\n"))).toEqual({
      _tag: "Failed",
      reason: "t3 exited with 1: Thread t1 is archived and cannot receive messages."
    })
    const linked = "Thread t1 was not found. Thread ids belong to one environment: for a thread on a linked one, find it with `t3_environment_links` and pass its `environmentId` to a tool that takes one.\n"
    expect(T3.isMissing(exited(1, "CLI warning", linked), "t1")).toBe(true)
    expect(T3.isMissing(exited(1, "", "Thread x is no longer available. Did you mean `mcp:x`?\n"), "x")).toBe(true)
    expect(T3.isMissing(exited(1, "", "Thread t1 is archived and cannot receive messages.\n"), "t1")).toBe(false)
    expect(T3.isMissing(exited(1, "", "Thread other was not found.\n"), "t1")).toBe(false)
    expect(T3.isMissing(exited(1, "", "Thread t1 was not found. T3 is starting.\n"), "t1")).toBe(false)
    expect(T3.isMissing(exited(1, "Thread t1 was not found.\n", "Could not connect to T3.\n"), "t1")).toBe(false)
    expect(T3.interpret(timedOut)).toEqual({
      _tag: "Failed",
      reason: "t3 did not finish within 30s; the wake may not have arrived and is sent again"
    })
  })

  it.effect("passes an id that starts with a dash after --, with the text on stdin", () =>
    Effect.gen(function*() {
      const { exit, spawned } = yield* deliverTo({ harness: "t3", sessionId: "-x:1" })
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(spawned).toEqual([{ program: "/fake/bin/t3", args: ["thread", "send", "--", "-x:1", "-"], stdin: text }])
    }))

  const deliverWith = (sessionId: string, answer: (run: Spawned) => Answer) =>
    Effect.gen(function*() {
      const runner = yield* recordingSpawner(answer)
      const exit = yield* Effect.exit(
        Effect.gen(function*() {
          yield* (yield* WakeTarget.WakeTarget).deliver({ harness: "t3", sessionId }, content)
        }).pipe(
          Effect.provide(layer({ lookup: () => fakeBin }).pipe(Layer.provide([runner.layer, layerSettingsStore()])))
        )
      )
      return { exit, threads: (yield* runner.spawned).map((run) => run.args[3]) }
    })

  const onlyAgentThreads = (run: Spawned): Answer =>
    run.args[3]?.startsWith("mcp:") === true
      ? { exitCode: 0, stdout: "Sent.\n" }
      : { exitCode: 1, stderr: `Thread ${run.args[3]} was not found.\n` }

  it.effect("sends to the agent thread mcp:<id> when t3 has no thread under the bare id", () =>
    Effect.gen(function*() {
      const { exit, threads } = yield* deliverWith("a3614b53-c233-4690-859a-6d17da2167c0", onlyAgentThreads)
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(threads).toEqual(["a3614b53-c233-4690-859a-6d17da2167c0", "mcp:a3614b53-c233-4690-859a-6d17da2167c0"])
    }))

  it.effect("sends once to a bare id t3 knows", () =>
    Effect.gen(function*() {
      const { exit, threads } = yield* deliverWith("0c557c0a", () => ({ exitCode: 0, stdout: "Sent.\n" }))
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(threads).toEqual(["0c557c0a"])
    }))

  it.effect("does not try the agent thread after another failure", () =>
    Effect.gen(function*() {
      const { exit, threads } = yield* deliverWith("t1", () => ({ exitCode: 1, stderr: "Thread t1 is archived and cannot receive messages.\n" }))
      expect(exit).toEqual(Exit.fail(new WakeTarget.DeliveryFailed({ reason: "t3 exited with 1: Thread t1 is archived and cannot receive messages." })))
      expect(threads).toEqual(["t1"])
    }))

  it.effect("names the thread t3 has under neither id, in the failure and its message", () =>
    Effect.gen(function*() {
      const missing = (run: Spawned): Answer => ({ exitCode: 1, stderr: `Thread ${run.args[3]} was not found.\n` })
      const bare = yield* deliverWith("7ec7c0e4", missing)
      const reason = "t3 reported no thread 7ec7c0e4 or mcp:7ec7c0e4"
      expect(bare.exit).toEqual(Exit.fail(new WakeTarget.ThreadMissing({ reason })))
      expect(new WakeTarget.ThreadMissing({ reason }).message).toBe(reason)
      expect(bare.threads).toEqual(["7ec7c0e4", "mcp:7ec7c0e4"])
      const prefixed = yield* deliverWith("t3-f40a4b45:x", missing)
      expect(prefixed.exit).toEqual(Exit.fail(new WakeTarget.ThreadMissing({ reason: "t3 reported no thread t3-f40a4b45:x" })))
      expect(prefixed.threads).toEqual(["t3-f40a4b45:x"])
    }))

  it.effect("reports an unavailable fallback as a retryable failure without missing-thread evidence", () =>
    Effect.gen(function*() {
      const { exit, threads } = yield* deliverWith("t1", (run) =>
        run.args[3] === "t1"
          ? { exitCode: 1, stderr: "Thread t1 was not found.\n" }
          : { exitCode: 1, stderr: "Could not connect to T3.\n" })
      expect(exit).toEqual(Exit.fail(new WakeTarget.DeliveryFailed({ reason: "t3 exited with 1: Could not connect to T3." })))
      expect(threads).toEqual(["t1", "mcp:t1"])
    }))

  it.effect("gives a slow t3 two minutes, then fails the attempt so the wake is sent again", () =>
    Effect.gen(function*() {
      const runner = yield* recordingSpawner({ exitCode: 0, hangs: true })
      const fiber = yield* Effect.gen(function*() {
        yield* (yield* WakeTarget.WakeTarget).deliver({ harness: "t3", sessionId: "t1" }, content)
      }).pipe(
        Effect.provide(layer({ lookup: () => fakeBin }).pipe(Layer.provide([runner.layer, layerSettingsStore()]))),
        Effect.exit,
        Effect.forkChild
      )
      yield* TestClock.adjust("1 minute")
      expect(fiber.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 minute")
      const exit = yield* Fiber.join(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
      expect(yield* runner.spawned).toHaveLength(1)
    }))
})

describe("Codex", () => {
  it("maps what codex queue returns", () => {
    expect(Codex.interpret(exited(0))).toEqual({ _tag: "Delivered" })
    const warning = "Warning: message was queued, but could not resume thread t1: start a local daemon or specify a server with --remote"
    expect(Codex.interpret(exited(0, "Queued message m1 for thread t1.\n", `${warning}\n`))).toEqual({
      _tag: "Delivered",
      note: `queued; codex runs it when the thread next resumes: ${warning}`
    })
    expect(Codex.interpret(exited(1, "", "Error: No active session found matching '-nope'.\n"))).toEqual({
      _tag: "Failed",
      reason: "codex exited with 1: Error: No active session found matching '-nope'."
    })
    expect(Codex.interpret(timedOut)._tag).toBe("Failed")
  })

  it.effect("passes an id that starts with a dash as the value of --thread", () =>
    Effect.gen(function*() {
      const { exit, spawned } = yield* deliverTo({ harness: "codex", sessionId: "-x:1" })
      expect(Exit.isSuccess(exit)).toBe(true)
      expect(spawned).toEqual([{
        program: "/fake/bin/codex",
        args: ["queue", "--thread=-x:1", `--message=${text}`, "--resume"],
        stdin: ""
      }])
    }))
})

describe("Claude Code", () => {
  it.effect("fails every wake with a fixed reason and starts no process", () =>
    Effect.gen(function*() {
      const { exit, spawned } = yield* deliverTo({ harness: "claude-code", sessionId: "-x:1" })
      expect(exit).toEqual(Exit.fail(new WakeTarget.DeliveryFailed({
        reason: "Claude Code has no route into a running session; run `exangelos wait sub_7f3k` in the session"
      })))
      expect(spawned).toEqual([])
    }))
})
