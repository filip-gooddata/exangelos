import { Context, Schema } from "effect"
import type { Effect, Option } from "effect"
import { Ids } from "@exangelos/domain"

export const Archive = Schema.Struct({ base: Schema.String, file: Schema.String })

export const Official = Schema.Struct({
  name: Ids.ConnectorName,
  version: Schema.NonEmptyString,
  digest: Schema.String,
  archive: Schema.optionalKey(Archive)
})
export type Official = typeof Official.Type

export const Offer = Schema.Struct({
  connectors: Schema.Array(Official),
  unreachable: Schema.optionalKey(Schema.String)
})
export type Offer = typeof Offer.Type

/**
 * What an official record said was installed before a replace, kept with it so a rollback can be finished
 * later: the manifest version and digest of the files, and the release the record took them from.
 */
export const Earlier = Schema.Struct({ version: Schema.String, digest: Schema.String, release: Schema.String })
export type Earlier = typeof Earlier.Type

export class OfficialFetchFailed extends Schema.TaggedError<OfficialFetchFailed>()("OfficialFetchFailed", {
  connector: Ids.ConnectorName,
  reason: Schema.String
}) {}

export class OfficialConnectorSource extends Context.Service<OfficialConnectorSource, {
  /**
   * The official connectors this daemon may install now: those built with this binary, replaced by the
   * entry of the signed list when that names a newer version this daemon can run, plus any official
   * connector only the list names. Each digest is the sha256 of the connector's files as
   * ConnectorDirectory.read computes it, so it also catches files changed after the fetch. With `fresh`
   * the signed list is read again, otherwise only the last one read is used and nothing is fetched. A list
   * that cannot be read or verified is skipped and named in `unreachable`; the last good list and the
   * connectors built with this binary stay on offer.
   */
  readonly offered: (fresh: boolean) => Effect.Effect<Offer>
  /**
   * Downloads the connector's archive from the release files its entry names, or copies it from the
   * local folder the settings name, unpacks it into the connector directory and returns its directory.
   * It does not check the digest.
   */
  readonly fetch: (official: Official) => Effect.Effect<string, OfficialFetchFailed>
  /**
   * Fetches the connector like `fetch`, but moves it over the installed copy only when its digest is the
   * one its entry names. It keeps the earlier copy, and `earlier`, until `discard`, and refuses while
   * an earlier replace is not discarded. A failure leaves the installed copy as it was. `beforeSwap` runs
   * after the download and the digest check, just before the installed copy is moved aside, and never runs
   * when the fetch or the check fails.
   */
  readonly replace: (
    official: Official,
    earlier: Earlier,
    beforeSwap?: Effect.Effect<void>
  ) => Effect.Effect<string, OfficialFetchFailed>
  /** Puts back the copy `replace` kept, or removes the new one when none was installed; repeating it does nothing. */
  readonly restore: (official: Official) => Effect.Effect<void, OfficialFetchFailed>
  /** Retires what `replace` kept, copy and `earlier` together, then deletes it; fails if it stays pending. */
  readonly discard: (official: Official) => Effect.Effect<void, OfficialFetchFailed>
  /** The `earlier` of a replace not yet discarded. */
  readonly kept: (official: Official) => Effect.Effect<Option.Option<Earlier>, OfficialFetchFailed>
}>()("@exangelos/application/OfficialConnectorSource") {}
