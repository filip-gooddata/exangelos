import { Effect, Result, Stream } from "effect"
import { PanelState } from "../../src/state/Panel.ts"
import type { Screen } from "../../src/view/Model.ts"
import { mount } from "../../src/view/PanelView.ts"
import * as Fixtures from "../fixtures.ts"

interface Shot {
  readonly state: PanelState
  readonly screen: Screen
  readonly open?: string
}

const degraded = Fixtures.needsYou._tag === "Ready"
  ? { ...Fixtures.needsYou, details: Result.fail("The daemon closed the connection before it answered.") }
  : Fixtures.needsYou

const shots: Record<string, Shot> = {
  "main-loading": { state: PanelState.Loading(), screen: { _tag: "Main" } },
  "main-down": { state: PanelState.DaemonNotRunning({ message: "no socket at ~/Library/Application Support/exangelos/daemon.sock" }), screen: { _tag: "Main" } },
  "main-expanded": { state: Fixtures.quiet, screen: { _tag: "Main" }, open: "Checkout CI cleanup" },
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
    if (shot.state._tag !== "Loading" && root.querySelector(".home-spinner")) return
    const station = shot.open === undefined
      ? null
      : [...root.querySelectorAll<HTMLButtonElement>(".graph-station-button")].find((button) => button.textContent === shot.open)
    if (shot.open !== undefined && station === undefined) return
    if (station && station.getAttribute("aria-expanded") !== "true") {
      station.click()
      return
    }
    ready.disconnect()
    root.dataset.shotReady = "true"
  })
  ready.observe(root, { subtree: true, childList: true, attributes: true })
  mount(
    root,
    { changes: Stream.concat(Stream.make(shot.state), Stream.never), perform: () => Effect.void },
    { now: Fixtures.now, screen: shot.screen }
  )
}
