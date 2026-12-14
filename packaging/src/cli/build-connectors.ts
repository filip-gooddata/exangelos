import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { BunRuntime } from "@effect/platform-bun"
import { Console, Effect } from "effect"
import { buildConnectorArchives } from "../connector-archives.ts"
import { defaultOfficialConnectorsDirectory, officialConnectorDirectories, packagingVersion } from "../release.ts"
import { bunSpawner } from "../spawner.ts"

const { values } = parseArgs({
  options: {
    connectors: { type: "string" },
    out: { type: "string", default: defaultOfficialConnectorsDirectory },
    release: { type: "string" },
    base: { type: "string" }
  }
})

const directories = values.connectors === undefined ? officialConnectorDirectories() : values.connectors.split(",").filter((d) => d !== "").map((d) => resolve(d))
Effect.gen(function*() {
  const out = resolve(values.out)
  const official = yield* buildConnectorArchives(directories, out, {
    release: values.release ?? packagingVersion(),
    base: values.base ?? pathToFileURL(out).href
  })
  for (const connector of official) yield* Console.log(`${connector.name} ${connector.version}: ${connector.digest}`)
  yield* Console.log(out)
}).pipe(Effect.provide(bunSpawner), BunRuntime.runMain)
