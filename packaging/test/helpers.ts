import { spawnSync } from "node:child_process"
import { generateKeyPairSync } from "node:crypto"
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll } from "@effect/vitest"
import type { Catalog } from "@exangelos/official-connectors"
import { Effect } from "effect"
import type { ChildProcessSpawner } from "effect/process"
import { repositoryDirectory } from "../src/release.ts"
import { bunSpawner } from "../src/spawner.ts"

export const fixtures = join(import.meta.dirname, "fixtures")
export const standInBuildScript = join(fixtures, "stand-in-build.ts")
const helloConnectorFixture = join(fixtures, "hello-connector")

export const temporaryDirectory = (label: string): string => {
  const directory = mkdtempSync(join(tmpdir(), `xng-packaging-${label}-`))
  afterAll(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

export const helloConnectorCopy = (directory: string): string => {
  const copy = join(directory, "hello-connector")
  cpSync(helloConnectorFixture, copy, { recursive: true })
  return copy
}

export const withRealPrograms = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) =>
  Effect.provide(effect, bunSpawner)

export const runWithRealPrograms = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) =>
  Effect.runPromise(withRealPrograms(effect))

export const signerScript = join(repositoryDirectory, ".github", "scripts", "sign-official-connectors.mjs")

export const generateSigningKey = (id: string) => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  return {
    pem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    trusted: { id, publicKey: publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64") }
  }
}

export const runSigner = (directory: string, listFile: string, pem: string | undefined, keys: ReadonlyArray<Catalog.TrustedKey>) => {
  const keysFile = join(directory, "keys.json")
  const out = join(directory, "signed.json")
  writeFileSync(keysFile, JSON.stringify(keys))
  const env = { ...process.env, OFFICIAL_CONNECTORS_SIGNING_KEY: pem ?? "" }
  return { result: spawnSync("node", [signerScript, listFile, keysFile, out], { encoding: "utf8", env }), out }
}
