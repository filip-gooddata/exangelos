import { describe, it } from "@effect/vitest"
import { Ids } from "@exangelos/domain"
import { Effect, Result } from "effect"
import { Scene } from "foldkit/test"
import { PanelState, Request } from "../src/state/Panel.ts"
import { initial, makeUpdate, Message } from "../src/view/Model.ts"
import { view } from "../src/view/PanelView.ts"
import * as Fixtures from "./fixtures.ts"

const update = makeUpdate(() => Effect.void)
const checkoutId = Ids.SubscriptionId.make("sub_7f3k")
const checkout = initial(Fixtures.quiet, Fixtures.now, { _tag: "Subscription", id: checkoutId })
const fourth = Scene.label("build and e2e failed Select through #4")
const fifth = Scene.label("alice requested changes Select through #5")

describe("subscription detail", () => {
  it("shows stops oldest first and toggles an explicit acknowledgement range", () => {
    Scene.scene(
      { update, view },
      Scene.given(checkout),
      Scene.expect(Scene.selector(".detail-event-list")).toHaveText(/#4[\s\S]+#5/),
      Scene.expect(Scene.text(/Acknowledge through #/)).toBeAbsent(),
      Scene.click(fifth),
      Scene.expect(fourth).toHaveAttr("aria-pressed", "true"),
      Scene.expect(fifth).toHaveAttr("aria-pressed", "true"),
      Scene.expect(Scene.text("Acknowledge through #5")).toExist(),
      Scene.click(fifth),
      Scene.expect(fourth).toHaveAttr("aria-pressed", "false"),
      Scene.expect(fifth).toHaveAttr("aria-pressed", "false"),
      Scene.expect(Scene.text(/Acknowledge through #/)).toBeAbsent(),
      Scene.Command.expectNone()
    )
  })

  it("allows acknowledgement through the backlog boundary without event records", () => {
    if (Fixtures.quiet._tag !== "Ready") throw new Error("Expected a ready fixture")
    const id = Ids.SubscriptionId.make("sub_c8ta")
    const state = PanelState.Ready({ ...Fixtures.quiet, details: Result.fail("Show: request timed out") })
    const request = Request.Ack({ id, through: 20 })
    Scene.scene(
      { update, view },
      Scene.given(initial(state, Fixtures.now, { _tag: "Subscription", id })),
      Scene.expect(Scene.text("Its events and wakes have not loaded yet.")).toExist(),
      Scene.click(Scene.label("Event details unavailable. Select through #20")),
      Scene.click(Scene.text("Acknowledge through #20")),
      Scene.expect(Scene.label("Event details unavailable. Select through #20")).toBeDisabled(),
      Scene.Command.resolve(
        { name: "Perform", args: { request }, effect: Effect.succeed(Message.Performed({ request })) },
        Message.Performed({ request })
      ),
      Scene.expect(Scene.text(/Acknowledge through #/)).toBeAbsent()
    )
  })

  it("confirms cancellation in the footer and keeps the selected subscription when dismissed", () => {
    Scene.scene(
      { update, view },
      Scene.given(checkout),
      Scene.click(Scene.text("Cancel")),
      Scene.expect(Scene.selector("footer [role='alertdialog']")).toExist(),
      Scene.expect(Scene.text("Cancel this subscription?")).toExist(),
      Scene.click(Scene.text("Keep")),
      Scene.expect(Scene.selector("footer [role='alertdialog']")).toBeAbsent(),
      Scene.expect(Scene.text("Pause")).toExist(),
      Scene.Command.expectNone()
    )
  })
})
