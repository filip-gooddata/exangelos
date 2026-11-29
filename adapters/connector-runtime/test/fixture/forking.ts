import { BunStdio } from "@effect/platform-bun"
import { Effect, Layer } from "effect"
import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
import { Connector } from "@exangelos/connector-sdk"
import { Template } from "@exangelos/connector-template"

/** Runs a helper in a process group of its own, as the spawner of a connector built on Effect does, that ignores SIGTERM. */
const helper = spawn("sh", ["-c", "trap '' TERM; sleep 600"], { detached: true, stdio: "ignore" })
writeFileSync(process.env.HELPER_PID_FILE!, String(helper.pid))

Connector.serve(Template.connector).pipe(Layer.provide(BunStdio.layer), Layer.launch, Effect.runFork)
