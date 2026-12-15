import { Schema } from "effect"
import { Parameters } from "./Catalogue.ts"
import { AckedThrough, EventType, ConnectorName, SubscriptionId } from "./Ids.ts"
import { ObservationFailure, ObservationOutage } from "./Connector.ts"
import { Actor, Target } from "./Session.ts"

export const PauseReason = Schema.TaggedUnion({
  BacklogCount: { limit: Schema.Int },
  BacklogAge: { limit: Schema.DurationFromMillis },
  Actor: { actor: Actor }
})
export type PauseReason = typeof PauseReason.Type

export const EndReason = Schema.TaggedUnion({
  Connector: { reason: Schema.String },
  MaxEvents: {},
  /** The wake target can no longer take wakes, such as a workflow run that has ended. */
  TargetGone: { reason: Schema.String }
})
export type EndReason = typeof EndReason.Type

export const State = Schema.TaggedUnion({
  Active: {},
  Paused: { reason: PauseReason },
  Expired: {},
  Ended: { reason: EndReason },
  Cancelled: { actor: Actor }
})
export type State = typeof State.Type

export const Subscription = Schema.Struct({
  id: SubscriptionId,
  connector: ConnectorName,
  parameters: Parameters,
  subject: Schema.NonEmptyString,
  label: Schema.String,
  intent: Schema.NonEmptyString,
  eventTypes: Schema.optionalKey(Schema.NonEmptyArray(EventType)),
  wakeTarget: Schema.optionalKey(Target),
  createdAt: Schema.DateTimeUtc,
  expiresAt: Schema.DateTimeUtc,
  maxEvents: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  state: State,
  stateSince: Schema.DateTimeUtc,
  cursor: Schema.optionalKey(Schema.String),
  /**
   * Why the connector waits for the subject to appear, from its latest Pending item, scrubbed of secrets
   * and bounded. Absent once a Cursor or Event follows. Never logged.
   */
  waiting: Schema.optionalKey(Schema.String),
  /** The subject's current name, from the connector's latest Renamed item, while it differs from `subject`. */
  renamed: Schema.optionalKey(Schema.NonEmptyString),
  lastNumber: AckedThrough,
  ackedThrough: AckedThrough,
  eventAlerts: Schema.Boolean,
  /** Whether the session is woken when the subscription is suspended, starts failing or recovers. Absent means no. */
  outageWakes: Schema.optionalKey(Schema.Boolean)
})
export type Subscription = typeof Subscription.Type

export const wantsOutageWakes = (subscription: Subscription): boolean => subscription.outageWakes === true

/** The subject as people read it: its current name, followed by the one it was subscribed under once renamed. */
export const shownSubject = (subscription: { readonly subject: string; readonly renamed?: string | undefined }): string =>
  subscription.renamed === undefined || subscription.renamed === subscription.subject
    ? subscription.subject
    : `${subscription.renamed} (was ${subscription.subject})`

/** A subscription as list reports it: the stored record and, while its source keeps failing, since when. */
export const Listed = Schema.Struct({
  ...Subscription.fields,
  observation: Schema.optionalKey(ObservationOutage)
})
export type Listed = typeof Listed.Type

/** A subscription as show reports it: like Listed, with the failure's reason. */
export const Shown = Schema.Struct({
  ...Subscription.fields,
  observation: Schema.optionalKey(ObservationFailure)
})
export type Shown = typeof Shown.Type

export const ChangeKind = Schema.Literals(["create", "update", "ack", "pause", "resume", "renew", "retarget", "cancel", "eventAlerts"])
export type ChangeKind = typeof ChangeKind.Type

export const Change = Schema.Struct({
  subscription: SubscriptionId,
  kind: ChangeKind,
  actor: Actor,
  at: Schema.DateTimeUtc,
  detail: Schema.optionalKey(Schema.String)
})
export type Change = typeof Change.Type

const RevisionFields = Schema.toCodecJson(Schema.Struct({
  state: State,
  stateSince: Schema.DateTimeUtc,
  expiresAt: Schema.DateTimeUtc,
  wakeTarget: Schema.optionalKey(Target)
}))
const encodeRevisionFields = Schema.encodeSync(RevisionFields)

const fnv1a64 = (text: string): string => {
  let hash = 0xcbf29ce484222325n
  for (let index = 0; index < text.length; index++) {
    hash ^= BigInt(text.charCodeAt(index))
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return hash.toString(16).padStart(16, "0")
}

/**
 * An opaque tag of the subscription's lifecycle: it changes with its state, expiry or wake target, and not
 * with events or acks. A client sends it back with a control to say which version it acted on.
 */
export const revision = (subscription: Subscription): string => {
  const { state, stateSince, expiresAt, wakeTarget } = subscription
  const fields = encodeRevisionFields(wakeTarget === undefined
    ? { state, stateSince, expiresAt }
    : { state, stateSince, expiresAt, wakeTarget })
  return `r1-${fnv1a64(`${subscription.id}\n${JSON.stringify(fields)}`)}`
}

export type ControlAction = "pause" | "resume" | "cancel"

/** The lifecycle controls the daemon would accept for the subscription in its current state. */
export const controlActions = (subscription: Subscription): ReadonlyArray<ControlAction> => {
  switch (subscription.state._tag) {
    case "Active":
      return ["pause", "cancel"]
    case "Paused":
    case "Expired":
      return ["resume", "cancel"]
    case "Ended":
    case "Cancelled":
      return []
  }
}

/** Whether the subscription is already where the control would take it. */
export const controlReached = (subscription: Subscription, action: ControlAction): boolean =>
  subscription.state._tag === ({ pause: "Paused", resume: "Active", cancel: "Cancelled" } as const)[action]
