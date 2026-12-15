import { Context, Schema } from "effect"
import type { Effect, Option } from "effect"
import { Catalogue, type Connector, Ids, type Refusal, Session } from "@exangelos/domain"
import type { OfficialFetchFailed } from "../ports/OfficialConnectorSource.ts"

export const Described = Schema.Struct({
  catalogue: Catalogue.Catalogue,
  parameters: Catalogue.Parameters,
  subject: Schema.NonEmptyString,
  threadRootId: Schema.optionalKey(Schema.NonEmptyString),
  label: Schema.String
})
export type Described = typeof Described.Type

export class ConnectorNotFound extends Schema.TaggedError<ConnectorNotFound>()("ConnectorNotFound", {
  connector: Ids.ConnectorName
}) {}

/** What the connector half offers the subscription half. */
export class ConnectorAccess extends Context.Service<ConnectorAccess, {
  /**
   * Makes the connector ready, fetching an official connector on first use and starting it, then asks
   * it to validate and normalise the parameters and name the subject. A fetch records the actor.
   * A connector with a `ConnectorRules.problem` fails as unavailable. Once the connector is ready, `main`
   * joins the parameters under `catalogue.parameters.main` through `Subscribe.withMain`, so a main
   * given both ways with different values fails as ParametersInvalid, as does a Describe refusal.
   */
  readonly describe: (
    actor: Session.Actor,
    connector: Ids.ConnectorName,
    request: { readonly parameters: Catalogue.Parameters; readonly main: Option.Option<string> }
  ) => Effect.Effect<
    Described,
    ConnectorNotFound | Refusal.ConnectorUnavailable | Refusal.ParametersInvalid | OfficialFetchFailed
  >
  /**
   * Runs the subscription's Watch stream from its stored cursor while `Lifecycle.isWatched` holds,
   * handing each item to SubscriptionIntake.ingest. Watching an already watched subscription does
   * nothing.
   */
  readonly watch: (subscription: Ids.SubscriptionId) => Effect.Effect<void>
  /** Stops the subscription's Watch stream. Its cursor stays stored. */
  readonly unwatch: (subscription: Ids.SubscriptionId) => Effect.Effect<void>
  /**
   * Stops the subscription's Watch stream, waits until it has stopped, then opens it again from the
   * stored cursor with the stored parameters and event types, as `watch` would. Stopping waits for
   * an item being ingested, so never call it while holding the subscription's lock.
   */
  readonly rewatch: (subscription: Ids.SubscriptionId) => Effect.Effect<void>
  readonly watchLabel: (id: Ids.SubscriptionId, stored: string) => Effect.Effect<Pick<Described, "label" | "threadRootId"> | undefined>
  /**
   * Why the subscription's Watch stream keeps failing while its connector runs, from the first
   * failure until an item arrives again or the stream stops. None while it is healthy or unwatched.
   */
  readonly observation: (subscription: Ids.SubscriptionId) => Effect.Effect<Option.Option<Connector.ObservationFailure>>
  /** Whether the subscription's open Watch stream delivered an item with no failure since: proof it reads again. */
  readonly reading: (subscription: Ids.SubscriptionId) => Effect.Effect<boolean>
  /**
   * Reads the signed list of official connectors again now and refreshes the named installed official
   * connector, or every installed one, to the version it offers, whatever an earlier failure held back. A
   * connector that is up to date is left out of the report; one that could not be refreshed keeps its
   * installed copy and is reported with the reason. `unreachable` says why the list could not be read.
   * Fails as not found when the named connector is not installed.
   */
  readonly update: (name: Option.Option<Ids.ConnectorName>) => Effect.Effect<Connector.UpdateReport, ConnectorNotFound>
}>()("@exangelos/application/ConnectorAccess") {}
