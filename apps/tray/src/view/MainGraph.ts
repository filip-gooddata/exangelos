import type { Alert, Connector, Session, Subscription } from "@exangelos/domain"
import { DateTime, Option, Result } from "effect"
import type { Html } from "foldkit/html"
import type { Detail } from "../daemon/DaemonClient.ts"
import { bySession, type PanelState } from "../state/Panel.ts"
import * as Facts from "./Facts.ts"
import * as Graph from "./GraphLayout.ts"
import { Message, type Model } from "./Model.ts"
import { button, connectorBadge, go, type H, iconOf } from "./Parts.ts"

type Ready = Extract<PanelState, { _tag: "Ready" }>

const asset = {
  t3: new URL("./harness-icons/t3.png", import.meta.url).href,
  "claude-code": new URL("./harness-icons/claude.png", import.meta.url).href,
  codex: new URL("./harness-icons/codex.png", import.meta.url).href
}

interface SessionStation extends Graph.Node {
  readonly target?: Session.Target
  readonly retry?: ReturnType<typeof Facts.retryingWake>
}

interface ConnectorStation extends Graph.Node {
  readonly status?: Connector.Status
  readonly alerts: ReadonlyArray<Alert.Alert>
}

interface Watch extends Graph.Watch {
  readonly subscription: Subscription.Subscription
  readonly event?: Detail["events"][number]
}

const sessionId = (target: Session.Target) => JSON.stringify([target.harness, target.sessionId])
const pullId = "pull"
const id = (kind: string, value: string) => `graph-${kind}-${encodeURIComponent(value)}`
const href = (kind: string, value: string) => `#${encodeURIComponent(id(kind, value))}`
export const routeColor = (connector: string) => {
  const preferred: Record<string, string> = { "github-pr": "#8136f5", jira: "#326bea", slack: "#b52bcb", "file-watch": "#238b80" }
  if (Object.hasOwn(preferred, connector)) return preferred[connector]!
  const hash = [...connector].reduce((value, char) => (Math.imul(value, 31) + char.charCodeAt(0)) >>> 0, 0)
  return `hsl(${hash % 360} 56% 48%)`
}

const newest = (detail: Detail | undefined) =>
  detail?.events.reduce<Detail["events"][number] | undefined>(
    (current, event) => current === undefined || current.number < event.number ? event : current,
    undefined
  )

const data = (model: Model, state: Ready, open: ReadonlyArray<Subscription.Subscription>) => {
  const titles = Result.getOrElse(Result.map(state.titles, Facts.titlesFrom), () => Facts.noTitles)
  const details = Result.getOrElse(state.details, () => [])
  const statuses = Result.getOrElse(state.connectors, () => [])
  const byName = new Map<string, Connector.Status>(statuses.map((status) => [status.name, status]))
  const alerts = Result.getOrElse(state.needsYou, () => [])
  const detailById = new Map(details.map((detail) => [detail.subscription.id, detail]))
  const connectorNames = new Set<string>([
    ...byName.keys(),
    ...open.map((subscription) => subscription.connector),
    ...alerts.map((alert) => alert.connector)
  ])
  const sessions: Array<SessionStation> = []
  const watches: Array<Watch> = []
  for (const group of bySession(open)) {
    const target = Option.getOrUndefined(group.wakeTarget)
    const key = target ? sessionId(target) : pullId
    const retry = group.subscriptions.map((sub) => Facts.retryingWake(detailById.get(sub.id))).find((wake) => wake !== undefined)
    sessions.push({
      id: key,
      label: target ? Facts.sessionTitle(target, titles) : "Pull-only",
      ...(target ? { target } : { pull: true }),
      ...(retry ? { retry } : {}),
      extra: retry ? 75 : 0
    })
    for (const subscription of group.subscriptions) {
      const event = newest(detailById.get(subscription.id))
      watches.push({
        id: subscription.id,
        session: key,
        connector: subscription.connector,
        subscription,
        pending: Result.isSuccess(state.details) ? Math.max(0, Facts.pending(subscription)) : undefined,
        latest: event ? DateTime.toEpochMillis(event.occurredAt) : 0,
        ...(event ? { event } : {})
      })
    }
  }
  const connectorNodes: Array<ConnectorStation> = [...connectorNames].map((name) => {
    const status = byName.get(name)
    const stationAlerts = alerts.filter((alert) => alert.connector === name)
    return {
      id: name,
      label: name,
      extra: stationAlerts.length * 75,
      ...(status ? { status } : {}),
      alerts: stationAlerts
    }
  })
  const expand = model.graphExpansion
  const selection = expand && watches.some((watch) => watch[expand.kind] === expand.id) ? expand : null
  return { titles, statuses, sessions, watches, connectors: connectorNodes, alerts, selection }
}

export const harnessIcon = (h: H, target: Session.Target | undefined): Html => {
  if (target === undefined) return h.span([h.Class("graph-harness graph-pull"), h.AriaHidden(true)], ["⇣"])
  const source = Object.hasOwn(asset, target.harness) ? asset[target.harness as keyof typeof asset] : undefined
  return source
    ? h.img([h.Class("graph-harness"), h.Src(source), h.Alt("")])
    : h.span([h.Class("graph-harness"), h.AriaHidden(true)], [Facts.connectorInitials(target.harness)])
}

const attention = (h: H, tone: "bad" | "attn") =>
  h.span([h.Class(`graph-badge graph-badge-${tone}`), h.AriaHidden(true)], ["!"])

const stationButton = (
  h: H,
  kind: Graph.Selection["kind"],
  node: Graph.Station,
  selection: Graph.Selection | null,
  label: string,
  contents: ReadonlyArray<Html>
): Html => h.button([
  h.Id(id(kind, node.id)),
  h.Type("button"),
  h.Class("graph-station-button"),
  h.AriaExpanded(selection?.kind === kind && selection.id === node.id),
  h.Title(label),
  h.OnClick(Message.ToggledGraphStation({ kind, id: node.id }))
], [...contents])

const sessionNode = (h: H, model: Model, node: SessionStation & Graph.Station, selection: Graph.Selection | null): Html =>
  h.keyed("section")(node.id, [
    h.Class("graph-node graph-session"),
    h.DataAttribute("graph-station", id("session", node.id)),
    h.Style({ "--y": `${node.y}px` })
  ], [
    stationButton(h, "session", node, selection, node.target ? Facts.sessionHover(node.target) : "No session to wake", [
      h.span([h.Class("graph-icon")], [harnessIcon(h, node.target), node.retry ? attention(h, "bad") : null]),
      h.span([h.Class("graph-name")], [node.label])
    ]),
    node.retry
      ? h.div([h.Class("graph-alert"), h.Id(id("retry", node.id)), h.Tabindex(-1)], [
        h.strong([], ["Not answering"]),
        h.span([], ["Retrying wake"]),
        h.span([], [`${node.retry.attempts.count} ${node.retry.attempts.count === 1 ? "attempt" : "attempts"}`]),
        node.retry.attempts.nextAttemptAt === undefined
          ? null
          : h.span([], [`Next ${Facts.until(model.now, node.retry.attempts.nextAttemptAt)}`])
      ])
      : null
  ])

const connectorNode = (
  h: H,
  model: Model,
  node: ConnectorStation & Graph.Station,
  context: ReturnType<typeof data>,
  open: ReadonlyArray<Subscription.Subscription>
): Html => {
  const suspended = open.filter((watch) => watch.connector === node.label && Facts.suspendedOn(watch, context.statuses) !== undefined).length
  const tone = node.alerts.some((alert) => alert._tag !== "WaitsForEnable") ? "bad" : "attn"
  const contents = [
    h.span([h.Class("graph-icon")], [
      connectorBadge(h, node.label, iconOf(model, context.statuses, node.label)),
      node.alerts.length > 0 ? attention(h, tone) : null
    ]),
    h.span([h.Class("graph-identity")], [
      h.span([h.Class("graph-name")], [node.label]),
      node.status?.trust === "dev" ? h.span([h.Class("graph-dev")], ["DEV"]) : null
    ])
  ]
  return h.keyed("section")(node.id, [
    h.Class("graph-node graph-connector"),
    h.DataAttribute("graph-station", id("connector", node.id)),
    h.Style({ "--y": `${node.y}px` })
  ], [
    context.watches.some((watch) => watch.connector === node.id)
      ? stationButton(h, "connector", node, context.selection, node.label, contents)
      : h.div([h.Class("graph-station-unlinked"), h.Title(node.label)], contents),
    ...node.alerts.map((alert) => {
      const item = Facts.needsYouItem(model.now, alert, context.statuses, open)
      return h.div([h.Class(`graph-alert graph-alert-${alert._tag === "WaitsForEnable" ? "attn" : "bad"}`), h.Title(item.detail)], [
        h.strong([h.Title(item.title)], [alert._tag === "CredentialsRejected" ? "Credentials rejected"
          : alert._tag === "WaitsForEnable" ? "Waits to be enabled"
          : alert._tag === "Failing" ? "Keeps failing"
          : alert._tag === "DigestMismatch" ? "Checksum mismatch"
          : item.title]),
        suspended > 0 && alert === node.alerts[0]
          ? h.span([h.Class("graph-alert-impact")], [suspended === 1 ? "1 watch suspended" : `${suspended} watches suspended`])
          : null,
        button(h, item.action, alert._tag === "Event"
          ? go({ _tag: "Subscription", id: alert.subscription })
          : go({ _tag: "Connector", name: item.connector }))
      ])
    })
  ])
}

const watchRow = (h: H, model: Model, route: Graph.Route, watch: Watch, context: ReturnType<typeof data>): Html => {
  const { subscription } = watch
  const suspended = Facts.suspendedOn(subscription, context.statuses)
  const fact = Facts.rowFact(model.now, subscription, suspended, context.titles)
  const endpoint = context.selection?.kind === "connector"
    ? context.sessions.find((session) => session.id === watch.session)?.label
    : subscription.connector
  return h.keyed("button")(watch.id, [
    h.Type("button"),
    h.Class("graph-watch"),
    h.Id(id("watch", watch.id)),
    h.AriaDescribedBy(id("watch-context", watch.id)),
    h.Style({ "--y": `${route.row}px`, "--track": routeColor(watch.connector) }),
    h.OnClick(go({ _tag: "Subscription", id: subscription.id }))
  ], [
    h.span([h.Class("graph-watch-marker"), h.AriaHidden(true)], []),
    h.span([h.Class("graph-watch-title")], [Facts.rowLabel(subscription)]),
    h.span([h.Class("graph-watch-subject")], [subscription.subject]),
    h.span([h.Class("graph-watch-facts")], [
      h.span([h.Title(endpoint ?? "")], [endpoint ?? ""]),
      fact ? h.span([h.Class(suspended ? "graph-bad" : "")], [fact]) : null,
      watch.event ? h.span([], [Facts.age(model.now, watch.event.occurredAt)]) : null,
      watch.pending === undefined || watch.pending > 0
        ? h.span([h.Class("graph-watch-count"), h.AriaLabel(watch.pending === undefined ? "Pending count unavailable" : `${watch.pending} pending`)], [
          String(watch.pending ?? "?")
        ])
        : null
    ]),
    h.span([h.Class("graph-watch-context"), h.Id(id("watch-context", watch.id))], [
      Facts.rowLabel(subscription), h.br([]), Facts.rowHover(model.now, subscription), h.br([]), subscription.intent
    ])
  ])
}

const routeSvg = (
  h: H,
  model: Model,
  graph: ReturnType<typeof Graph.layout>,
  selection: Graph.Selection | null,
  context: ReturnType<typeof data>
) => {
  const { height, routes } = graph
  const connectorByName = new Map(context.statuses.map((status) => [String(status.name), status]))
  const watchById = new Map(context.watches.map((watch) => [watch.id, watch]))
  const masks: Array<Html> = []
  const labels: Array<Html> = []
  const paths = routes.flatMap((route, index) => {
    const ink = routeColor(route.connector)
    const faded = selection !== null && route.row === undefined
    const suspended = connectorByName.get(route.connector)?.unavailableSince !== undefined
    const quiet = route.watches.every((watch) => watchById.get(watch.id)?.subscription.state._tag !== "Active")
    const mask = `graph-crossings-${index}`
    const gaps = routes.slice(index + 1).flatMap((over) => Graph.crossings(route, over))
    if (gaps.length > 0) {
      masks.push(h.mask([h.Id(mask), h.MaskUnits("userSpaceOnUse")], [
        h.rect([h.Width("500"), h.Height(String(height)), h.Fill("white")], []),
        ...gaps.map(({ x, y }) => h.circle([h.Cx(String(x)), h.Cy(String(y)), h.R("3.3"), h.Fill("black")], []))
      ]))
    }
    const routePath = Graph.pathFor(route)
    const line = h.keyed("path")(route.id, [
      h.Class(`graph-route${faded ? " graph-route-muted" : quiet ? " graph-route-quiet" : ""}`),
      h.D(routePath),
      h.Stroke(ink),
      h.VectorEffect("non-scaling-stroke"),
      h.DataAttribute("graph-shape", routePath),
      h.DataAttribute("graph-watches", JSON.stringify(route.watches.map((watch) => watch.id))),
      ...(gaps.length > 0 ? [h.Mask(`url(#${mask})`)] : []),
      ...(suspended ? [h.StrokeDasharray("4 4")] : [])
    ], [])
    const pending = route.watches.reduce<number | undefined>((total, watch) =>
      total === undefined || watch.pending === undefined ? undefined : total + watch.pending, 0)
    if (route.row === undefined && pending !== 0) {
      labels.push(h.g([
        h.Class(`graph-counter${pending === undefined ? " graph-counter-unknown" : ""}${faded ? " graph-counter-muted" : ""}`),
        h.Transform(`translate(84 ${route.from})`)
      ], [
        h.rect([h.X("-11"), h.Y("-6.5"), h.Width("23"), h.Height("13"), h.Rx("6"), h.Stroke(ink)], []),
        h.text([h.Y("3"), h.TextAnchor("middle")], [pending === undefined ? "?" : pending > 99 ? "99+" : String(pending)])
      ]))
    }
    const moving = route.watches.filter((watch) => model.arrivals[watch.id] !== undefined)
    return moving.length === 0 || faded ? [line] : [
      line,
      h.keyed("path")(`signal:${JSON.stringify(moving.map((watch) => [watch.id, model.arrivals[watch.id]]))}`, [
        h.Class("graph-signal"),
        h.D(routePath),
        h.Stroke(ink),
        h.PathLength("1")
      ], [])
    ]
  })
  const bars = (side: "session" | "connector") => {
    const ports = new Map<string, { first: number; last: number }>()
    for (const route of routes) {
      const y = side === "session" ? route.from : route.to
      const previous = ports.get(route[side])
      ports.set(route[side], previous === undefined ? { first: y, last: y } : {
        first: Math.min(y, previous.first), last: Math.max(y, previous.last)
      })
    }
    const x = side === "session" ? Graph.dimensions.left : Graph.dimensions.right
    return [...ports.entries()].map(([key, { first, last }]) => h.keyed("rect")(key, [
      h.Class("graph-port"), h.X(String(x - 3)), h.Y(String(first - 5)), h.Rx("3"),
      h.Width("6"), h.Height(String(last - first + 10))
    ], []))
  }
  return h.svg([h.Class("graph-routes"), h.ViewBox(`0 0 500 ${height}`), h.PreserveAspectRatio("none"), h.AriaHidden(true)], [
    h.defs([], masks), ...paths, ...bars("session"), ...bars("connector"), ...labels
  ])
}

export const mainGraph = (h: H, model: Model, state: Ready, open: ReadonlyArray<Subscription.Subscription>, empty: Html) => {
  const context = data(model, state, open)
  const graph = Graph.layout(context.sessions, context.connectors, context.watches, context.selection)
  const watchById = new Map(context.watches.map((watch) => [watch.id, watch]))
  const sessionById = new Map(context.sessions.map((session) => [session.id, session]))
  const connectorById = new Map(context.connectors.map((connector) => [connector.id, connector]))
  const selected = context.selection
  const selectedName = selected && (selected.kind === "session" ? sessionById.get(selected.id)?.label : selected.id)
  const cue = selected && selectedName
    ? h.a([h.Class("graph-crumb"), h.Href(href(selected.kind, selected.id))], [
      `↳ ${selectedName} · ${graph.routes.filter((route) => route.row !== undefined).length} watches`
    ])
    : null
  const retries = selected
    ? context.sessions.filter((session) => session.retry).map((session) =>
      h.a([h.Class("graph-retry-cue"), h.Href(href("retry", session.id)), h.AriaControls(id("retry", session.id))], [
        `${session.label} · Not answering`
      ])
    )
    : []
  const rows = graph.routes.flatMap((route) => {
    const watch = watchById.get(route.id)
    return route.row === undefined || watch === undefined ? [] : [watchRow(h, model, route, watch, context)]
  })
  const stationAndRows = (kind: Graph.Selection["kind"], id: string, station: Html) =>
    selected?.kind === kind && selected.id === id ? [station, ...rows] : [station]
  return {
    cue,
    retries,
    body: h.div([h.Class("home-graph"), h.Style({ "--graph-height": `${graph.height}px` })], [
      routeSvg(h, model, graph, selected, context),
      empty !== null && context.sessions.length === 0
        ? h.div([h.Class("graph-node graph-session"), h.Style({ "--y": "35px" })], [
          h.div([h.Class("graph-station-unlinked")], [harnessIcon(h, undefined), h.span([h.Class("graph-name")], ["No sessions yet"])])
        ])
        : null,
      ...graph.sessions.flatMap((station) => stationAndRows("session", station.id, sessionNode(
        h, model, { ...sessionById.get(station.id)!, ...station }, selected
      ))),
      ...graph.connectors.flatMap((station) => stationAndRows("connector", station.id, connectorNode(
        h, model, { ...connectorById.get(station.id)!, ...station }, context, open
      ))),
      empty
    ])
  }
}
