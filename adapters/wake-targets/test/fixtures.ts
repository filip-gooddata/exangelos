import { Effect, Layer, Ref, Sink, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process"
import type { ChildProcess } from "effect/process"
import { Ids } from "@exangelos/domain"
import type { Wake } from "@exangelos/domain"
import type { Outcome } from "../src/Attempt.ts"
import type { Lookup } from "../src/Executable.ts"

export const content: Wake.WakeContent = {
  subscription: Ids.SubscriptionId.make("sub_7f3k"),
  connector: "github-pr",
  subject: "acme/app#123",
  why: { _tag: "Events" },
  pending: [{ number: 4, type: "checks.failed", summary: "build and e2e failed" }]
}

export const exited = (exitCode: number, stdout = "", stderr = ""): Outcome => ({ _tag: "Exited", exitCode, stdout, stderr })

export interface Spawned {
  readonly program: string
  readonly args: ReadonlyArray<string>
  readonly stdin: string
}

/** How a fake command ends: with an exit code and output, or never when it `hangs`. */
export interface Answer {
  readonly exitCode: number
  readonly stdout?: string
  readonly stderr?: string
  readonly hangs?: boolean
}

/** A command runner that records each command and answers with the given answer, read at each run. */
export const recordingSpawner = (answerOf: Answer | ((command: Spawned) => Answer)) =>
  Effect.gen(function*() {
    const spawned = yield* Ref.make<ReadonlyArray<Spawned>>([])
    const environments = yield* Ref.make<ReadonlyArray<Readonly<Record<string, unknown>> | undefined>>([])
    const spawn = (command: ChildProcess.Command) =>
      Effect.gen(function*() {
        if (command._tag !== "StandardCommand") return yield* Effect.die("piped commands are not expected")
        const input = command.options.stdin
        const stdin = Stream.isStream(input) ? yield* Stream.mkString(Stream.decodeText(input)) : ""
        const run: Spawned = { program: command.command, args: command.args.map(String), stdin }
        const answer = typeof answerOf === "function" ? answerOf(run) : answerOf
        yield* Ref.update(spawned, (all) => [...all, run])
        yield* Ref.update(environments, (all) => [...all, command.options.env])
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: answer.hangs === true ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(answer.exitCode)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.encodeText(Stream.make(answer.stdout ?? "")),
          stderr: Stream.encodeText(Stream.make(answer.stderr ?? "")),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void)
        })
      })
    return {
      layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(spawn)),
      spawned: Ref.get(spawned),
      /** The environment each command was given on top of the daemon's, in order. */
      environments: Ref.get(environments)
    }
  })

/** A lookup where every program sits in /fake/bin, the only directory on the PATH. */
export const fakeBin: Lookup = { path: "/fake/bin", home: undefined, platform: "darwin", isExecutable: () => true, listDirectory: () => [] }
