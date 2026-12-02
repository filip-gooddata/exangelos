import type { Subscription } from "@exangelos/domain"
import { Result } from "effect"
import type { Html } from "foldkit/html"
import { type PanelState, Request } from "../state/Panel.ts"
import * as Facts from "./Facts.ts"
import { mainGraph } from "./MainGraph.ts"
import { Message, type Model } from "./Model.ts"
import { connectorBadge, count, go, type H, iconOf, notices, when } from "./Parts.ts"

type Ready = Extract<PanelState, { _tag: "Ready" }>

export const subscribeCommand = `exangelos subscribe github-pr acme/app#123 --intent "Waiting on checks and review"`

const titlesOf = (state: Ready): Facts.Titles => Result.getOrElse(Result.map(state.titles, Facts.titlesFrom), () => Facts.noTitles)

const loaded = <A>(section: Result.Result<ReadonlyArray<A>, string>): ReadonlyArray<A> =>
  Result.getOrElse(section, () => [])

const failure = (h: H, what: string, section: Result.Result<unknown, string>): Html =>
  Result.isFailure(section) ? h.p([h.Class("home-warning")], [`Could not load ${what}: ${section.failure}`]) : null

/** How a row reads at a glance: calm when active, muted when paused or expired, ember when it needs a look. */
export const rowTone = (subscription: Subscription.Subscription, suspended: boolean, retrying: boolean): "calm" | "muted" | "alert" =>
  suspended || retrying ? "alert" : subscription.state._tag === "Active" ? "calm" : "muted"

const closedList = (h: H, model: Model, state: Ready, closed: ReadonlyArray<Subscription.Subscription>): Html => {
  if (closed.length === 0) return null
  const connectors = loaded(state.connectors)
  const titles = titlesOf(state)
  return h.section([h.Class("closed")], [
    h.button([h.Type("button"), h.Class("disclosure"), h.AriaExpanded(model.closedOpen), h.OnClick(Message.ToggledClosed())], [
      h.span([h.Class("chevron")], [model.closedOpen ? "⌄" : "›"]),
      h.span([], ["Closed subscriptions"]),
      h.span([h.Class("disclosure-count")], [String(closed.length)])
    ]),
    ...(model.closedOpen
      ? closed.map((subscription) =>
        h.keyed("button")(subscription.id, [
          h.Type("button"),
          h.Class("row row-closed"),
          h.Title(Facts.rowHover(model.now, subscription)),
          h.OnClick(go({ _tag: "Subscription", id: subscription.id }))
        ], [
          connectorBadge(h, subscription.connector, iconOf(model, connectors, subscription.connector)),
          h.span([h.Class("row-body")], [
            h.span([h.Class("row-line")], [
              h.span([h.Class("row-label")], [Facts.rowLabel(subscription)])
            ]),
            h.span([h.Class("row-fact")], [Facts.stateFact(model.now, subscription, undefined, titles)])
          ])
        ])
      )
      : [])
  ])
}

const emptyState = (h: H): Html =>
  h.section([h.Class("empty")], [
    h.h2([h.Class("empty-title")], ["Nothing to watch yet"]),
    h.p([], [
      "Agents subscribe when they want to hear back about a pull request, a ticket or a file, and each one states its intent. You cannot add one here. Watches appear under their session."
    ]),
    h.p([h.Class("empty-label")], ["An agent runs, for example"]),
    h.pre([h.Class("command mono")], [subscribeCommand])
  ])

const connectorAlertCount = (state: PanelState): number =>
  state._tag === "Ready" ? Result.getOrElse(Result.map(state.needsYou, (alerts) => alerts.length), () => 0) : 0

export const footer = (h: H, model: Model): Html => {
  const alerts = connectorAlertCount(model.state)
  const version = model.state._tag === "Ready" && Result.isSuccess(model.state.status) ? model.state.status.success.version : null
  return h.footer([h.Class("home-menu")], [
    h.button([h.Type("button"), h.Class("home-menu-item"), h.Id("tray-connectors-button"), h.OnClick(go({ _tag: "Connectors" }))], [
      h.span([h.Class("home-menu-icon"), h.AriaHidden(true)], ["♧"]),
      "Connectors",
      h.span([h.Class("bar-spacer")], []),
      alerts > 0 ? count(h, alerts, "ember") : null,
      h.span([h.AriaHidden(true)], ["›"])
    ]),
    h.button([h.Type("button"), h.Class("home-menu-item"), h.Id("tray-settings-button"), h.OnClick(go({ _tag: "Settings" }))], [
      h.span([h.Class("home-menu-icon"), h.AriaHidden(true)], ["⚙"]),
      "Settings",
      h.span([h.Class("bar-spacer")], []),
      h.span([h.AriaHidden(true)], ["›"])
    ]),
    h.button([h.Type("button"), h.Class("home-menu-item home-quit"), h.OnClick(Message.Requested({ request: Request.Quit() }))], [
      h.span([h.Class("home-menu-icon"), h.AriaHidden(true)], ["⏻"]),
      "Quit Exangelos",
      h.span([h.Class("bar-spacer")], []),
      version === null ? null : h.span([h.Class("version mono")], [version])
    ])
  ])
}

const top = (h: H, status: string, running: boolean, crumb: Html = null, retries: ReadonlyArray<Html> = []): Html =>
  h.header([h.Class("home-header")], [
    h.div([h.Class("home-titlebar")], [
      h.h1([h.Class("bar-title")], ["Exangelos"]),
      crumb,
      h.span([h.Class("bar-spacer")], []),
      h.span([h.Class(running ? "status status-running" : "status")], [status])
    ]),
    retries.length === 0 ? null : h.div([h.Class("home-retry-cues")], [...retries])
  ])

export const main = (h: H, model: Model): ReadonlyArray<Html> => {
  const { state } = model
  switch (state._tag) {
    case "Loading":
      return [
        top(h, "Connecting", false),
        h.main([h.Class("body home-hero"), h.Role("status")], [
          h.span([h.Class("home-spinner"), h.AriaHidden(true)], []),
          h.p([], ["Asking the daemon."])
        ]),
        footer(h, model)
      ]
    case "DaemonNotRunning":
      return [
        top(h, "Daemon not running", false),
        h.main([h.Class("body home-hero")], [
          ...notices(h, model),
          h.h2([], ["The daemon is not running."]),
          h.p([h.Class("mono")], [state.message]),
          h.p([], ["It starts by itself when an agent or the CLI needs it."])
        ]),
        footer(h, model)
      ]
    case "Ready": {
      const shown = Result.isFailure(state.subscriptions) ? model.lastKnownGraph : null
      const graphState = shown ?? state
      const all = loaded(graphState.subscriptions)
      const open = all.filter(Facts.isOpen)
      const closed = all.filter((subscription) => !Facts.isOpen(subscription))
      const graph = Result.isSuccess(graphState.subscriptions)
        ? mainGraph(h, model, graphState, open, open.length === 0 ? emptyState(h) : null)
        : null
      return [
        top(h, "Daemon running", true, graph?.cue, graph?.retries),
        h.main([h.Class("body home-body")], [
          ...notices(h, model),
          failure(h, "subscriptions", state.subscriptions),
          shown === null ? null : h.p([h.Class("home-cached")], ["Showing last known watches and counts."]),
          failure(h, "connectors", state.connectors),
          Result.isSuccess(state.connectors) ? failure(h, "what needs you", state.needsYou) : null,
          failure(h, "the subscriptions’ events and wakes", state.details),
          graph?.body ?? null,
          closedList(h, model, graphState, closed)
        ]),
        footer(h, model)
      ]
    }
  }
}

export { when }
