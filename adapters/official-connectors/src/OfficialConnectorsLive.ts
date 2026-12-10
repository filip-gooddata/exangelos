import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import * as Url from "node:url"
import { Cause, Effect, Layer, Option, Ref, Schema, Semaphore } from "effect"
import { HttpClient } from "effect/http"
import { OfficialConnectorSource, ConnectorImportSource, SettingsStore } from "@exangelos/application"
import { download, NamedImport } from "@exangelos/connector-import"
import { Redact } from "@exangelos/logging"
import * as Catalog from "./Catalog.ts"
import { merge } from "./Offers.ts"

/** The release file of an official connector: a gzip tar with `connector.json` at its root. */
const safeUrl = (link: string) => {
  const url = URL.canParse(link) ? new URL(link) : undefined
  return url !== undefined && (url.protocol === "https:" || url.protocol === "http:") ? url.origin + url.pathname : "[url]"
}

export const archiveName = (official: OfficialConnectorSource.Official) =>
  official.archive?.file ?? `${official.name}-${official.version}.tar.gz`

export const listFileName = "official-connectors.json"

/**
 * Official connectors from the local folder the `officialConnectorFolder` setting names, or else from the
 * release files under the address their entry names, or `releaseUrl` for those built with this binary.
 * Either way the archive goes through the import port, so it gets the same checks as any other archive. A
 * `file://` release address reads the release files from that folder. A binary built without a release
 * address fetches only from the setting's folder. The signed list at `listUrl` is read with `keys`;
 * without either, only the connectors built with this binary are offered.
 */
export const layer = (options: {
  readonly known: ReadonlyArray<OfficialConnectorSource.Official>
  readonly releaseUrl: string | undefined
  readonly listUrl?: string | undefined
  readonly keys?: ReadonlyArray<Catalog.TrustedKey>
  readonly protocols: ReadonlyArray<number>
}) =>
  Layer.effect(
    OfficialConnectorSource.OfficialConnectorSource,
    Effect.gen(function*() {
      const settings = yield* SettingsStore.SettingsStore
      const imports = yield* NamedImport

      const inFolder = (folder: string, file: string) => {
        const path = Path.join(folder, file)
        return Effect.tryPromise({
          try: () => Fs.access(path),
          catch: () => `${file} is not in ${folder}`
        }).pipe(Effect.as<ConnectorImportSource.Source>({ _tag: "ArchiveFile", path }))
      }

      const http = yield* HttpClient.HttpClient
      const keys = options.keys ?? []
      const lastGood = yield* Ref.make<Option.Option<Catalog.Payload>>(Option.none())
      const reading = yield* Semaphore.make(1)

      const readSigned = (url: string) =>
        Effect.gen(function*() {
          const directory = yield* Effect.acquireRelease(
            Effect.promise(() => Fs.mkdtemp(Path.join(Os.tmpdir(), "exangelos-list-"))),
            (made) => Effect.promise(() => Fs.rm(made, { recursive: true, force: true }))
          )
          const file = Path.join(directory, listFileName)
          yield* Effect.mapError(
            Effect.provideService(download(url, file, Catalog.maxBytes), HttpClient.HttpClient, http),
            (refused) => refused.reason
          )
          const text = yield* Effect.tryPromise({ try: () => Fs.readFile(file, "utf8"), catch: () => "the signed list could not be read back" })
          return yield* Catalog.open(text, keys)
        }).pipe(Effect.scoped)

      const readFromFolder = (folder: string) =>
        Effect.tryPromise({ try: () => Fs.readFile(Path.join(folder, listFileName), "utf8"), catch: () => undefined }).pipe(
          Effect.option,
          Effect.flatMap(Option.match({
            onNone: () => Effect.succeed<Option.Option<Catalog.Payload>>(Option.none()),
            onSome: (text) => Effect.map(Catalog.openUnsigned(text), Option.some)
          }))
        )

      const offered = (fresh: boolean): Effect.Effect<OfficialConnectorSource.Offer> =>
        reading.withPermit(Effect.gen(function*() {
          const folder = yield* Effect.map(settings.read, (current) => current.officialConnectorFolder).pipe(
            Effect.orElseSucceed(() => undefined)
          )
          const offer = (list: Option.Option<Catalog.Payload>, unreachable?: string): OfficialConnectorSource.Offer => ({
            connectors: merge(options.known, list, options.protocols),
            ...(unreachable === undefined ? {} : { unreachable })
          })
          if (folder !== undefined) {
            return yield* readFromFolder(folder).pipe(
              Effect.match({ onFailure: (reason) => offer(Option.none(), `${listFileName} in ${folder}: ${reason}`), onSuccess: (list) => offer(list) })
            )
          }
          if (options.listUrl === undefined || keys.length === 0) return offer(Option.none())
          const cached = yield* Ref.get(lastGood)
          if (!fresh) return offer(cached)
          return yield* readSigned(options.listUrl).pipe(
            Effect.matchEffect({
              onFailure: (reason) =>
                Effect.logWarning("official connector list not read", Cause.fail(Redact.sanitise(reason))).pipe(
                  Effect.as(offer(cached, Redact.sanitise(reason)))
                ),
              onSuccess: (payload) =>
                Effect.logDebug("official connector list read").pipe(
                  Effect.annotateLogs({ release: payload.release, connectors: payload.connectors.length }),
                  Effect.andThen(Ref.set(lastGood, Option.some(payload))),
                  Effect.as(offer(Option.some(payload)))
                )
            })
          )
        }))

      const source = (official: OfficialConnectorSource.Official, folder: string | undefined) => {
        const file = archiveName(official)
        const releaseUrl = official.archive?.base ?? options.releaseUrl
        if (folder !== undefined) return inFolder(folder, file)
        if (releaseUrl === undefined) {
          return Effect.fail(`this binary names no release address; point the officialConnectorFolder setting at a folder holding ${file}`)
        }
        if (releaseUrl.startsWith("file:")) {
          return Effect.try({
            try: () => Url.fileURLToPath(releaseUrl),
            catch: () => `the release address ${releaseUrl} is not a usable file URL`
          }).pipe(Effect.flatMap((released) => inFolder(released, file)))
        }
        return Effect.succeed<ConnectorImportSource.Source>({ _tag: "HttpsLink", url: `${releaseUrl.replace(/\/$/, "")}/${file}` })
      }

      const failedAt = (stage: string) => <A, R>(effect: Effect.Effect<A, string, R>) =>
        Effect.tapError(effect, (reason) =>
          Effect.logWarning(
            "official connector fetch failed",
            Cause.fail(`OfficialFetchFailed at ${stage}: ${Redact.sanitise(reason)}`)
          ).pipe(
            Effect.annotateLogs({ event: stage })
          ))

      const failedFor = (official: OfficialConnectorSource.Official) => (reason: string) =>
        new OfficialConnectorSource.OfficialFetchFailed({ connector: official.name, reason })

      const fetchWith = <A>(
        official: OfficialConnectorSource.Official,
        bring: (from: ConnectorImportSource.Source) => Effect.Effect<A, ConnectorImportSource.ImportFailed>
      ) =>
        Effect.gen(function*() {
          const current = yield* Effect.mapError(settings.read, (unreadable) => unreadable.reason).pipe(failedAt("settings"))
          const from = yield* source(official, current.officialConnectorFolder).pipe(failedAt("source"))
          yield* Effect.logInfo("official connector source chosen").pipe(
            Effect.annotateLogs({ source: from._tag, target: "path" in from ? from.path : safeUrl(from.url) })
          )
          const placed = yield* Effect.mapError(bring(from), (failed) => failed.reason).pipe(failedAt("import"))
          yield* Effect.logInfo("official connector fetched")
          return placed
        }).pipe(
          Effect.mapError(failedFor(official)),
          Effect.annotateLogs({ connector: official.name, version: official.version })
        )

      const fetch = (official: OfficialConnectorSource.Official) =>
        fetchWith(official, (from) => imports.place(from, official.name))

      const replace = (official: OfficialConnectorSource.Official, earlier: OfficialConnectorSource.Earlier) =>
        fetchWith(official, (from) => imports.replace(from, official.name, official.digest, JSON.stringify(earlier)))

      const restore = (official: OfficialConnectorSource.Official) =>
        Effect.mapError(imports.restore(official.name), (failed) => failedFor(official)(failed.reason))

      const discard = (official: OfficialConnectorSource.Official) =>
        Effect.mapError(imports.discard(official.name), (failed) => failedFor(official)(failed.reason))

      const decodeEarlier = Schema.decodeUnknownOption(Schema.fromJsonString(OfficialConnectorSource.Earlier))
      const kept = (official: OfficialConnectorSource.Official) =>
        imports.kept(official.name).pipe(
          Effect.mapError((failed) => failedFor(official)(failed.reason)),
          Effect.flatMap(Option.match({
            onNone: () => Effect.succeedNone,
            onSome: (note) =>
              Option.match(decodeEarlier(note), {
                onNone: () => Effect.fail(failedFor(official)("the note kept with the earlier copy is unreadable")),
                onSome: Effect.succeedSome
              })
          }))
        )

      return { offered, fetch, replace, restore, discard, kept }
    })
  )
