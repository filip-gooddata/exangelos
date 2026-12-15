import { Schema } from "effect"
import { Catalogue } from "./Catalogue.ts"
import { ConnectorName } from "./Ids.ts"
import { Actor } from "./Session.ts"

export const Origin = Schema.TaggedUnion({
  Official: { version: Schema.String },
  ArchiveFile: { path: Schema.String },
  HttpsLink: { url: Schema.String },
  Directory: { path: Schema.String },
  GitRepository: { url: Schema.String, ref: Schema.String },
  DevLink: { path: Schema.String }
})
export type Origin = typeof Origin.Type

export const Trust = Schema.Literals(["inert", "enabled", "dev"])
export type Trust = typeof Trust.Type

export const Configuration = Schema.TaggedUnion({
  Missing: {},
  Set: {},
  Rejected: {
    reason: Schema.String,
    retryable: Schema.optionalKey(Schema.Boolean),
    retryAfterSeconds: Schema.optionalKey(Schema.Finite)
  }
})
export type Configuration = typeof Configuration.Type

export const ProcessState = Schema.Literals(["stopped", "running", "restarting", "failing"])
export type ProcessState = typeof ProcessState.Type

export const Connector = Schema.Struct({
  name: ConnectorName,
  version: Schema.String,
  origin: Origin,
  digest: Schema.String,
  trust: Trust,
  catalogue: Schema.optionalKey(Catalogue),
  configuration: Configuration,
  configuredBy: Schema.optionalKey(Actor),
  process: ProcessState,
  unavailableSince: Schema.optionalKey(Schema.DateTimeUtc)
})
export type Connector = typeof Connector.Type

export const ObservationCategory = Schema.Literals(["unavailable", "unreadable", "invalid-data", "scope-changed"])
export type ObservationCategory = typeof ObservationCategory.Type

/**
 * That a subscription's source cannot be read right now while its connector runs: the category the
 * connector reported and when the failures began. Safe for lists and status. Kept in memory; never stored.
 */
export const ObservationOutage = Schema.Struct({
  category: ObservationCategory,
  since: Schema.DateTimeUtc
})
export type ObservationOutage = typeof ObservationOutage.Type

/**
 * An outage with the connector's free-form reason, configured secrets replaced and cut to a bounded
 * length. Only the subscription's own view (show) and its wakes carry the reason, never logs or lists.
 */
export const ObservationFailure = Schema.Struct({
  ...ObservationOutage.fields,
  reason: Schema.String
})
export type ObservationFailure = typeof ObservationFailure.Type

/** A connector's logo: the bytes of its manifest icon, base64-encoded. */
export const Icon = Schema.Struct({
  mediaType: Schema.Literals(["image/svg+xml", "image/png"]),
  data: Schema.String
})
export type Icon = typeof Icon.Type

export const Status = Schema.Struct({
  ...Connector.fields,
  icon: Schema.optionalKey(Icon),
  observation: Schema.optionalKey(Schema.Struct({
    affectedWatches: Schema.Int,
    categories: Schema.Array(ObservationCategory)
  }))
})
export type Status = typeof Status.Type

export const UpdateReport = Schema.Struct({
  updated: Schema.Array(Schema.Struct({ name: ConnectorName, from: Schema.String, to: Schema.String })),
  failed: Schema.Array(Schema.Struct({ name: ConnectorName, reason: Schema.String })),
  unreachable: Schema.optionalKey(Schema.String)
})
export type UpdateReport = typeof UpdateReport.Type
