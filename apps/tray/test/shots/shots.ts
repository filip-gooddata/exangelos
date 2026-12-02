import { Effect, Result, Stream } from "effect"
import { PanelState } from "../../src/state/Panel.ts"
import type { Selection } from "../../src/view/GraphLayout.ts"
import type { Screen } from "../../src/view/Model.ts"
import { mount } from "../../src/view/PanelView.ts"
import * as Fixtures from "../fixtures.ts"

interface Shot {
  readonly state: PanelState
  readonly screen: Screen
  readonly expandedStation?: Selection
}

const degraded = Fixtures.needsYou._tag === "Ready"
  ? { ...Fixtures.needsYou, details: Result.fail("The daemon closed the connection before it answered.") }
  : Fixtures.needsYou

const shots: Record<string, Shot> = {
  "main-loading": { state: PanelState.Loading(), screen: { _tag: "Main" } },
  "main-down": { state: PanelState.DaemonNotRunning({ message: "no socket at ~/Library/Application Support/exangelos/daemon.sock" }), screen: { _tag: "Main" } },
  "main-expanded": { state: Fixtures.quiet, screen: { _tag: "Main" }, expandedStation: { kind: "session", id: JSON.stringify(["t3", Fixtures.titles[0]!.sessionId]) } },
  "main-degraded": { state: degraded, screen: { _tag: "Main" } },
  "main-quiet": { state: Fixtures.quiet, screen: { _tag: "Main" } },
  "main-needs-you": { state: Fixtures.needsYou, screen: { _tag: "Main" } },
  subscription: { state: Fixtures.needsYou, screen: { _tag: "Subscription", id: "sub_7f3k" } },
  connectors: { state: Fixtures.needsYou, screen: { _tag: "Connectors" } },
  enable: { state: Fixtures.needsYou, screen: { _tag: "Connector", name: Fixtures.inertConnector.name } },
  "jira-rejected": { state: Fixtures.needsYou, screen: { _tag: "Connector", name: "jira" } },
  settings: { state: Fixtures.quiet, screen: { _tag: "Settings" } },
  empty: { state: Fixtures.empty, screen: { _tag: "Main" } }
}

const params = new URLSearchParams(location.search)
const name = params.get("shot") ?? "main-quiet"
const shot = shots[name]
document.documentElement.dataset.theme = params.get("theme") === "dark" ? "dark" : "light"
document.documentElement.dataset.shot = name

if (shot === undefined) {
  document.body.textContent = `No shot named ${name}. Shots: ${Object.keys(shots).join(", ")}.`
} else {
  const root = document.getElementById("panel")!
  const ready = new MutationObserver(() => {
    if (!root.querySelector(".panel")) return
    if (shot.expandedStation !== undefined && !root.querySelector(".graph-watch")) return
    if (shot.state._tag === "Ready" && (root.textContent?.includes("Asking the daemon.") || root.textContent?.includes("Connecting"))) return
    if (shot.state._tag === "DaemonNotRunning" && !root.textContent?.includes("The daemon is not running.")) return
    ready.disconnect()
    root.dataset.shotReady = "true"
  })
  ready.observe(root, { subtree: true, childList: true, attributes: true })
  mount(
    root,
    { changes: Stream.concat(Stream.make(shot.state), Stream.never), perform: () => Effect.void },
    { now: Fixtures.now, screen: shot.screen, ...(shot.expandedStation ? { expandedStation: shot.expandedStation } : {}) }
  )
}
