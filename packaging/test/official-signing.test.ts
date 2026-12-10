import { execFileSync } from "node:child_process"
import { createPublicKey } from "node:crypto"
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Catalog } from "@exangelos/official-connectors"
import { Effect } from "effect"
import { readOfficialKeys } from "../src/official-keys.ts"
import { defaultOfficialKeysFile } from "../src/release.ts"
import { generateSigningKey, runSigner, signerScript, temporaryDirectory } from "./helpers.ts"

const list = {
  format: 1,
  release: "1.2.3",
  base: "https://example.invalid/releases/download/v1.2.3",
  connectors: [{ name: "hello", version: "1.2.3", digest: "sha256:abc", protocol: 1, file: "hello-1.2.3.tar.gz" }]
}

const run = (directory: string, pem: string | undefined, keys: ReadonlyArray<Catalog.TrustedKey>) => {
  const listFile = join(directory, "list.json")
  writeFileSync(listFile, `${JSON.stringify(list, null, 2)}\n`)
  return runSigner(directory, listFile, pem, keys)
}

describe("signing the list of official connectors (contract test with the real script and node)", () => {
  it.effect("signs with the private half of the last key so that the catalog opens the result", () =>
    Effect.gen(function*() {
      const directory = temporaryDirectory("signing")
      const earlier = generateSigningKey("2026-06")
      const current = generateSigningKey("2026-12")
      const { result, out } = run(directory, current.pem, [earlier.trusted, current.trusted])
      expect(result.status, result.stderr).toBe(0)
      const text = readFileSync(out, "utf8")
      expect(JSON.parse(text).keyId).toBe("2026-12")
      expect(yield* Catalog.open(text, [earlier.trusted, current.trusted])).toEqual(list)
      expect(yield* Effect.flip(Catalog.open(text, [earlier.trusted]))).toContain("does not trust")
    }))

  it("refuses a secret that is not the private half of the last key and writes nothing", () => {
    const directory = temporaryDirectory("signing-refused")
    const earlier = generateSigningKey("2026-06")
    const current = generateSigningKey("2026-12")
    const other = generateSigningKey("other")
    for (const pem of [earlier.pem, other.pem]) {
      const { result, out } = run(directory, pem, [earlier.trusted, current.trusted])
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("not the private half of public key 2026-12")
      expect(existsSync(out)).toBe(false)
    }
  })

  it("refuses a last key whose text is not the canonical base64 of the secret's public key", () => {
    const directory = temporaryDirectory("signing-stray")
    const current = generateSigningKey("2026-12")
    const { result, out } = run(directory, current.pem, [{ id: current.trusted.id, publicKey: `!${current.trusted.publicKey}` }])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("not the private half of public key 2026-12")
    expect(existsSync(out)).toBe(false)
  })

  it("refuses to run without the secret", () => {
    const directory = temporaryDirectory("signing-no-secret")
    const { result, out } = run(directory, undefined, [generateSigningKey("2026-12").trusted])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("OFFICIAL_CONNECTORS_SIGNING_KEY is not set")
    expect(existsSync(out)).toBe(false)
  })

  it("runs from a folder with no installed packages", () => {
    const directory = temporaryDirectory("signing-bare")
    const current = generateSigningKey("2026-12")
    const bare = join(directory, "sign-official-connectors.mjs")
    copyFileSync(signerScript, bare)
    writeFileSync(join(directory, "list.json"), JSON.stringify(list))
    writeFileSync(join(directory, "keys.json"), JSON.stringify([current.trusted]))
    const output = execFileSync("node", [bare, join(directory, "list.json"), join(directory, "keys.json"), join(directory, "signed.json")], {
      cwd: directory,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", OFFICIAL_CONNECTORS_SIGNING_KEY: current.pem }
    })
    expect(output).toBe(`Signed ${join(directory, "list.json")} as key 2026-12\n`)
  })
})

describe("committed public keys of the official connector list", () => {
  const keys = Effect.runSync(readOfficialKeys(defaultOfficialKeysFile))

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
