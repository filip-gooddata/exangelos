import { Schema } from "effect"
import { Ids } from "@exangelos/domain"

export class SubscriptionNotFound extends Schema.TaggedError<SubscriptionNotFound>()("SubscriptionNotFound", {
  id: Ids.SubscriptionId
}) {}

export class HumanRequired extends Schema.TaggedError<HumanRequired>()("HumanRequired", {
  subscription: Ids.SubscriptionId
}) {}

/** A checked control found the subscription retargeted or changed since the caller read it. */
export class ExpectationFailed extends Schema.TaggedError<ExpectationFailed>()("ExpectationFailed", {
  kind: Schema.Literals(["target", "revision"]),
  subscription: Ids.SubscriptionId
}) {}
