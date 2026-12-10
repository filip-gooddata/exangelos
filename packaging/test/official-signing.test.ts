import { execFileSync, spawnSync } from "node:child_process"
import { createPublicKey, generateKeyPairSync } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Catalog } from "@exangelos/official-connectors"
import { Effect } from "effect"
import { readOfficialKeys } from "../src/official-keys.ts"
import { defaultOfficialKeysFile, repositoryDirectory } from "../src/release.ts"
import { temporaryDirectory } from "./helpers.ts"

const signer = join(repositoryDirectory, ".github", "scripts", "sign-official-connectors.mjs")

const generateKey = (id: string) => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  return {
    pem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    trusted: { id, publicKey: publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64") }
  }
}

const list = {
  format: 1,
  release: "1.2.3",
  base: "https://example.invalid/releases/download/v1.2.3",
  connectors: [{ name: "hello", version: "1.2.3", digest: "sha256:abc", protocol: 1, file: "hello-1.2.3.tar.gz" }]
}

const run = (directory: string, pem: string | undefined, keys: ReadonlyArray<Catalog.TrustedKey>) => {
  writeFileSync(join(directory, "list.json"), `${JSON.stringify(list, null, 2)}\n`)
  writeFileSync(join(directory, "keys.json"), JSON.stringify(keys))
  const out = join(directory, "signed.json")
  const env = { ...process.env, OFFICIAL_CONNECTORS_SIGNING_KEY: pem ?? "" }
  const result = spawnSync("node", [signer, join(directory, "list.json"), join(directory, "keys.json"), out], { encoding: "utf8", env })
  return { result, out }
}

describe("signing the list of official connectors (contract test with the real script and node)", () => {
  it.effect("signs with the private half of the last key so that the catalog opens the result", () =>
    Effect.gen(function*() {
      const directory = temporaryDirectory("signing")
      const earlier = generateKey("2026-06")
      const current = generateKey("2026-12")
      const { result, out } = run(directory, current.pem, [earlier.trusted, current.trusted])
      expect(result.status, result.stderr).toBe(0)
      const text = readFileSync(out, "utf8")
      expect(JSON.parse(text).keyId).toBe("2026-12")
      expect(yield* Catalog.open(text, [earlier.trusted, current.trusted])).toEqual(list)
      expect(yield* Effect.flip(Catalog.open(text, [earlier.trusted]))).toContain("does not trust")
    }))

  it("refuses a secret that is not the private half of the last key and writes nothing", () => {
    const directory = temporaryDirectory("signing-refused")
    const earlier = generateKey("2026-06")
    const current = generateKey("2026-12")
    const other = generateKey("other")
    for (const pem of [earlier.pem, other.pem]) {
      const { result, out } = run(directory, pem, [earlier.trusted, current.trusted])
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("not the private half of public key 2026-12")
      expect(existsSync(out)).toBe(false)
    }
  })

  it("refuses to run without the secret", () => {
    const directory = temporaryDirectory("signing-no-secret")
    const { result, out } = run(directory, undefined, [generateKey("2026-12").trusted])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("OFFICIAL_CONNECTORS_SIGNING_KEY is not set")
    expect(existsSync(out)).toBe(false)
  })

  it("runs on a bare node with no installed packages", () => {
    const directory = temporaryDirectory("signing-bare")
    const current = generateKey("2026-12")
    writeFileSync(join(directory, "list.json"), JSON.stringify(list))
    writeFileSync(join(directory, "keys.json"), JSON.stringify([current.trusted]))
    const output = execFileSync("node", [signer, join(directory, "list.json"), join(directory, "keys.json"), join(directory, "signed.json")], {
      cwd: directory,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", OFFICIAL_CONNECTORS_SIGNING_KEY: current.pem }
    })
    expect(output).toBe("Signed " + join(directory, "list.json") + " as key 2026-12\n")
  })
})

describe("committed public keys of the official connector list", () => {
  const keys = readOfficialKeys(defaultOfficialKeysFile)

  it("holds at least one key with an id and a 32 byte base64 Ed25519 public key", () => {
    expect(keys.length).toBeGreaterThan(0)
    for (const key of keys) {
      expect(key.id).not.toBe("")
      const raw = Buffer.from(key.publicKey, "base64")
      expect(raw.length, key.id).toBe(32)
      expect(raw.toString("base64"), key.id).toBe(key.publicKey)
      const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw])
      expect(createPublicKey({ key: spki, format: "der", type: "spki" }).asymmetricKeyType, key.id).toBe("ed25519")
    }
    expect(new Set(keys.map((key) => key.id)).size).toBe(keys.length)
  })
})
