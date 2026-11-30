import { BunStdio } from "@effect/platform-bun"
import { Effect, Layer } from "effect"
import { spawn } from "node:child_process"
import { appendFileSync } from "node:fs"
import { Connector } from "@exangelos/connector-sdk"
import { Template } from "@exangelos/connector-template"

/**
 * Runs a helper that ignores SIGTERM in a process group of its own, as the spawner of a connector built on Effect does,
 * and another as it stops. Writes each helper's pid on a line of its own.
 */
const helper = () => {
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1 << 30)"], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, BUN_BE_BUN: "1" }
  })
  appendFileSync(process.env.HELPER_PID_FILE!, `${child.pid}\n`)
}
helper()
process.on("SIGTERM", () => {
  helper()
  process.exit(0)
})

Connector.serve(Template.connector).pipe(Layer.provide(BunStdio.layer), Layer.launch, Effect.runFork)
