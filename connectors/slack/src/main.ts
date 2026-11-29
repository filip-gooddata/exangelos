import { BunChildProcessSpawner, BunFileSystem, BunPath, BunRuntime, BunStdio } from "@effect/platform-bun"
import { Effect, Layer } from "effect"
import { Connector } from "@exangelos/connector-sdk"
import { Slack } from "./index.ts"

const hostDisconnected = Effect.callback<void>((resume) => {
  const stop = () => resume(Effect.void)
  if (process.stdin.readableEnded || process.stdin.destroyed) return stop()
  process.stdin.once("end", stop)
  process.stdin.once("close", stop)
  return Effect.sync(() => {
    process.stdin.off("end", stop)
    process.stdin.off("close", stop)
  })
})

Connector.serve(Slack.connector).pipe(
  Layer.provide(Layer.merge(BunStdio.layer, BunChildProcessSpawner.layer.pipe(Layer.provide(Layer.merge(BunFileSystem.layer, BunPath.layer))))),
  Layer.launch,
  Effect.raceFirst(hostDisconnected),
  BunRuntime.runMain
)
