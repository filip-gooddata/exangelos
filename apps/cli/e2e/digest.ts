import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { digestDirectory } from "../../../adapters/connector-directory/src/index.ts"
import { limits, unpack } from "../../../adapters/connector-import/src/index.ts"

const work = await mkdtemp(join(tmpdir(), "xng-digest-"))
try {
  const unpacked = join(work, "unpacked")
  await unpack(process.argv[2]!, unpacked, limits)
  console.log(await Effect.runPromise(digestDirectory(unpacked)))
} finally {
  await rm(work, { recursive: true, force: true })
}
