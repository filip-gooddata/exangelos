import { Context, Schema } from "effect"
import type { Effect } from "effect"
import type { Event, Ids, Session, Wake } from "@exangelos/domain"

export class DeliveryFailed extends Schema.TaggedError<DeliveryFailed>()("DeliveryFailed", {
  reason: Schema.String
}) {
  override get message(): string {
    return this.reason
  }
}

/** T3 reports no thread under any of the ids tried in this attempt. */
export class ThreadMissing extends Schema.TaggedError<ThreadMissing>()("ThreadMissing", {
  reason: Schema.String
}) {
  override get message(): string {
    return this.reason
  }
}

/** The target will never take a wake again, such as a workflow run that has ended or was deleted. */
export class TargetGone extends Schema.TaggedError<TargetGone>()("TargetGone", {
  reason: Schema.String
}) {
  override get message(): string {
    return this.reason
  }
}

/** What the daemon knows about the wake beyond its text: its id and the full pending events. */
export interface Delivery {
  readonly wake: Ids.WakeId
  readonly events: ReadonlyArray<Event.Event>
}

export class WakeTarget extends Context.Service<WakeTarget, {
  /**
   * Renders the wake and hands it to the target through its harness. Fails with TargetGone only when
   * the target says it is gone for good. ThreadMissing is evidence for one attempt; DeliveryFailed
   * is retried and carries no evidence that the thread is missing.
   */
  readonly deliver: (
    target: Session.Target,
    content: Wake.WakeContent,
    delivery?: Delivery
  ) => Effect.Effect<void, DeliveryFailed | ThreadMissing | TargetGone>
}>()("@exangelos/application/WakeTarget") {}
