import { execFileSync } from "node:child_process"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "@effect/vitest"
import { digestDirectory } from "@exangelos/connector-directory"
import { ConnectorProtocol } from "@exangelos/contracts"
import { Catalog } from "@exangelos/official-connectors"
import { officialConnectorsFileName, readOfficialConnectors, readOfficialConnectorsList } from "../src/connector-archives.ts"
import { readOfficialKeys } from "../src/official-keys.ts"
import { buildRelease, defaultBuildScript, defaultOfficialKeysFile, officialConnectorDirectories, type Release } from "../src/release.ts"
import { hostTarget, readChecksums } from "../src/release-files.ts"
import { extractTarGz, listTarGz } from "../src/tar.ts"
import { Effect } from "effect"
import { generateSigningKey, helloConnectorCopy, runSigner, runWithRealPrograms, standInBuildScript, temporaryDirectory, withRealPrograms } from "./helpers.ts"

const releaseUrl = "https://example.invalid/releases/download/v9.9.9"
const listUrl = "https://example.invalid/releases/latest/download/official-connectors.json"

const buildInto = (
  work: string,
  version: string,
  connectorDirectories: ReadonlyArray<string>,
  buildScript = standInBuildScript,
  withList = true
): Promise<Release> =>
  runWithRealPrograms(buildRelease({
    buildScript,
    version,
    releaseUrl,
    ...(withList ? { listUrl } : {}),
    connectorDirectories,
    officialConnectorsDirectory: join(work, "official-connectors"),
    releaseDirectory: join(work, "release"),
    targets: [hostTarget()]
  }))

describe("release build for this machine (contract test with the real bun, codesign and tar)", () => {
  const work = temporaryDirectory("release")
  let release: Release
  beforeAll(async () => {
    release = await buildInto(work, "9.9.9", [helloConnectorCopy(work)])
  })

  it("compiles a binary that reports the version and carries the release address and connector digests", () => {
    const [built] = release.binaries
    expect(execFileSync(built!.binary, ["--version"], { encoding: "utf8" })).toBe("exangelos 9.9.9\n")
    expect(execFileSync(built!.binary, ["--release-url"], { encoding: "utf8" })).toBe(`${releaseUrl}\n`)
    expect(JSON.parse(execFileSync(built!.binary, ["--official-connectors"], { encoding: "utf8" }))).toEqual(release.officialConnectors)
  })

  it("compiles the address of the signed list and the public keys that may sign it into the binary", () => {
    const [built] = release.binaries
    expect(execFileSync(built!.binary, ["--official-list-url"], { encoding: "utf8" })).toBe(`${listUrl}\n`)
    expect(JSON.parse(execFileSync(built!.binary, ["--official-keys"], { encoding: "utf8" }))).toEqual(Effect.runSync(readOfficialKeys(defaultOfficialKeysFile)))
  })

  it("lists each connector in an unsigned payload that the catalog accepts", () => {
    const text = readFileSync(join(work, "release", officialConnectorsFileName), "utf8")
    const payload = Effect.runSync(Catalog.openUnsigned(text))
    expect(payload).toEqual({
      format: 1,
      release: "9.9.9",
      base: releaseUrl,
      connectors: release.officialConnectors.map((connector) => ({
        ...connector,
        protocol: ConnectorProtocol.version,
        file: `${connector.name}-${connector.version}.tar.gz`
      }))
    })
  })

  it.effect("acts as Bun for a bundled connector when BUN_BE_BUN is set", () =>
    Effect.gen(function*() {
      const [built] = release.binaries
      const unpacked = join(work, "hello")
      mkdirSync(unpacked)
      yield* extractTarGz(join(work, "official-connectors", "hello-1.2.3.tar.gz"), unpacked)
      const output = execFileSync(built!.binary, [join(unpacked, "dist", "index.js")], {
        encoding: "utf8",
        env: { ...process.env, BUN_BE_BUN: "1" }
      })
      expect(output).toBe("hello connector\n")
    }).pipe(withRealPrograms))

  it.effect("archives the binary alone and lists every release file in SHA256SUMS", () =>
    Effect.gen(function*() {
      const archive = `exangelos-9.9.9-${hostTarget().os}-${hostTarget().arch}.tar.gz`
      expect(yield* listTarGz(join(work, "release", archive))).toEqual(["exangelos"])
      expect(readChecksums(join(work, "release")).map((line) => line.file)).toEqual(
        [archive, "hello-1.2.3.tar.gz", officialConnectorsFileName].toSorted()
      )
      expect(readOfficialConnectors(join(work, "release", officialConnectorsFileName))).toEqual(release.officialConnectors)
    }).pipe(withRealPrograms))
})

describe("release build without a list address or with unusable keys", () => {
  it("leaves the binary with no list address when none is given", async () => {
    const work = temporaryDirectory("release-no-list")
    const release = await buildInto(work, "9.9.8", [], standInBuildScript, false)
    const [built] = release.binaries
    expect(execFileSync(built!.binary, ["--official-list-url"], { encoding: "utf8" })).toBe("\n")
  })

  it("keeps the previous release when the keys file is missing or holds a short or non-canonical key", async () => {
    const work = temporaryDirectory("release-bad-keys")
    const release = await buildInto(work, "9.9.8", [], standInBuildScript)
    const releaseDirectory = join(work, "release")
    const before = {
      files: readdirSync(releaseDirectory).toSorted(),
      checksums: readFileSync(join(releaseDirectory, "SHA256SUMS"), "utf8"),
      list: readFileSync(join(releaseDirectory, officialConnectorsFileName), "utf8"),
      binary: readFileSync(release.binaries[0]!.binary)
    }
    const invalid = join(work, "invalid-keys.json")
    writeFileSync(invalid, JSON.stringify([{ id: "short", publicKey: "AAAA" }]))
    const [committed] = Effect.runSync(readOfficialKeys(defaultOfficialKeysFile))
    const stray = join(work, "stray-keys.json")
    writeFileSync(stray, JSON.stringify([{ id: committed!.id, publicKey: `!${committed!.publicKey}` }]))
    const cases = [[invalid, "public key"], [stray, "public key"], [join(work, "missing-keys.json"), "cannot be read"]] as const
    for (const [keysFile, message] of cases) {
      const error = await runWithRealPrograms(Effect.flip(buildRelease({
        buildScript: standInBuildScript,
        version: "9.9.9",
        releaseUrl,
        keysFile,
        connectorDirectories: [],
        officialConnectorsDirectory: join(work, "official-connectors"),
        releaseDirectory,
        targets: [hostTarget()]
      })))
      expect(error._tag).toBe("OfficialKeysInvalid")
      expect(error.message).toContain(message)
    }
    expect(readdirSync(releaseDirectory).toSorted()).toEqual(before.files)
    expect(readFileSync(join(releaseDirectory, "SHA256SUMS"), "utf8")).toBe(before.checksums)
    expect(readFileSync(join(releaseDirectory, officialConnectorsFileName), "utf8")).toBe(before.list)
    expect(readFileSync(release.binaries[0]!.binary).equals(before.binary)).toBe(true)
  })
})

describe("rebuilding a release directory (contract test with the real bun and tar)", () => {
  it("drops archives from an earlier build so SHA256SUMS covers every release file", async () => {
    const work = temporaryDirectory("rebuild")
    await buildInto(work, "1.0.0", [])
    await buildInto(work, "1.0.1", [])
    const files = readdirSync(join(work, "release")).filter((name) => name.endsWith(".tar.gz") || name === officialConnectorsFileName)
    expect(files).toEqual(readChecksums(join(work, "release")).map((line) => line.file))
  })
})

describe("official release for this machine (contract test with the real CLI build and the official connectors)", () => {
  const work = temporaryDirectory("official")
  let release: Release
  beforeAll(async () => {
    release = await buildInto(work, "9.9.9", officialConnectorDirectories(), defaultBuildScript)
  }, 300_000)

  it("ships github-pr, github-repo, jira, file-watch, slack and teams", () => {
    expect(release.officialConnectors.map((connector) => connector.name)).toEqual([
      "github-pr",
      "github-repo",
      "jira",
      "file-watch",
      "slack",
      "teams"
    ])
  })

  it.effect("records in official-connectors.json the digest of each unpacked archive", () =>
    Effect.gen(function*() {
      const listed = readOfficialConnectorsList(join(work, "release", officialConnectorsFileName)).connectors
      expect(listed.map(({ name, version, digest }) => ({ name, version, digest }))).toEqual(release.officialConnectors)
      for (const connector of listed) {
        expect(connector.file).toBe(`${connector.name}-${connector.version}.tar.gz`)
        const unpacked = join(work, `unpacked-${connector.name}`)
        mkdirSync(unpacked)
        yield* extractTarGz(join(work, "release", `${connector.name}-${connector.version}.tar.gz`), unpacked)
        expect(yield* digestDirectory(unpacked), connector.name).toBe(connector.digest)
      }
    }).pipe(withRealPrograms))

  it.effect("lists connectors that the catalog accepts once the list is signed", () =>
    Effect.gen(function*() {
      const directory = temporaryDirectory("official-signed")
      const key = generateSigningKey("2026-12")
      const { result, out } = runSigner(directory, join(work, "release", officialConnectorsFileName), key.pem, [key.trusted])
      expect(result.status, result.stderr).toBe(0)
      const payload = yield* Catalog.open(readFileSync(out, "utf8"), [key.trusted])
      expect(payload.connectors.map((entry) => entry.name)).toEqual(release.officialConnectors.map((connector) => connector.name))
    }))

  it("compiles the release address, the list address, the public keys and every official connector's digest into the binary", () => {
    const [built] = release.binaries
    const bytes = readFileSync(built!.binary)
    expect(bytes.includes(releaseUrl), releaseUrl).toBe(true)
    expect(bytes.includes(listUrl), listUrl).toBe(true)
    for (const key of Effect.runSync(readOfficialKeys(defaultOfficialKeysFile))) expect(bytes.includes(key.publicKey), key.id).toBe(true)
    for (const connector of release.officialConnectors) {
      expect(bytes.includes(connector.digest), connector.name).toBe(true)
    }
  })
})
