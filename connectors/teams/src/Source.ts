import { SnapshotReader } from "@exangelos/connector-sdk"
import { fileURLToPath } from "node:url"
import { Effect, Schema, Stream } from "effect"
import { constants } from "node:os"
import type { PlatformError } from "effect/PlatformError"
import { childDetail, recordFailure, type Operation, type Outcome } from "./LastError.ts"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { decodeSnapshot, Token, type Snapshot, type ObservationGap } from "./Reconcile.ts"

const Resolved = Schema.Struct({
  threadRootId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9]{1,20}$/))),
  scope: Token, label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
})
export class SourceUnavailable extends Schema.TaggedError<SourceUnavailable>()("SourceUnavailable", {
  reason: Schema.String
}) {}
const script = fileURLToPath(new URL("../runtime/bridge.py", import.meta.url))
export const makeReader = () => SnapshotReader.make([script, "configured-snapshot", "--diagnostic", "--progress"])
export interface SnapshotMemo {
  reader?: SnapshotReader.Reader
  previous?: { generation: string; snapshot: typeof Snapshot.Type } | undefined
}

export interface Source<R = never> {
  readonly resolve: (request: { selection: string; includeMessagePreview?: boolean; scope?: string; cachePath?: string; account?: string }) =>
    Effect.Effect<typeof Resolved.Type, SourceUnavailable, R>
  readonly read: (request: { scope: string; includeMessagePreview: boolean; cachePath?: string; account?: string }, canRetry?: Effect.Effect<boolean>, memo?: SnapshotMemo) =>
    Effect.Effect<typeof Snapshot.Type, ObservationGap | SourceUnavailable, R>
}
const profileTimeout = "Opening the Teams profile timed out. Check whether the operating system is waiting for profile access, then try again."
const reasons: Readonly<Record<number, string>> = {
  20: "Use a supported Teams conversation ID or message reference and check its scope",
  21: "Could not open the selected Teams profile. Check the folder and access.",
  22: "Could not verify the reference for the selected Teams account. Check the ID or link and account.",
  23: "Could not identify one matching Teams account and group. Check the link and select the intended account.",
  24: "The saved Teams account or profile changed. Check the selected account and profile folder, then subscribe again using the original ID or link.",
  27: "Choose scope=conversation for the whole conversation or scope=replies for its thread",
  28: "A reply thread cannot be verified for this reference. Use a supported channel thread or explicitly choose scope=conversation",
  29: "Copy a Teams message link containing its conversation ID and choose scope=conversation or scope=replies",
  30: "Could not read the Teams profile. Check access and try again.",
  31: "Could not read conversation data from the Teams profile. Try again.",
  32: "Could not read recent Teams changes. Try again.",
  33: "The Teams profile changed during this read. Try again.",
  34: "Reading Teams took too long. Try again.",
  37: profileTimeout,
  35: "This link names a different Teams group. Check the group and channel link.",
  36: "Could not identify one Teams thread for this message. Please check the thread link."
}
const unavailable = () => new SourceUnavailable({ reason: "Could not read Teams. Check profile access and Python 3 availability." })

const processOutcome = (stage: "spawn" | "stdout" | "exit", error: PlatformError): Outcome => {
  const cause = error.cause
  if (stage === "exit" && error.reason.method === "exitCode" && cause instanceof Error) {
    const signal = /^Process interrupted due to receipt of signal: '(SIG[A-Z0-9]+)'$/.exec(cause.message)?.[1]
    if (signal && Object.hasOwn(constants.signals, signal)) return { stage, signal }
  }
  const code = cause instanceof Error && "code" in cause ? cause.code : undefined
  return { stage: error.reason.method === "fromWritable(stdin)" ? "stdin" : stage, exception: "PlatformError", ...(typeof code === "string" && Object.hasOwn(constants.errno, code) ? { errno: code } : {}) }
}

const deadlineMs = 45_000

type ReadProgress = { opening: boolean; expires: number; maximum: number }

const awakeDeadline = (progress: ReadProgress) => Effect.gen(function*() {
  let remaining
  while ((remaining = progress.expires - performance.now()) > 0) {
    yield* Effect.sleep(Math.ceil(remaining))
  }
  return yield* Effect.fail<Outcome>({ stage: "deadline", exception: "TimeoutError" })
})

const reportProgress = (progress: ReadProgress, command: Operation, chunk: Uint8Array) => {
  if (!chunk.every(byte => byte === 1 || byte === 2 || byte === 3)) {
    progress.opening = false
    return
  }
  for (const byte of chunk) {
    progress.opening = byte === 1
    if (byte === 3 && command === "configured-snapshot") {
      const now = performance.now()
      if (now < progress.expires) progress.expires = Math.min(progress.maximum, now + deadlineMs)
    }
  }
}

const runBridge = (command: Operation, request: unknown, progress: ReadProgress) => Effect.gen(function*() {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const child = yield* spawner.spawn(ChildProcess.make("python3", [
    script, command, "--diagnostic", "--progress"
  ], {
    env: { PYTHONDONTWRITEBYTECODE: "1" }, extendEnv: true,
    stdin: { stream: Stream.make(new TextEncoder().encode(JSON.stringify(request))), endOnDone: true },
    stderr: "pipe", forceKillAfter: "1 second"
  })).pipe(Effect.mapError(error => processOutcome("spawn", error)))
  yield* child.stderr.pipe(Stream.runForEach(chunk => Effect.sync(() => {
    reportProgress(progress, command, chunk)
  })), Effect.ignore, Effect.forkScoped)
  let bytes = 0
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const [output, code] = yield* Effect.all([
    child.stdout.pipe(
      Stream.mapError(error => processOutcome("stdout", error)),
      Stream.runFoldEffect(() => "", (text, chunk) => {
        bytes += chunk.length
        if (bytes > 5_000_000) return Effect.fail<Outcome>({ stage: "output-limit" })
        return Effect.try({ try: () => text + decoder.decode(chunk, { stream: true }), catch: (): Outcome => ({ stage: "utf8", exception: "TypeError" }) })
      })
    ), child.exitCode.pipe(Effect.mapError(error => processOutcome("exit", error)))
  ], { concurrency: "unbounded" })
  if (code !== 0) return yield* Effect.fail<Outcome>({ stage: "exit", exitCode: code, child: childDetail(output) })
  const tail = yield* Effect.try({ try: () => decoder.decode(), catch: (): Outcome => ({ stage: "utf8", exception: "TypeError" }) })
  return yield* Effect.try({ try: () => JSON.parse(output + tail) as unknown, catch: (): Outcome => ({ stage: "json", exception: "SyntaxError", exitCode: 0 }) })
}).pipe(Effect.scoped)

const bridge = <A, E>(command: Operation, request: unknown, decode: (input: unknown) => Effect.Effect<A, E>,
  canRetry = Effect.succeed(false), reader?: SnapshotReader.Reader) =>
  Effect.gen(function*() {
    const attempt = Effect.suspend(() => {
      const started = { wall: Date.now(), monotonic: performance.now() }
      const progress = { opening: false, expires: started.monotonic + deadlineMs, maximum: started.monotonic + deadlineMs + 40_000 }
      const ordinary = runBridge(command, request, progress)
      const run = reader
        ? reader.read(request, ordinary, chunk => reportProgress(progress, command, chunk)).pipe(
          Effect.mapError((error): Outcome => {
            if (!("detail" in error)) return error
            const { detail, ...outcome } = error
            return detail ? { ...outcome, child: childDetail(detail) } : outcome
          }))
        : ordinary
      return run.pipe(
        Effect.raceFirst(awakeDeadline(progress)),
        Effect.mapError((outcome): Outcome => outcome.stage === "deadline" && progress.opening
          ? { ...outcome, stage: "profile-open" } : outcome),
        Effect.tapError(outcome => Effect.sync(() => recordFailure(command, started, outcome))),
        Effect.map(input => ({ input, started }))
      )
    })
    const wallStart = Date.now()
    const { input, started } = yield* attempt.pipe(
      Effect.catchIf(outcome => command === "configured-snapshot" &&
        (outcome.exitCode === 34 || (outcome.stage === "deadline" && Date.now() - wallStart >= 2 * deadlineMs)),
        outcome => Effect.flatMap(canRetry, allowed => allowed ? attempt : Effect.fail(outcome))),
      Effect.mapError(outcome => {
        const reason = outcome.stage === "profile-open" ? profileTimeout : outcome.stage === "deadline" ? reasons[34] : outcome.exitCode === undefined ? undefined : reasons[outcome.exitCode]
        return reason ? new SourceUnavailable({ reason }) : unavailable()
      })
    )
    return yield* decode(input).pipe(Effect.tapError(() =>
      Effect.sync(() => recordFailure(command, started, { stage: "schema", exception: "SchemaError", exitCode: 0 }))))
  })

export const localSource: Source<ChildProcessSpawner.ChildProcessSpawner> = {
  resolve: values => bridge("resolve", values, input => Schema.decodeUnknownEffect(Resolved)(input).pipe(Effect.mapError(unavailable))),
  read: (values, canRetry, memo) => {
    const previous = memo?.previous
    const request = memo ? { ...values, previous: previous?.generation ?? null } : values
    const read = (reader?: SnapshotReader.Reader) => bridge("configured-snapshot", request, input => {
      if (input && typeof input === "object" && "unchanged" in input &&
          previous && input.unchanged === previous.generation) return Effect.succeed(previous.snapshot)
      return decodeSnapshot(input).pipe(Effect.tap(snapshot => Effect.sync(() => {
        if (memo) {
          const generation = input && typeof input === "object" && "generation" in input ? input.generation : null
          memo.previous = typeof generation === "string" && /^[0-9a-f]{64}$/.test(generation)
            ? { generation, snapshot } : undefined
        }
      })))
    }, canRetry, reader)
    return memo?.reader ? memo.reader.withFallback(read(memo.reader), read()) : read()
  }
}
