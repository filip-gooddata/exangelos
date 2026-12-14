import * as Crypto from "node:crypto"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { Ids } from "@exangelos/domain"
import * as Catalog from "../src/Catalog.ts"
import { merge } from "../src/Offers.ts"
import { envelope, trusted } from "./signed.ts"

const payload = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    format: 1,
    release: "0.2.0",
    base: "https://releases.test/download/v0.2.0",
    connectors: [{ name: "slack", version: "0.7.3", digest: "sha256-slack", protocol: 1, file: "slack-0.7.3.tar.gz" }],
    ...overrides
  })

describe("Catalog", () => {
  it.effect("opens a list signed by a trusted key", () =>
    Effect.gen(function*() {
      const opened = yield* Catalog.open(envelope(payload()), [trusted])
      expect(opened.release).toBe("0.2.0")
      expect(opened.connectors.map((entry) => entry.name)).toEqual(["slack"])
    }))

  it.effect("refuses a list that was changed, signed by another key or named for an unknown key", () =>
    Effect.gen(function*() {
      const signed = JSON.parse(envelope(payload())) as { payload: string }
      const changed = JSON.stringify({ ...signed, payload: payload({ release: "9.9.9" }) })
      const stranger = Crypto.generateKeyPairSync("ed25519")
      expect(yield* Effect.flip(Catalog.open(changed, [trusted]))).toContain("does not verify")
      expect(yield* Effect.flip(Catalog.open(envelope(payload(), trusted.id, stranger.privateKey), [trusted]))).toContain("does not verify")
      expect(yield* Effect.flip(Catalog.open(envelope(payload(), "other"), [trusted]))).toContain("does not trust")
      expect(yield* Effect.flip(Catalog.open("not json", [trusted]))).toContain("not readable")
    }))

  it.effect("refuses a signed list that holds an unsafe or inconsistent entry", () =>
    Effect.gen(function*() {
      const entry = { name: "slack", version: "0.7.3", digest: "d", protocol: 1, file: "slack-0.7.3.tar.gz" }
      const refused = (text: string) => Effect.flip(Catalog.open(envelope(text), [trusted]))
      expect(yield* refused(payload({ base: "http://releases.test/v" }))).toContain("not https")
      expect(yield* refused(payload({ connectors: [entry, entry] }))).toContain("twice")
      expect(yield* refused(payload({ connectors: [{ ...entry, file: "../slack.tar.gz" }] }))).toContain("no valid list")
      expect(yield* refused(payload({ connectors: [{ ...entry, version: "latest" }] }))).toContain("no valid list")
    }))

  it.effect("reads a list from an owner-chosen folder without a signature", () =>
    Effect.gen(function*() {
      expect((yield* Catalog.openUnsigned(payload())).release).toBe("0.2.0")
      expect((yield* Catalog.openUnsigned(envelope(payload(), "unknown"))).release).toBe("0.2.0")
    }))
})

describe("merge", () => {
  const built = (name: string, version: string) => ({ name: Ids.ConnectorName.make(name), version, digest: `sha256-${name}-${version}` })
  const listed = (entries: ReadonlyArray<{ name: string; version: string; protocol?: number }>) =>
    Option.some<Catalog.Payload>({
      format: 1,
      release: "0.2.0",
      base: "https://releases.test/v",
      connectors: entries.map((entry) => ({
        name: Ids.ConnectorName.make(entry.name),
        version: entry.version,
        digest: `sha256-${entry.name}-${entry.version}`,
        protocol: entry.protocol ?? 1,
        file: `${entry.name}-${entry.version}.tar.gz`
      }))
    })

  it("offers a listed connector only when it is newer than the built one and speaks a protocol this daemon runs", () => {
    const offered = merge(
      [built("slack", "0.7.2"), built("jira", "0.2.1"), built("teams", "0.3.0"), built("file-watch", "1.0.0")],
      listed([
        { name: "slack", version: "0.7.3" },
        { name: "jira", version: "0.2.1" },
        { name: "teams", version: "0.2.9" },
        { name: "file-watch", version: "1.1.0", protocol: 2 },
        { name: "linear", version: "0.1.0" }
      ]),
      [1]
    )
    expect(offered.map((official) => `${official.name}@${official.version}`)).toEqual([
      "slack@0.7.3",
      "jira@0.2.1",
      "teams@0.3.0",
      "file-watch@1.0.0",
      "linear@0.1.0"
    ])
    expect(offered[0]?.archive).toEqual({ base: "https://releases.test/v", file: "slack-0.7.3.tar.gz" })
    expect(offered[1]?.archive).toBeUndefined()
  })

  it("offers the built connectors alone without a list", () => {
    expect(merge([built("slack", "0.7.2")], Option.none(), [1]).map((official) => official.version)).toEqual(["0.7.2"])
  })
})
