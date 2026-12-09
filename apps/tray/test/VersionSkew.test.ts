import { describe, expect, it } from "@effect/vitest"
import { Effect, Result } from "effect"
import { Scene } from "foldkit/test"
import type { ServiceStatus } from "../src/daemon/DaemonClient.ts"
import { PanelState } from "../src/state/Panel.ts"
import type { AppInfo } from "../src/host/Host.ts"
import { versionSkew } from "../src/view/Facts.ts"
import { initial, makeUpdate } from "../src/view/Model.ts"
import { view } from "../src/view/PanelView.ts"
import * as Fixtures from "./fixtures.ts"

const update = makeUpdate(() => Effect.void)
const notice = Scene.selector("#version-skew")
const footerVersion = Scene.selector("footer .version")

const withStatus = (status: ServiceStatus): PanelState => {
  if (Fixtures.quiet._tag !== "Ready") throw new Error("Expected a ready fixture")
  return PanelState.Ready({ ...Fixtures.quiet, status: Result.succeed(status) })
}

const mac = (version: string): AppInfo => ({ version, platform: "macos" })
const linux = (version: string): AppInfo => ({ version, platform: "linux" })

const daemon = (version: string, startMethod: ServiceStatus["startMethod"] = "launch-agent") =>
  withStatus({ version, startMethod })

describe("version skew", () => {
  it("compares versions by number, and only when both are known", () => {
    const status = (version: string): ServiceStatus => ({ version, startMethod: "homebrew" })
    expect(versionSkew(mac("0.1.63"), status("0.1.63"))).toBeNull()
    expect(versionSkew(null, status("0.1.63"))).toBeNull()
    expect(versionSkew(mac("0.1.59"), status("0.1.63"))).toMatchObject({ app: "0.1.59", daemon: "0.1.63", daemonBehind: false })
    expect(versionSkew(mac("0.1.9"), status("0.1.10"))).toMatchObject({ daemonBehind: false })
    expect(versionSkew(mac("0.1.63"), status("0.1.59"))).toMatchObject({ daemonBehind: true })
    expect(versionSkew(mac("0.1.10"), status("0.1.9"))).toMatchObject({ daemonBehind: true })
  })

  it("names both versions and the update command when the daemon is newer than the app", () => {
    Scene.scene(
      { update, view },
      Scene.given(initial(daemon("0.1.63"), Fixtures.now, undefined, mac("0.1.59"))),
      Scene.expect(notice).toExist(),
      Scene.expect(notice).toContainText("This app is 0.1.59 and the daemon is 0.1.63."),
      Scene.expect(notice).toContainText("brew upgrade --cask exangelos-app"),
      Scene.expect(notice).toContainText("right-click the tray icon")
    )
  })

  it("sends a Linux tray to its installer, since neither Homebrew nor the update menu applies", () => {
    Scene.scene(
      { update, view },
      Scene.given(initial(daemon("0.1.63"), Fixtures.now, undefined, linux("0.1.59"))),
      Scene.expect(notice).toContainText("This app is 0.1.59 and the daemon is 0.1.63."),
      Scene.expect(notice).toContainText("Update the tray package with the installer you used"),
      Scene.expect(notice).not.toContainText("brew"),
      Scene.expect(notice).not.toContainText("right-click"),
      Scene.expect(Scene.selector("#version-skew .command")).toBeAbsent()
    )
  })

  it("keeps the raw load errors under the notice that explains them", () => {
    if (Fixtures.quiet._tag !== "Ready") throw new Error("Expected a ready fixture")
    const state = PanelState.Ready({
      ...Fixtures.quiet,
      subscriptions: Result.fail("List: Expected \"t3\" | \"claude-code\" | \"codex\" at [\"value\"][301][\"wakeTarget\"][\"harness\"]"),
      status: Result.succeed({ version: "0.1.63", startMethod: "launch-agent" })
    })
    Scene.scene(
      { update, view },
      Scene.given(initial(state, Fixtures.now, undefined, mac("0.1.59"))),
      Scene.expect(notice).toContainText("brew upgrade --cask exangelos-app"),
      Scene.expect(Scene.selector(".home-warning")).toContainText("Could not load subscriptions: List: Expected")
    )
  })

  it("shows no notice when the app and the daemon run the same version, or the app's version is unknown", () => {
    Scene.scene(
      { update, view },
      Scene.given(initial(daemon("0.1.63"), Fixtures.now, undefined, mac("0.1.63"))),
      Scene.expect(notice).toBeAbsent()
    )
    Scene.scene(
      { update, view },
      Scene.given(initial(daemon("0.1.63"), Fixtures.now)),
      Scene.expect(notice).toBeAbsent()
    )
  })

  it("tells you to upgrade and restart the daemon when it is behind the app", () => {
    Scene.scene(
      { update, view },
      Scene.given(initial(daemon("0.1.59", "homebrew"), Fixtures.now, undefined, mac("0.1.63"))),
      Scene.expect(notice).toContainText("This app is 0.1.63 and the daemon is 0.1.59."),
      Scene.expect(notice).toContainText("brew upgrade exangelos && brew services restart exangelos"),
      Scene.expect(notice).not.toContainText("brew upgrade --cask exangelos-app")
    )
  })

  it("offers no command for a daemon that Homebrew does not run", () => {
    Scene.scene(
      { update, view },
      Scene.given(initial(daemon("0.1.59", "launch-agent"), Fixtures.now, undefined, mac("0.1.63"))),
      Scene.expect(notice).toContainText("Upgrade and restart it so it matches."),
      Scene.expect(Scene.selector("#version-skew .command")).toBeAbsent()
    )
  })

  it("shows the app's own version in the footer, whether or not the daemon runs", () => {
    Scene.scene(
      { update, view },
      Scene.given(initial(daemon("0.1.63"), Fixtures.now, undefined, mac("0.1.59"))),
      Scene.expect(footerVersion).toHaveText("0.1.59")
    )
    Scene.scene(
      { update, view },
      Scene.given(initial(PanelState.DaemonNotRunning({ message: "no socket" }), Fixtures.now, undefined, mac("0.1.59"))),
      Scene.expect(footerVersion).toHaveText("0.1.59")
    )
    Scene.scene(
      { update, view },
      Scene.given(initial(daemon("0.1.63"), Fixtures.now)),
      Scene.expect(footerVersion).toBeAbsent()
    )
  })

  it("keeps the daemon's version in Settings", () => {
    Scene.scene(
      { update, view },
      Scene.given(initial(daemon("0.1.63"), Fixtures.now, { _tag: "Settings" }, mac("0.1.59"))),
      Scene.click(Scene.label("Daemon details")),
      Scene.expect(Scene.selector("#settings-daemon-details")).toContainText("0.1.63")
    )
  })
})
