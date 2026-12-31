import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Sink, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { TestClock } from "effect/testing"
import { vi } from "vitest"
import { childDetail, recordFailure } from "../src/LastError.ts"
import { ConnectorTest } from "@exangelos/connector-sdk"
import { make } from "../src/Teams.ts"
import { localSource, makeReader } from "../src/Source.ts"

it("accepts only bounded structural coordinates from failed child output", () => {
  const detail = { exception: "OSError", frames: [["bridge", 123]], errno: 2 }
  expect(childDetail(JSON.stringify({ ...detail, message: "sensitive" }))).toEqual(detail)
  for (const input of [{ ...detail, frames: [["sensitive", 123]] }, { ...detail, exception: "sensitive" },
    { ...detail, errno: "sensitive" }, { ...detail, frames: [["bridge", 123, "sensitive"]] }]) {
    expect(childDetail(JSON.stringify(input))).toBeUndefined()
  }
})

it("refuses a symlinked private state directory", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "teams-linked-state-")))
  vi.stubEnv("EXANGELOS_HOME", home)
  try {
    const target = join(home, "other")
    mkdirSync(target, { mode: 0o700 })
    symlinkSync(target, join(home, "diagnostics"))
    recordFailure("resolve", { wall: Date.now(), monotonic: performance.now() }, { stage: "spawn" })
    expect(existsSync(join(target, "teams"))).toBe(false)
  } finally {
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  }
})

for (const [delayed, pythonDeadline, persistent] of [
  [false, false, false], [true, false, false], [false, true, false], [true, true, false], [false, true, true]
] as const) {
  it.effect(`${pythonDeadline ? "bridge" : "outer"} deadline with ${delayed ? "late" : "on-time"} timer handling${persistent ? " and repeated expiry" : ""}`, () => Effect.gen(function*() {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "teams-deadline-")))
    vi.stubEnv("EXANGELOS_HOME", home)
    const now = vi.spyOn(Date, "now")
    const monotonic = vi.spyOn(performance, "now").mockReturnValue(0)
    try {
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let attempts = 0
      const scope = "a".repeat(64)
      const request = { scope, includeMessagePreview: false }
      const spawner = ChildProcessSpawner.make(() => Effect.gen(function*() {
        if (++attempts === 1) {
          yield* Deferred.succeed(started, undefined)
          if (!pythonDeadline) return yield* Effect.never
          yield* Deferred.await(release)
        }
        const output = Stream.make(new TextEncoder().encode(JSON.stringify({ ...request, messages: [] })))
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1), exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(pythonDeadline && (attempts === 1 || persistent) ? 34 : 0)),
          isRunning: Effect.succeed(false), kill: () => Effect.void, stdin: Sink.drain,
          stdout: output, stderr: Stream.empty, all: output, getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty, unref: Effect.succeed(Effect.void)
        })
      }))
      const fiber = yield* localSource.read(request, Effect.succeed(true)).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.result, Effect.forkScoped
      )
      yield* Deferred.await(started)
      now.mockReturnValue(Date.now() + (delayed ? 95_000 : 45_000))
      monotonic.mockReturnValue(45_000)
      if (pythonDeadline) yield* Deferred.succeed(release, undefined)
      else yield* TestClock.adjust("45 seconds")
      expect((yield* Fiber.join(fiber))._tag).toBe((delayed || pythonDeadline) && !persistent ? "Success" : "Failure")
      expect(attempts).toBe(delayed || pythonDeadline ? 2 : 1)
      const record = JSON.parse(readFileSync(join(home, "diagnostics/teams/last-error.json"), "utf8"))
      expect(record).toMatchObject({ operation: "configured-snapshot", stage: pythonDeadline ? "exit" : "deadline" })
      if (!persistent) expect(record.wallMs).toBeGreaterThanOrEqual(delayed ? 95_000 : 45_000)
    } finally {
      monotonic.mockRestore()
      now.mockRestore()
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    }
  }).pipe(Effect.scoped))
}

for (const opened of [false, true]) it.effect(`reports a deadline ${opened ? "opening" : "after opening"} the profile`, () => Effect.gen(function*() {
  const marked = yield* Deferred.make<void>()
  const time = vi.spyOn(performance, "now").mockReturnValue(0)
  const wall = vi.spyOn(Date, "now")
  const home = realpathSync(mkdtempSync(join(tmpdir(), "teams-profile-open-")))
  vi.stubEnv("EXANGELOS_HOME", home)
  let attempts = 0
  try {
    const spawner = ChildProcessSpawner.make(() => Effect.sync(() => {
      attempts++
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1), exitCode: Effect.never, isRunning: Effect.succeed(true),
        kill: () => Effect.void, stdin: Sink.drain, stdout: Stream.empty, all: Stream.empty,
        stderr: Stream.concat(Stream.make(opened ? Uint8Array.of(1) : Uint8Array.of(1, 2)), Stream.fromEffect(
          Deferred.succeed(marked, undefined).pipe(Effect.andThen(Effect.never)))),
        getInputFd: () => Sink.drain, getOutputFd: () => Stream.empty, unref: Effect.succeed(Effect.void)
      })
    }))
    const fiber = yield* localSource.read({ scope: "a".repeat(64), includeMessagePreview: false }, Effect.succeed(true)).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.result, Effect.forkScoped
    )
    yield* Deferred.await(marked)
    time.mockReturnValue(45_000)
    wall.mockReturnValue(Date.now() + (opened ? 95_000 : 45_000))
    yield* TestClock.adjust("45 seconds")
    expect((yield* Fiber.join(fiber))._tag).toBe("Failure")
    expect(attempts).toBe(1)
    expect(JSON.parse(readFileSync(join(home, "diagnostics/teams/last-error.json"), "utf8")).stage).toBe(opened ? "profile-open" : "deadline")
  } finally {
    time.mockRestore()
    wall.mockRestore()
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  }
}).pipe(Effect.scoped))

it.effect("continues the shared read through repeated wakes within its awake budget", () => Effect.gen(function*() {
  const started = yield* Deferred.make<void>()
  const done = yield* Deferred.make<void>()
  const monotonic = vi.spyOn(performance, "now").mockReturnValue(0)
  let attempts = 0
  try {
    const scope = "a".repeat(64)
    const request = { scope, includeMessagePreview: false }
    const spawner = ChildProcessSpawner.make(() => Effect.gen(function*() {
      attempts++
      yield* Deferred.succeed(started, undefined)
      yield* Deferred.await(done)
      const output = Stream.make(new TextEncoder().encode(JSON.stringify([0, { ...request, messages: [] }]) + "\n"))
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1), exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false), kill: () => Effect.void, stdin: Sink.drain,
        stdout: output, stderr: Stream.empty, all: output, getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty, unref: Effect.succeed(Effect.void)
      })
    }))
    const reader = makeReader()
    yield* reader.attach
    const fiber = yield* localSource.read(request, Effect.succeed(true), { reader }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.forkScoped
    )
    yield* Deferred.await(started)
    for (const awake of [7_181, 14_362]) {
      monotonic.mockReturnValue(awake)
      yield* TestClock.adjust("313 seconds")
    }
    yield* Deferred.succeed(done, undefined)
    expect((yield* Fiber.join(fiber)).scope).toBe(scope)
    expect(attempts).toBe(1)
  } finally { monotonic.mockRestore() }
}).pipe(Effect.scoped))

it.effect("does not spawn a retry after cache authorization is revoked", () => Effect.gen(function*() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "teams-revoked-")))
  vi.stubEnv("EXANGELOS_HOME", home)
  const now = vi.spyOn(Date, "now")
  const monotonic = vi.spyOn(performance, "now").mockReturnValue(0)
  try {
    const started = yield* Deferred.make<void>()
    let attempts = 0
    const spawner = ChildProcessSpawner.make(() => Effect.gen(function*() {
      attempts++
      if (attempts > 1) return yield* Effect.die("unexpected child after revocation")
      yield* Deferred.succeed(started, undefined)
      return yield* Effect.never
    }))
    const client = yield* ConnectorTest.makeClient(make(localSource)).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
    yield* client.Configure({ values: { subscriptionAccess: "persisted-cache" } })
    const fiber = yield* client.Watch({ parameters: { selection: "scope-" + "a".repeat(64) }, eventTypes: [] })
      .pipe(Stream.runDrain, Effect.result, Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.forkScoped)
    yield* Deferred.await(started)
    yield* client.Configure({ values: { subscriptionAccess: "disabled" } })
    now.mockReturnValue(Date.now() + 95_000)
    monotonic.mockReturnValue(45_000)
    yield* TestClock.adjust("45 seconds")
    expect((yield* Fiber.join(fiber))._tag).toBe("Failure")
    expect(attempts).toBe(1)
  } finally {
    monotonic.mockRestore()
    now.mockRestore()
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  }
}).pipe(Effect.scoped))

it.effect("uses a one-off Teams read while a different watch stalls", () => Effect.gen(function*() {
  const started = yield* Deferred.make<void>()
  const reader = makeReader()
  const healthy = { scope: "b".repeat(64), includeMessagePreview: true, cachePath: "/fixture", account: "fixture" }
  const spawner = ChildProcessSpawner.make(command => Effect.gen(function*() {
    const standard = command as ChildProcess.StandardCommand
    if (standard.args.includes("--watch")) {
      yield* Deferred.succeed(started, undefined)
      return yield* Effect.never
    }
    expect(standard.args.slice(1)).toEqual(["configured-snapshot", "--diagnostic", "--progress"])
    const input = standard.options.stdin
    if (!input || typeof input !== "object" || !("stream" in input) || !Stream.isStream(input.stream)) {
      throw new Error("Missing Teams request")
    }
    const chunks = yield* Stream.runCollect(input.stream)
    expect(JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)))).toEqual({ ...healthy, previous: null })
    const stdout = Stream.make(new TextEncoder().encode(JSON.stringify({ ...healthy, messages: [] })))
    return ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(2), exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
      isRunning: Effect.succeed(false), kill: () => Effect.void, stdin: Sink.drain, stdout, stderr: Stream.empty,
      all: stdout, getInputFd: () => Sink.drain, getOutputFd: () => Stream.empty, unref: Effect.succeed(Effect.void)
    })
  }))
  yield* reader.attach
  yield* reader.attach
  const read = (scope: string) => localSource.read({ ...healthy, scope }, Effect.succeed(true), { reader }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.forkScoped)
  const stalled = yield* read("a".repeat(64))
  yield* Deferred.await(started)
  const other = yield* read(healthy.scope)
  yield* TestClock.adjust("200 millis")
  expect(other.pollUnsafe()).toBeUndefined()
  yield* TestClock.adjust("100 millis")
  expect(stalled.pollUnsafe()).toBeUndefined()
  expect(other.pollUnsafe()?._tag).toBe("Success")
  expect((yield* Fiber.join(other)).scope).toBe(healthy.scope)
}).pipe(Effect.scoped))

it.effect("survives the death of the shared Teams reader on the next poll", () => Effect.gen(function*() {
  const reader = makeReader()
  const request = { scope: "b".repeat(64), includeMessagePreview: true, cachePath: "/fixture", account: "fixture" }
  let died = 0
  const read = (output: string, code = 0) => localSource.read(request, Effect.succeed(true), { reader }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(command => {
      const shared = (command as ChildProcess.StandardCommand).args.includes("--watch")
      if (shared) died++
      const stdout = shared ? Stream.empty : Stream.make(new TextEncoder().encode(output))
      return Effect.succeed(ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1), exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
        isRunning: Effect.succeed(false), kill: () => Effect.void, stdin: Sink.drain, stdout, stderr: Stream.empty,
        all: stdout, getInputFd: () => Sink.drain, getOutputFd: () => Stream.empty, unref: Effect.succeed(Effect.void)
      }))
    })))
  yield* reader.attach
  expect((yield* read(JSON.stringify({ ...request, messages: [] }))).scope).toBe(request.scope)
  expect(yield* Effect.flip(read("", 24))).toMatchObject({ reason: expect.stringContaining("account or profile changed") })
  expect(died).toBe(2)
}).pipe(Effect.scoped))
