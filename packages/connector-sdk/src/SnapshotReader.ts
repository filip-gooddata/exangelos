import { Clock, Effect, Exit, Option, Queue, Scope, Semaphore, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

type Failure = { stage: "spawn" | "stdout" | "output-limit" | "utf8" | "json" | "exit", exitCode?: number, detail?: string }
const failed = (stage: Failure["stage"]): Failure => ({ stage })

const open = (args: ReadonlyArray<string>, progress: (chunk: Uint8Array) => void) => Effect.gen(function*() {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const input = yield* Queue.make<Uint8Array>()
  const child = yield* spawner.spawn(ChildProcess.make("python3", [...args, "--watch"], {
    env: { PYTHONDONTWRITEBYTECODE: "1" }, extendEnv: true, detached: false,
    stdin: { stream: Stream.fromQueue(input), endOnDone: true },
    stderr: "pipe", forceKillAfter: "1 second"
  })).pipe(Effect.mapError(() => failed("spawn")))
  yield* child.stderr.pipe(Stream.runForEach(chunk => Effect.sync(() => progress(chunk))), Effect.ignore, Effect.forkScoped)
  const pull = yield* Stream.toPull(child.stdout)
  return (request: unknown) => Effect.gen(function*() {
    yield* Queue.offer(input, new TextEncoder().encode(JSON.stringify(request) + "\n"))
    const decoder = new TextDecoder("utf-8", { fatal: true })
    let bytes = 0
    let text = ""
    while (!text.endsWith("\n")) {
      const chunks = yield* pull.pipe(Effect.mapError(() => failed("stdout")))
      for (const chunk of chunks) {
        bytes += chunk.length
        if (bytes > 5_000_000) return yield* Effect.fail(failed("output-limit"))
        text += yield* Effect.try({ try: () => decoder.decode(chunk, { stream: true }), catch: () => failed("utf8") })
      }
    }
    const frame = yield* Effect.try({ try: () => JSON.parse(text) as unknown, catch: () => failed("json") })
    if (!Array.isArray(frame) || frame.length !== 2 || !Number.isInteger(frame[0])) return yield* Effect.fail(failed("json"))
    return { code: frame[0] as number, value: frame[1] as unknown }
  })
})

const monotonicMillis = Clock.monotonicTimeNanos.pipe(Effect.map(nanos => Number(nanos / 1_000_000n)))
const maxHolderAge = 250
const maxQueueWait = 500

/** One request at a time. Discard the pipe on interruption so a reply can never reach the next watch. */
export const make = (args: ReadonlyArray<string>) => {
  const lock = Semaphore.makeUnsafe(1)
  let heldSince: number | undefined
  const overdue = Effect.gen(function*() {
    const deadline = (yield* monotonicMillis) + maxQueueWait
    while (true) {
      const now = yield* monotonicMillis
      const remaining = Math.min(deadline, (heldSince ?? now) + maxHolderAge) - now
      if (remaining <= 0) return false
      yield* Effect.sleep(remaining)
    }
  })
  let users = 0
  let scope: Scope.Closeable | undefined
  let send: Effect.Success<ReturnType<typeof open>> | undefined
  let progress: ((chunk: Uint8Array) => void) | undefined
  const reset = Effect.suspend(() => {
    const current = scope
    scope = send = undefined
    return current ? Scope.close(current, Exit.void) : Effect.void
  })
  let revoked = false
  return {
    attach: Effect.acquireRelease(Effect.sync(() => { users++ }), () => Effect.suspend(() => --users ? Effect.void : reset)),
    revoke: Effect.suspend(() => {
      revoked = true
      return reset
    }),
    withFallback: <A, E, R>(shared: Effect.Effect<A, E, R>, oneOff: Effect.Effect<A, E, R>) =>
      Effect.gen(function*() {
        const acquired = yield* lock.takeScoped(1).pipe(Effect.as(true), Effect.raceFirst(overdue))
        if (!acquired) return Option.none<A>()
        heldSince = yield* monotonicMillis
        return Option.some(yield* shared.pipe(Effect.ensuring(Effect.sync(() => { heldSince = undefined }))))
      }).pipe(
        Effect.scoped,
        Effect.flatMap(result => Option.isSome(result) ? Effect.succeed(result.value) : revoked || !users ? shared : oneOff)
      ),
    /** Without a valid reply the ordinary read runs once and decides. A refusal is a valid reply. */
    read: <E, R>(request: unknown, ordinary: Effect.Effect<unknown, E, R>, onProgress?: (chunk: Uint8Array) => void) => Effect.gen(function*() {
      if (revoked || !users) return yield* Effect.fail(failed("spawn"))
      progress = onProgress
      if (!send) {
        scope = Scope.makeUnsafe()
        send = yield* open(args, chunk => progress?.(chunk)).pipe(Scope.provide(scope))
      }
      return yield* send(request)
    }).pipe(
      Effect.onError(() => reset),
      Effect.matchEffect({
        onFailure: (error): Effect.Effect<unknown, Failure | E, R> => revoked || !users ? Effect.fail(error) : ordinary,
        onSuccess: ({ code, value }) => code === 0 ? Effect.succeed(value) :
          Effect.fail<Failure>({ stage: "exit", exitCode: code, detail: JSON.stringify(value) })
      })
    )
  }
}

export type Reader = ReturnType<typeof make>
