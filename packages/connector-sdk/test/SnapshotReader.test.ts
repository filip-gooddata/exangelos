import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Queue, Sink, Stream } from "effect"
import { systemError } from "effect/PlatformError"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { TestClock } from "effect/testing"
import { SnapshotReader } from "../src/index.ts"

it.effect("shares one child, isolates a refusal and replaces a hung reader after a fallback", () => Effect.gen(function*() {
  const hung = yield* Deferred.make<void>()
  let started = 0
  let stopped = 0
  const spawner = ChildProcessSpawner.make(command => Effect.gen(function*() {
    const input = (command as ChildProcess.StandardCommand).options.stdin
    if (!input || typeof input !== "object" || !("stream" in input) || !Stream.isStream(input.stream)) {
      throw new Error("Missing reader input")
    }
    started++
    yield* Effect.addFinalizer(() => Effect.sync(() => { stopped++ }))
    const output = yield* Queue.make<Uint8Array>()
    yield* input.stream.pipe(Stream.runForEach(chunk => Effect.gen(function*() {
      const request = JSON.parse(new TextDecoder().decode(chunk))
      if (request === "hang") return yield* Deferred.succeed(hung, undefined)
      const frame = JSON.stringify(request === "bad" ? [24, null] : [0, request]) + "\n"
      for (const part of [frame.slice(0, 3), frame.slice(3)]) {
        yield* Queue.offer(output, new TextEncoder().encode(part))
      }
    })), Effect.forkScoped)
    const stdout = Stream.fromQueue(output)
    return ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(started), exitCode: Effect.never, isRunning: Effect.succeed(true),
      kill: () => Effect.void, stdin: Sink.drain, stdout, stderr: Stream.empty, all: stdout,
      getInputFd: () => Sink.drain, getOutputFd: () => Stream.empty, unref: Effect.succeed(Effect.void)
    })
  }))
  const reader = SnapshotReader.make(["fixture.py"])
  const read = (scope: string) => reader.withFallback(
    reader.read(scope, Effect.succeed("ordinary")).pipe(Effect.timeout("45 seconds")), Effect.succeed("one-off")
  )
  yield* Effect.gen(function*() {
    yield* reader.attach
    yield* reader.attach
    expect(yield* Effect.all([read("one"), read("two")], { concurrency: "unbounded" })).toEqual(["one", "two"])
    expect(yield* Effect.flip(read("bad"))).toMatchObject({ exitCode: 24 })
    expect(yield* read("three")).toBe("three")
    expect(started).toBe(1)
    const stalled = yield* read("hang").pipe(Effect.result, Effect.forkScoped)
    yield* Deferred.await(hung)
    const waiting = yield* read("four").pipe(Effect.forkScoped)
    yield* TestClock.adjust("249 millis")
    expect(waiting.pollUnsafe()).toBeUndefined()
    yield* TestClock.adjust("1 millis")
    expect(yield* Fiber.join(waiting)).toBe("one-off")
    expect([started, stopped]).toEqual([1, 0])
    yield* TestClock.adjust("45 seconds")
    expect((yield* Fiber.join(stalled))._tag).toBe("Failure")
    expect(yield* read("five")).toBe("five")
    expect([started, stopped]).toEqual([2, 1])
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.scoped)
  expect(stopped).toBe(2)
}))

it.effect("resets the holder age on handoff and bounds the total wait", () => Effect.gen(function*() {
  const reader = SnapshotReader.make([])
  yield* reader.attach
  const start = () => reader.withFallback(
    Effect.sleep(200).pipe(Effect.as("shared")), Effect.succeed("one-off")
  ).pipe(Effect.forkScoped)
  const first = yield* start()
  const second = yield* start()
  const third = yield* start()
  const last = yield* start()
  yield* TestClock.adjust(499)
  expect(yield* Fiber.join(first)).toBe("shared")
  expect(yield* Fiber.join(second)).toBe("shared")
  expect(last.pollUnsafe()).toBeUndefined()
  yield* TestClock.adjust(1)
  expect(yield* Fiber.join(last)).toBe("one-off")
  yield* TestClock.adjust(100)
  expect(yield* Fiber.join(third)).toBe("shared")
}).pipe(Effect.scoped))

for (const reply of [undefined, "", "[0,", "{}\n", "[0]\n"]) it.effect(`lets the ordinary read decide after ${JSON.stringify(reply)}`, () => Effect.gen(function*() {
  let started = 0
  const spawner = ChildProcessSpawner.make(() => Effect.suspend(() => {
    if (++started === 1 && reply === undefined) {
      return Effect.fail(systemError({ _tag: "NotFound", module: "ChildProcess", method: "spawn" }))
    }
    const stdout = Stream.make(new TextEncoder().encode(started === 1 ? reply : '[0,"shared"]\n'))
    return Effect.succeed(ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(started), exitCode: Effect.never, isRunning: Effect.succeed(true),
      kill: () => Effect.void, stdin: Sink.drain, stdout, stderr: Stream.empty, all: stdout,
      getInputFd: () => Sink.drain, getOutputFd: () => Stream.empty, unref: Effect.succeed(Effect.void)
    }))
  }))
  const reader = SnapshotReader.make([])
  yield* reader.attach
  let ordinary = 0
  const read = reader.read("request", Effect.sync(() => ++ordinary)).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
  expect(yield* read).toBe(1)
  expect(yield* read).toBe("shared")
  expect([started, ordinary]).toEqual([2, 1])
}).pipe(Effect.scoped))

it.effect("does not start the ordinary read once access is revoked", () => Effect.gen(function*() {
  const waiting = yield* Deferred.make<void>()
  const output = yield* Queue.make<Uint8Array>()
  const stdout = Stream.unwrap(Deferred.succeed(waiting, undefined).pipe(Effect.as(Stream.fromQueue(output))))
  const spawner = ChildProcessSpawner.make(() => Effect.acquireRelease(Effect.succeed(ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1), exitCode: Effect.never, isRunning: Effect.succeed(true),
    kill: () => Effect.void, stdin: Sink.drain, stdout, stderr: Stream.empty, all: stdout,
    getInputFd: () => Sink.drain, getOutputFd: () => Stream.empty, unref: Effect.succeed(Effect.void)
  })), () => Queue.shutdown(output)))
  const reader = SnapshotReader.make([])
  yield* reader.attach
  let ordinary = 0
  const pending = yield* reader.read("request", Effect.sync(() => ++ordinary)).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner), Effect.exit, Effect.forkScoped)
  yield* Deferred.await(waiting)
  yield* reader.revoke
  expect((yield* Fiber.join(pending))._tag).toBe("Failure")
  expect(ordinary).toBe(0)
}).pipe(Effect.scoped))
