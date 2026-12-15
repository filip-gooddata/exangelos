import { DateTime, Effect, Equal, Option } from "effect"
import { Subscribe } from "@exangelos/domain"
import type { Catalogue, Ids, Session, Subscription } from "@exangelos/domain"
import { SubscriptionRepository } from "../../ports/SubscriptionRepository.ts"
import { ConnectorAccess } from "../../seam/ConnectorAccess.ts"
import { currentLimits } from "../Limits.ts"
import { load, locked, record } from "./shared.ts"

export interface UpdateRequest {
  readonly id: Ids.SubscriptionId
  readonly intent?: string
  readonly eventTypes?: ReadonlyArray<Ids.EventType>
  readonly maxEvents?: number
  readonly until?: DateTime.Utc
  readonly parameters?: Catalogue.Parameters
  readonly outageWakes?: boolean
}

const selectionChanged = (before: Subscription.Subscription, after: Subscription.Subscription) =>
  before.state._tag === "Active" && after.state._tag === "Active" &&
  !(Equal.equals(before.parameters, after.parameters) && Equal.equals(before.eventTypes, after.eventTypes))

/**
 * Changes what a subscription selects or how long it runs; the connector must still name the same
 * subject. An active subscription whose selection changed gets its Watch stream reopened once the
 * lock is released.
 */
export const update = (actor: Session.Actor, request: UpdateRequest) =>
  Effect.gen(function*() {
    const { before, after } = yield* change(actor, request)
    if (selectionChanged(before, after)) yield* (yield* ConnectorAccess).rewatch(after.id)
    return after
  })

const change = (actor: Session.Actor, request: UpdateRequest) =>
  locked(request.id, Effect.gen(function*() {
    const subscription = yield* load(request.id)
    const described = yield* (yield* ConnectorAccess).describe(
      actor,
      subscription.connector,
      { parameters: request.parameters ?? subscription.parameters, main: Option.none() }
    )
    const conversation = subscription.connector === "teams" || subscription.connector === "slack"
    const changes = yield* (yield* SubscriptionRepository).changes(subscription.id)
    const lastStart = changes.findLast((change) =>
      change.kind === "create" || change.kind === "resume" || change.kind === "renew"
    )?.at ?? subscription.createdAt
    const step = yield* Effect.fromResult(Subscribe.update(
      subscription,
      {
        ...(request.intent === undefined ? {} : { intent: request.intent }),
        ...(request.eventTypes === undefined ? {} : { eventTypes: request.eventTypes }),
        ...(request.maxEvents === undefined ? {} : { maxEvents: request.maxEvents }),
        ...(request.until === undefined ? {} : { until: request.until }),
        ...(request.outageWakes === undefined ? {} : { outageWakes: request.outageWakes }),
        ...(conversation || request.parameters !== undefined ? { label: described.label } : {}),
        ...(conversation && described.threadRootId !== undefined ? { threadRootId: described.threadRootId } : {}),
        ...(request.parameters === undefined ? {} : { parameters: described.parameters })
      },
      { reportedSubject: described.subject, lastStart, now: yield* DateTime.now, limits: yield* currentLimits }
    ))
    return { before: subscription, after: yield* record(actor, "update", Option.some(subscription), step) }
  }))
