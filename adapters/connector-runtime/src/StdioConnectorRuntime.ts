import { resolve } from "node:path"
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Result, Scope, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { RpcClient } from "effect/rpc"
import type { RpcClientError } from "effect/rpc"
import { ConnectorRuntime } from "@exangelos/application"
import { ConnectorProtocol } from "@exangelos/contracts"
import { Redact, Secrets } from "@exangelos/logging"
import { RpcStdio } from "@exangelos/rpc-stdio"
import { checkIcon } from "./Icon.ts"
import * as ProcessTree from "./ProcessTree.ts"

export interface Command {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly env: Readonly<Record<string, string>>
}

export type CommandFor = (launch: ConnectorRuntime.Launch) => Command

/**
 * Runs a JS bundle on the Bun runtime that the current executable carries, and a
 * native entry as its own executable.
 */
export const defaultCommand: CommandFor = (launch) => {
  const entry = resolve(launch.directory, launch.entry.path)
  return launch.entry._tag === "Bundle"
    ? { command: process.execPath, args: [entry], env: { BUN_BE_BUN: "1" } }
    : { command: entry, args: [], env: {} }
}

const stderrDrain = Duration.seconds(1)

/** The socket error behind a failed call, such as `SocketReadError (ping timeout)`, which its message hides. */
const describeLoss = (error: RpcClientError.RpcClientError): string => {
  const reason: { readonly cause?: unknown } = error.reason
  const cause = reason.cause instanceof Error ? reason.cause.message : undefined
  return cause === undefined ? error.message : `${error.message} (${cause})`
}

export const supportedVersions: ReadonlyArray<number> = [ConnectorProtocol.version]

export interface Options {
  readonly commandFor?: CommandFor | undefined
  /** How long a connector may take to answer the handshake. Defaults to 30 seconds. */
  readonly startTimeout?: Duration.Input | undefined
  readonly stopTimeout?: Duration.Input | undefined
  /** How often the daemon pings a connector. Defaults to 5 seconds. */
  readonly pingInterval?: Duration.Input | undefined
  /** How long a connector may stay silent before its connection counts as lost. Defaults to 30 seconds. */
  readonly pingTimeout?: Duration.Input | undefined
  /**
   * A directory to record each running connector process in. When set, the runtime first stops the processes an
   * earlier runtime recorded there and left running, such as one in a daemon killed with SIGKILL.
   */
  readonly processRecords?: string | undefined
}

/**
 * A ConnectorRuntime that spawns each connector as a child process in its directory and
 * speaks the connector protocol over its stdin and stdout. Each line the connector writes to
 * stderr is logged with its name, with every known secret, and every line of one, hidden however short. Closing the scope passed to `start` stops the process
 * and every process it started, killing those that outlive the stop timeout.
 *
 * The connection never reconnects: once it is lost (an unanswered ping, a read or write
 * error) every call fails, so `exited` completes too, although the process may still run,
 * and the supervisor replaces the process.
 */
export const make = Effect.fnUntraced(function*(options?: Options) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const commandFor = options?.commandFor ?? defaultCommand
  const startTimeout = Duration.fromInputUnsafe(options?.startTimeout ?? "30 seconds")
  const stopTimeout = options?.stopTimeout ?? "5 seconds"
  const pingInterval = options?.pingInterval ?? "5 seconds"
  const pingTimeout = Duration.fromInputUnsafe(options?.pingTimeout ?? "30 seconds")
  const records = options?.processRecords === undefined ? undefined : ProcessTree.records(options.processRecords)
  if (records) yield* records.stopLeftovers(stopTimeout)

  const acquire = Effect.fnUntraced(function*(launch: ConnectorRuntime.Launch) {
    const connector = launch.name
    const startFailed = (reason: string) => new ConnectorRuntime.ConnectorStartFailed({ connector, reason })
    const crashed = (reason: string) => new ConnectorRuntime.ConnectorCrashed({ connector, reason })
    // Completed when the transport ends for good, whether or not a call was in flight, and when the connector writes a
    // frame that does not decode: that fails every call in flight on this side but leaves the connector's handlers for
    // them running, with no request left to cancel them, so only replacing the process ends them.
    const connectionLost = yield* Deferred.make<ConnectorRuntime.ConnectorCrashed>()
    const lost = (error: RpcClientError.RpcClientError) => {
      const crash = crashed(`Lost the connector's connection: ${describeLoss(error)}`)
      if (error.reason._tag === "RpcClientDefect") Deferred.doneUnsafe(connectionLost, Effect.succeed(crash))
      return crash
    }
    let silence: string | undefined
    const hooks = RpcClient.ConnectionHooks.of({
      onConnect: Effect.void,
      onDisconnect: Effect.suspend(() =>
        Deferred.succeed(
          connectionLost,
          crashed(`Lost the connector's connection: ${silence ?? "its stdin or stdout closed or failed"}`)
        )
      ).pipe(Effect.asVoid)
    })

    const { args, command, env } = commandFor(launch)
    // The spawner stops the connector's process group, but a helper the connector runs in a group of its own outlives
    // it, so every process carrying the connector's marker is stopped too, and recorded for a daemon that could not.
    const marker = ProcessTree.makeMarker()
    if (records) yield* records.add(connector, marker)
    const child = yield* ChildProcess.make(command, args, {
      cwd: launch.directory,
      env: { ...env, [ProcessTree.markerVariable]: marker },
      extendEnv: true,
      stderr: "pipe",
      forceKillAfter: stopTimeout
    }).pipe(
      Effect.tapError(() => records ? records.remove(marker) : Effect.void),
      Effect.mapError((error) => startFailed(error.message))
    )
    yield* Effect.addFinalizer(() =>
      Effect.all([
        Effect.ignore(child.kill({ forceKillAfter: stopTimeout })),
        ProcessTree.terminate(marker, stopTimeout, new Set([child.pid]))
      ], { concurrency: "unbounded", discard: true }).pipe(
        Effect.andThen(ProcessTree.terminate(marker, stopTimeout)),
        Effect.andThen(records ? records.remove(marker) : Effect.void),
        Effect.catch((error) => Effect.logWarning(`Could not stop every process of the connector: ${error.reason}`))
      )
    )
    const stderr = yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => Effect.logInfo("connector stderr", Redact.redactLine(line, Secrets.all()))),
      Effect.catch((error) => Effect.logWarning("connector stderr unreadable", Cause.fail(error))),
      Effect.forkScoped
    )

    const { catalogue, client } = yield* Effect.gen(function*() {
      const protocol = yield* RpcStdio.makeProtocol(child, {
        pingInterval,
        pingTimeout,
        onPingTimeout: Effect.sync(() => {
          silence = `it answered no ping for ${Duration.format(pingTimeout)}`
        })
      }).pipe(Effect.provideService(RpcClient.ConnectionHooks, hooks))
      const client = yield* RpcClient.make(ConnectorProtocol.ConnectorProtocol).pipe(
        Effect.provideService(RpcClient.Protocol, protocol)
      )
      const handshake = yield* client.Handshake().pipe(Effect.mapError((error) => startFailed(error.message)))
      return { catalogue: handshake.catalogue, client, version: handshake.protocolVersion }
    }).pipe(
      Effect.timeoutOrElse({
        duration: startTimeout,
        orElse: () =>
          Effect.fail(startFailed(`The connector did not answer the handshake within ${Duration.format(startTimeout)}`))
      }),
      Effect.filterOrFail(
        ({ version }) => supportedVersions.includes(version),
        ({ version }) => new ConnectorRuntime.IncompatibleProtocol({ connector, version, supported: supportedVersions })
      )
    )
    yield* Effect.logDebug("connector process ready").pipe(Effect.annotateLogs({ pid: child.pid }))

    return {
      catalogue,
      configure: (values) => client.Configure({ values }).pipe(Effect.mapError(lost)),
      describe: (parameters) => client.Describe({ parameters }).pipe(Effect.mapError(lost)),
      icon: client.Icon().pipe(
        Effect.mapError(lost),
        Effect.flatMap((answer) => {
          if (answer._tag === "None") return Effect.succeedNone
          const checked = checkIcon({ mediaType: answer.mediaType, data: answer.data })
          return Result.isSuccess(checked)
            ? Effect.succeedSome(checked.success)
            : Effect.as(Effect.logWarning(`Connector ${connector} has no icon: ${checked.failure}`), Option.none())
        }),
        // An older connector answers the unknown request with a defect; any other defect is an answer that did not decode.
        Effect.catchDefect((defect) =>
          Effect.as(
            typeof defect === "string" && defect.startsWith("Unknown request tag")
              ? Effect.logDebug("connector serves no Icon method")
              : Effect.logWarning(`Connector ${connector} has no icon: its icon answer is malformed`),
            Option.none()
          )
        )
      ),
      watch: (request) =>
        client.Watch(request).pipe(Stream.mapError((error) => {
          switch (error._tag) {
            case "RpcClientError":
              return lost(error)
            case "CredentialsRejected":
              return new ConnectorRuntime.CredentialsRejected({ connector, reason: error.reason })
            case "SourceFailed":
              return new ConnectorRuntime.SourceFailed({ connector, reason: error.reason, ...(error.category && { category: error.category }) })
          }
        })),
      exited: child.exitCode.pipe(
        Effect.onExit(() => Fiber.join(stderr).pipe(Effect.timeout(stderrDrain), Effect.ignore)),
        Effect.match({
          onSuccess: (code) => crashed(`The connector exited with code ${code}`),
          onFailure: (error) => crashed(error.message)
        }),
        Effect.raceFirst(Deferred.await(connectionLost))
      )
    } satisfies ConnectorRuntime.ConnectorProcess
  }, Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

  const start = Effect.fnUntraced(function*(launch: ConnectorRuntime.Launch) {
    const scope = yield* Scope.fork(yield* Scope.Scope)
    return yield* acquire(launch).pipe(
      Effect.annotateLogs({ connector: launch.name }),
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
    )
  })

  return ConnectorRuntime.ConnectorRuntime.of({ start })
})

export const layer = (options?: Options): Layer.Layer<ConnectorRuntime.ConnectorRuntime, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Layer.effect(ConnectorRuntime.ConnectorRuntime, make(options))
