import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Ref } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { OfficialConnectorSource, SettingsStore } from "@exangelos/application"
import { NamedImport } from "@exangelos/connector-import"
import { Ids, Settings } from "@exangelos/domain"
import * as OfficialConnectors from "@exangelos/official-connectors"
import { envelope, trusted } from "./signed.ts"

const listUrl = "https://releases.test/latest/official-connectors.json"
const bundled: OfficialConnectorSource.Official = { name: Ids.ConnectorName.make("slack"), version: "0.7.2", digest: "sha256-bundled" }

const list = (version: string) =>
  JSON.stringify({
    format: 1,
    release: "0.2.0",
    base: "https://releases.test/download/v0.2.0",
    connectors: [{ name: "slack", version, digest: `sha256-${version}`, protocol: 1, file: `slack-${version}.tar.gz` }]
  })

const unused = () => Effect.die("not used in this test")

const withSource = <A, E>(
  served: Map<string, string>,
  use: (source: OfficialConnectorSource.OfficialConnectorSource["Service"], requests: Ref.Ref<number>) => Effect.Effect<A, E>,
  folder?: string
) =>
  Effect.gen(function*() {
    const requests = yield* Ref.make(0)
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request, url) =>
        Effect.map(Ref.update(requests, (n) => n + 1), () => {
          const body = served.get(url.href)
          return HttpClientResponse.fromWeb(request, body === undefined ? new Response("missing", { status: 404 }) : new Response(body))
        }))
    )
    const settings = Layer.succeed(SettingsStore.SettingsStore, {
      read: Effect.succeed<Settings.Settings>(folder === undefined ? Settings.initial : { ...Settings.initial, officialConnectorFolder: folder }),
      write: () => Effect.void,
      update: unused
    })
    const imports = Layer.succeed(NamedImport, {
      place: unused,
      replace: unused,
      restore: unused,
      discard: unused,
      kept: unused
    })
    const layer = OfficialConnectors.layer({
      known: [bundled],
      releaseUrl: "https://releases.test/download/v0.1.0",
      listUrl,
      keys: [trusted],
      protocols: [1]
    }).pipe(Layer.provide(Layer.mergeAll(settings, imports, http)))
    return yield* Effect.gen(function*() {
      return yield* use(yield* OfficialConnectorSource.OfficialConnectorSource, requests)
    }).pipe(Effect.provide(layer))
  })

const versionsOf = (offer: OfficialConnectorSource.Offer) => offer.connectors.map((official) => official.version)

describe("OfficialConnectorSource.offered", () => {
  it.live("offers the built connector until the signed list is read, then the newer listed one without fetching again", () =>
    withSource(new Map([[listUrl, envelope(list("0.7.3"))]]), (source, requests) =>
      Effect.gen(function*() {
        expect(versionsOf(yield* source.offered(false))).toEqual(["0.7.2"])
        expect(yield* Ref.get(requests)).toBe(0)
        const fresh = yield* source.offered(true)
        expect(versionsOf(fresh)).toEqual(["0.7.3"])
        expect(fresh.connectors[0]?.archive?.file).toBe("slack-0.7.3.tar.gz")
        expect(versionsOf(yield* source.offered(false))).toEqual(["0.7.3"])
        expect(yield* Ref.get(requests)).toBe(1)
      })))

  it.live("keeps the last good list and says why when a later read fails", () => {
    const served = new Map([[listUrl, envelope(list("0.7.3"))]])
    return withSource(served, (source) =>
      Effect.gen(function*() {
        yield* source.offered(true)
        served.set(listUrl, envelope(list("0.7.9")).replace(/.$/u, "x}"))
        const failed = yield* source.offered(true)
        expect(versionsOf(failed)).toEqual(["0.7.3"])
        expect(failed.unreachable).toBeDefined()
        served.delete(listUrl)
        const missing = yield* source.offered(true)
        expect(versionsOf(missing)).toEqual(["0.7.3"])
        expect(missing.unreachable).toContain("not found")
      }))
  })

  it.live("ignores a list whose signature does not verify", () =>
    withSource(new Map([[listUrl, envelope(list("0.7.3")).replace("slack-0.7.3", "slack-0.7.4")]]), (source) =>
      Effect.gen(function*() {
        const offer = yield* source.offered(true)
        expect(versionsOf(offer)).toEqual(["0.7.2"])
        expect(offer.unreachable).toContain("does not verify")
      })))

  it.live("reads the list from the owner-chosen folder instead of the network", () =>
    Effect.gen(function*() {
      const folder = yield* Effect.promise(() => Fs.mkdtemp(Path.join(Os.tmpdir(), "official-offered-")))
      yield* Effect.promise(() => Fs.writeFile(Path.join(folder, "official-connectors.json"), list("0.7.5")))
      return yield* withSource(new Map(), (source, requests) =>
        Effect.gen(function*() {
          expect(versionsOf(yield* source.offered(true))).toEqual(["0.7.5"])
          expect(yield* Ref.get(requests)).toBe(0)
        }), folder)
    }))
})
