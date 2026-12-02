import { describe, it } from "@effect/vitest"
import { Effect, Result } from "effect"
import { Scene } from "foldkit/test"
import { PanelState } from "../src/state/Panel.ts"
import { initial, makeUpdate } from "../src/view/Model.ts"
import { view } from "../src/view/PanelView.ts"
import * as Fixtures from "./fixtures.ts"

const update = makeUpdate(() => Effect.void)
const settings = initial(Fixtures.quiet, Fixtures.now, { _tag: "Settings" })
const info = Scene.label("Daemon details")
const card = Scene.selector("#settings-daemon-details")
const save = Scene.selector("footer button.button-primary")
const lifetime = Scene.label("Subscription lifetime")

describe("tray settings", () => {
  it("opens and closes the daemon version and launch method from the info button", () => {
    Scene.scene(
      { update, view },
      Scene.given(settings),
      Scene.expect(info).toHaveAttr("aria-expanded", "false"),
      Scene.expect(card).toHaveAttr("aria-hidden", "true"),
      Scene.click(info),
      Scene.expect(info).toHaveAttr("aria-expanded", "true"),
      Scene.expect(card).toContainText("0.1.0"),
      Scene.expect(card).toContainText(/launchd/),
      Scene.click(info),
      Scene.expect(card).toHaveAttr("aria-hidden", "true")
    )
  })

  it("shows the socket diagnostic when the daemon is offline", () => {
    const message = "no socket at /tmp/exangelos/daemon.sock"
    const state = PanelState.DaemonNotRunning({ message })
    Scene.scene(
      { update, view },
      Scene.given(initial(state, Fixtures.now, { _tag: "Settings" })),
      Scene.expect(Scene.text("The daemon is not running.")).toExist(),
      Scene.expect(save).toBeAbsent(),
      Scene.expect(Scene.text("Quit Exangelos")).toExist(),
      Scene.click(info),
      Scene.expect(card).toContainText(message)
    )
  })

  it("keeps an invalid limit in its field and disables Save until it is corrected", () => {
    Scene.scene(
      { update, view },
      Scene.given(settings),
      Scene.expect(save).toBeDisabled(),
      Scene.type(lifetime, "1.5"),
      Scene.expect(lifetime).toHaveAttr("aria-invalid", "true"),
      Scene.expect(Scene.text("Enter a whole number above zero.")).toExist(),
      Scene.expect(save).toBeDisabled(),
      Scene.type(lifetime, "37"),
      Scene.expect(lifetime).toHaveAttr("aria-invalid", "false"),
      Scene.expect(Scene.text("Enter a whole number above zero.")).toBeAbsent(),
      Scene.expect(save).toBeEnabled(),
      Scene.Command.expectNone()
    )
  })

  it("shows a single diagnostic when both daemon and settings reads time out", () => {
    if (Fixtures.quiet._tag !== "Ready") throw new Error("Expected a ready fixture")
    const state = PanelState.Ready({
      ...Fixtures.quiet,
      status: Result.fail("ServiceStatus: the call timed out after 5 seconds"),
      settings: Result.fail("GetSettings: the call timed out after 5 seconds")
    })
    Scene.scene(
      { update, view },
      Scene.given(initial(state, Fixtures.now, { _tag: "Settings" })),
      Scene.expect(Scene.text("Running")).toExist(),
      Scene.expect(info).toBeAbsent(),
      Scene.expect(Scene.text("Could not load settings and daemon details.")).toExist(),
      Scene.expect(save).toBeAbsent()
    )
  })
})
