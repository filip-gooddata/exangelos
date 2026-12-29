import { Context, Schema } from "effect"
import type { Effect, Option, Scope, Stream } from "effect"
import { Catalogue, Connector, Event, Ids } from "@exangelos/domain"

export const Entry = Schema.TaggedUnion({
  Bundle: { path: Schema.String },
  Native: { path: Schema.String }
})
export type Entry = typeof Entry.Type

export const Launch = Schema.Struct({
  name: Ids.ConnectorName,
  directory: Schema.String,
  entry: Entry,
  dev: Schema.Boolean
})
export type Launch = typeof Launch.Type

export const ConfigureAnswer = Schema.TaggedUnion({
  Accepted: {},
  Rejected: {
    reason: Schema.String,
    retryable: Schema.optionalKey(Schema.Boolean),
    retryAfterSeconds: Schema.optionalKey(Schema.Finite)
  }
})
export type ConfigureAnswer = typeof ConfigureAnswer.Type

export const DescribeAnswer = Schema.TaggedUnion({
  Described: { parameters: Catalogue.Parameters, subject: Schema.NonEmptyString, label: Schema.String, threadRootId: Schema.optionalKey(Schema.NonEmptyString) },
  Invalid: { reason: Schema.String }
})
export type DescribeAnswer = typeof DescribeAnswer.Type

export const WatchRequest = Schema.Struct({
  parameters: Catalogue.Parameters,
  eventTypes: Schema.Array(Ids.EventType),
  cursor: Schema.optionalKey(Schema.String),
  wakeWindow: Schema.DurationFromMillis,
  /** Tells the connector this daemon reads Pending items. */
  acceptsPending: Schema.optionalKey(Schema.Boolean),
  /** Tells the connector this daemon reads Renamed items. */
  acceptsRenamed: Schema.optionalKey(Schema.Boolean),
  /** When the subscription was created. */
  createdAt: Schema.optionalKey(Schema.DateTimeUtc),
  /** The wake target is a T3 workflow run. */
  workflowTarget: Schema.optionalKey(Schema.Literal(true))
})
export type WatchRequest = typeof WatchRequest.Type

export class ConnectorStartFailed extends Schema.TaggedError<ConnectorStartFailed>()("ConnectorStartFailed", {
  connector: Ids.ConnectorName,
  reason: Schema.String
}) {}

export class IncompatibleProtocol extends Schema.TaggedError<IncompatibleProtocol>()("IncompatibleProtocol", {
  connector: Ids.ConnectorName,
  version: Schema.Int,
  supported: Schema.Array(Schema.Int)
}) {}

export class ConnectorCrashed extends Schema.TaggedError<ConnectorCrashed>()("ConnectorCrashed", {
  connector: Ids.ConnectorName,
  reason: Schema.String
}) {}

export class CredentialsRejected extends Schema.TaggedError<CredentialsRejected>()("CredentialsRejected", {
  connector: Ids.ConnectorName,
  reason: Schema.String
}) {}

export class SourceFailed extends Schema.TaggedError<SourceFailed>()("SourceFailed", {
  connector: Ids.ConnectorName,
  reason: Schema.String,
  category: Schema.optionalKey(Connector.ObservationCategory)
}) {}

export interface ConnectorProcess {
  readonly catalogue: Catalogue.Catalogue
  readonly configure: (values: Catalogue.ConfigurationValues) => Effect.Effect<ConfigureAnswer, ConnectorCrashed>
  readonly describe: (parameters: Catalogue.Parameters) => Effect.Effect<DescribeAnswer, ConnectorCrashed>
  readonly watch: (
    request: WatchRequest
  ) => Stream.Stream<Event.WatchItem, ConnectorCrashed | CredentialsRejected | SourceFailed>
  /**
   * The logo the connector serves, once it passes the size and type checks. None when it serves none, its
   * logo fails the checks, or it predates the Icon method.
   */
  readonly icon: Effect.Effect<Option.Option<Connector.Icon>, ConnectorCrashed>
  readonly exited: Effect.Effect<ConnectorCrashed>
}

export class ConnectorRuntime extends Context.Service<ConnectorRuntime, {
  readonly start: (
    launch: Launch
  ) => Effect.Effect<ConnectorProcess, ConnectorStartFailed | IncompatibleProtocol, Scope.Scope>
}>()("@exangelos/application/ConnectorRuntime") {}
