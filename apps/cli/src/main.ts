import { SessionHeaders } from "@exangelos/contracts"
import { Daemon } from "@exangelos/daemon"
import { Reconnect } from "@exangelos/daemon-client"
import { Paths } from "@exangelos/paths"
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Effect, Layer, Stdio } from "effect"
import { CliOutput } from "effect/cli"
import * as Build from "./Build.ts"
import * as Entry from "./Entry.ts"

const formatter = CliOutput.layer({
  ...CliOutput.defaultFormatter({ colors: false }),
  formatVersion: (name, version) => `${name} ${version}`
})

const machine = {
  executable: process.execPath,
  platform: process.platform === "darwin" ? "darwin" : "linux",
  uid: process.getuid?.() ?? 0
} as const

const client = Entry.daemonClient(SessionHeaders.detect(process.env), Entry.serviceManager(machine))

const daemon = {
  ...Daemon.platformChoices(machine),
  officialConnectors: Build.officialConnectors,
  releaseUrl: Build.releaseUrl,
  officialListUrl: Build.officialListUrl,
  officialKeys: Build.officialKeys
}

Stdio.Stdio.use(({ args }) => Effect.flatMap(args, Entry.run({ version: Build.version, client, daemon }))).pipe(
  (program) =>
    Effect.flatMap(Paths.Paths, (paths) => Effect.provideService(program, Reconnect.DaemonAlive, Reconnect.holdsSocketLock(paths.socketPath))),
  Effect.provide(Layer.mergeAll(formatter, Paths.layer, BunServices.layer)),
  BunRuntime.runMain({ disableErrorReporting: true })
)
