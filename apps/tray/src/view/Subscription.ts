import type { DaemonContract } from "@exangelos/contracts"
import type { Connector, Event, Session, Subscription, Wake } from "@exangelos/domain"
import { DateTime, Duration, Result } from "effect"
import type { Html } from "foldkit/html"
import type { Detail } from "../daemon/DaemonClient.ts"
import { type PanelState, Request } from "../state/Panel.ts"
import * as Facts from "./Facts.ts"
import { harnessIcon, routeColor } from "./MainGraph.ts"
import { Message, type Model } from "./Model.ts"
import { ask, button, connectorBadge, count, fact, type H, header, iconOf, mono, pill, section } from "./Parts.ts"

type Ready = Extract<PanelState, { _tag: "Ready" }>

const titlesOf = (state: Ready): Facts.Titles => Result.getOrElse(Result.map(state.titles, Facts.titlesFrom), () => Facts.noTitles)

const wakeTargetText = (target: Session.Target | undefined, titles: Facts.Titles): string =>
  target === undefined ? "Pull-only" : Facts.sessionName(target, titles)

const wakeTarget = (h: H, target: Session.Target | undefined, titles: Facts.Titles): Html =>
  target === undefined
    ? h.span([], ["Pull-only"])
    : h.span([h.Title(Facts.sessionHover(target))], [wakeTargetText(target, titles)])

const warning = (h: H, lead: string, text?: string, role?: "alert" | "alertdialog"): Html =>
  h.div([h.Class("detail-warning"), ...(role === undefined ? [] : [h.Role(role), h.AriaLabel(lead)])], [
    h.span([h.Class("detail-warning-mark"), h.AriaHidden(true)], ["!"]),
    h.div([], [h.strong([], [lead]), text === undefined ? null : h.p([], [text])])
  ])

const detailNotice = (h: H, model: Model): Html => {
  if (model.notice === null) return null
  const { text, tone } = model.notice
  if (tone === "done") return h.p([h.Class("notice notice-done"), h.Role("status")], [text])
  const boundary = text.indexOf(". Acknowledge through event ")
  return boundary < 0
    ? warning(h, text, undefined, "alert")
    : warning(h, text.slice(0, boundary + 1), text.slice(boundary + 2), "alert")
}

const plain = (h: H, model: Model, text: string, missingId?: string): ReadonlyArray<Html> => [
  header(h, model, "Subscription", true),
  h.main([h.Class("body detail-body")], [
    detailNotice(h, model),
    missingId === undefined
      ? h.p([h.Class("quiet-line")], [text])
      : h.div([h.Class("detail-missing")], [
        h.span([h.Class("detail-search"), h.AriaHidden(true)], []),
        h.h2([], ["Subscription not found"]),
        h.p([], ["The daemon has no subscription ", mono(h, missingId), "."])
      ])
  ]),
  null
]

const statusText = (now: number, subscription: Subscription.Listed): string => {
  const { state, stateSince, expiresAt } = subscription
  const expiry = `Expires ${Facts.until(now, expiresAt)}`
  switch (state._tag) {
    case "Active": return expiry
    case "Paused": return state.reason._tag === "Actor" ? expiry : `${Facts.ago(now, stateSince)} · ${expiry}`
    case "Expired": return Facts.ago(now, stateSince)
    default: return ""
  }
}

const stateExplanation = (now: number, subscription: Subscription.Listed, titles: Facts.Titles): string => {
  const { state, stateSince, waiting, observation } = subscription
  switch (state._tag) {
    case "Active":
      if (observation !== undefined) return `Its source has been failing since ${Facts.ago(now, observation.since)}.`
      return waiting === undefined ? "" : `Waiting: ${waiting.replace(/\.+$/, "")}.`
    case "Paused": {
      const { reason } = state
      let cause: string
      switch (reason._tag) {
        case "BacklogCount": cause = `The backlog reached ${reason.limit} pending events.`; break
        case "BacklogAge": cause = `Its oldest pending event passed ${Facts.span(Duration.toMillis(reason.limit))}.`; break
        case "Actor": cause = `${Facts.ago(now, stateSince)} by ${Facts.actorName(reason.actor, titles)}.`; break
      }
      return `${cause.charAt(0).toUpperCase()}${cause.slice(1)} Nothing is watched while paused.`
    }
    case "Expired": return "Nothing is watched until someone resumes it."
    case "Ended": return state.reason._tag === "MaxEvents"
      ? `${Facts.ago(now, stateSince)} after its last allowed event.`
      : state.reason._tag === "TargetGone"
      ? `${Facts.ago(now, stateSince)}: ${state.reason.reason}`
      : `${Facts.ago(now, stateSince)} by the connector: ${state.reason.reason}`
    case "Cancelled": return `${Facts.ago(now, stateSince)} by ${Facts.actorName(state.actor, titles)}.`
  }
}

const connectorRoute = (
  h: H,
  model: Model,
  subscription: Subscription.Listed,
  connectors: ReadonlyArray<Connector.Status>,
  titles: Facts.Titles,
  routeTone: "interrupted" | "quiet" | "live"
): Html => {
  const { wakeTarget: target, connector } = subscription
  return h.div([h.Class("detail-route detail-route-" + routeTone), h.Style({ "--route": routeColor(connector) })], [
    h.div([h.Class("detail-endpoint"), ...(target === undefined ? [] : [h.Title(Facts.sessionHover(target))])], [
      harnessIcon(h, target),
      h.div([h.Class("detail-endpoint-copy")], [h.strong([], [target === undefined ? "Pull-only" : Facts.sessionTitle(target, titles)])])
    ]),
    h.span([h.Class("detail-track"), h.AriaHidden(true)], [h.span([h.Id("detail-route-station")], [])]),
    h.div([h.Class("detail-endpoint detail-endpoint-connector")], [
      h.div([h.Class("detail-endpoint-copy")], [h.strong([], [connector])]),
      connectorBadge(h, connector, iconOf(model, connectors, connector), target)
    ])
  ])
}

const hero = (h: H, model: Model, subscription: Subscription.Listed, state: Ready, titles: Facts.Titles): Html => {
  const connectors = Result.getOrElse(state.connectors, () => [])
  const suspended = Facts.suspendedOn(subscription, connectors)
  const label = Facts.stateTag(subscription, suspended !== undefined) ?? "Active"
  const timing = statusText(model.now, subscription)
  const copy = suspended === undefined ? stateExplanation(model.now, subscription, titles) : ""
  const interrupted = label === "Paused" || label === "Expired" || label === "Suspended" ||
    subscription.observation !== undefined || subscription.waiting !== undefined
  const routeTone = interrupted ? "interrupted" : label !== "Active" || Facts.pending(subscription) === 0 ? "quiet" : "live"
  const intent = subscription.intent.split(/([\p{L}\p{N}]+(?:[-‐][\p{L}\p{N}]+)+)/u).map((text, index) =>
    index % 2 === 0 ? text : h.span([h.Class("detail-unbroken")], [text])
  )
  return h.section([h.Class("section detail-intro")], [
    connectorRoute(h, model, subscription, connectors, titles, routeTone),
    h.div([h.Class("detail-heading")], [
      h.h2([h.Class("detail-intent")], intent),
      h.div([h.Class("detail-status")], [
        h.span([h.Class("detail-status-label")], [
          h.span([h.Class(`detail-dot detail-dot-${label.toLowerCase()}`), h.AriaHidden(true)], []), label
        ]),
        timing === "" ? null : h.span([h.Class("detail-status-timing")], [timing])
      ])
    ]),
    copy === "" ? null : h.p([h.Class("detail-state-copy")], [copy]),
    detailNotice(h, model),
    suspended?.unavailableSince === undefined ? null : warning(
      h,
      suspended.process === "failing" ? `${suspended.name} keeps failing.` : `${suspended.name} is unavailable.`,
      `Unavailable for ${Facts.age(model.now, suspended.unavailableSince)}. Watching resumes when the connector returns.`
    )
  ])
}

const disclosure = (h: H, label: string, children: ReadonlyArray<Html>, aside: Html = null): Html =>
  h.details([h.Class("detail-disclosure")], [
    h.summary([h.Class("detail-disclosure-trigger")], [label, aside]),
    h.div([h.Class("detail-disclosure-content")], children)
  ])

const facts = (h: H, subscription: Subscription.Listed, titles: Facts.Titles): Html =>
  disclosure(h, "Subscription details", [
    fact(h, "Wakes", wakeTarget(h, subscription.wakeTarget, titles)),
    fact(h, "Connector", subscription.connector),
    fact(h, "Event types", subscription.eventTypes === undefined ? "All" : subscription.eventTypes.join(", ")),
    fact(h, "Event alerts", subscription.eventAlerts ? "On" : "Off"),
    ...(subscription.outageWakes === true ? [fact(h, "Outage wakes", "On")] : []),
    fact(h, "Subject", Facts.subjectText(subscription), { mono: true }),
    fact(h, "Subscription", subscription.id, { mono: true })
  ])

interface EventStop {
  readonly number: number
  readonly event?: Event.Event
}

const pendingStops = (subscription: Subscription.Listed, detail: Detail | undefined, notice: Model["notice"]): ReadonlyArray<EventStop> => {
  const { lastNumber, ackedThrough, state } = subscription
  const pending = (detail?.events ?? [])
    .filter((event) => event.number > ackedThrough && event.number <= lastNumber)
    .sort((a, b) => a.number - b.number)
    .map((event) => ({ number: event.number, event }))
  const backlog = state._tag === "Paused" && state.reason._tag !== "Actor"
  const resumeRefused = notice?.tone === "refused" && notice.text.includes(`Acknowledge through event ${lastNumber}, then resume.`)
  return lastNumber > ackedThrough && (backlog || resumeRefused) && pending.at(-1)?.number !== lastNumber
    ? [...pending, { number: lastNumber }]
    : pending
}

const eventLine = (h: H, model: Model, { number, event }: EventStop): ReadonlyArray<Html> => [
  h.span([h.Class("detail-stop"), h.AriaHidden(true)], []),
  mono(h, `#${number}`, "detail-event-number"),
  h.span([h.Class("detail-event-copy")], [
    h.span([h.Class("detail-event-summary")], [event?.summary ?? "Event details unavailable."]),
    event === undefined ? null : h.span([h.Class("detail-event-meta")], [
      mono(h, event.type), " · ", Facts.ago(model.now, event.occurredAt)
    ])
  ])
]

const eventsSection = (
  h: H,
  model: Model,
  subscription: Subscription.Listed,
  pending: ReadonlyArray<EventStop>,
  detail: Detail | undefined,
  ackThrough: number | undefined
): Html => {
  const acknowledged = (detail?.events ?? [])
    .filter((event) => event.number <= subscription.ackedThrough)
    .sort((a, b) => a.number - b.number)
  const pendingCount = Facts.pending(subscription)
  return section(h, "Events", [
    detail !== undefined && pending.length === 0 && acknowledged.length === 0
      ? h.p([h.Class("quiet-line")], [pendingCount > 0 ? "Event details unavailable." : "No events yet."])
      : null,
    pending.length === 0 ? null : h.ol([h.Class("detail-event-list")], pending.map((stop) => {
      const included = ackThrough !== undefined && stop.number <= ackThrough
      return h.keyed("li")(String(stop.number), [], [h.button([
        h.Type("button"),
        h.Class(included ? "detail-event-row detail-event-in-range" : "detail-event-row"),
        h.AriaLabel(`${stop.event?.summary ?? "Event details unavailable."} Select through #${stop.number}`),
        h.AriaPressed(included ? "true" : "false"),
        h.Disabled(model.busy || model.confirming !== null),
        h.OnClick(Message.ChoseAckThrough({ number: stop.number }))
      ], [...eventLine(h, model, stop), h.span([h.Class("detail-range-check"), h.AriaHidden(true)], ["✓"])])])
    })),
    acknowledged.length === 0 ? null : disclosure(h, "Acknowledged events", [
      h.ol([h.Class("detail-event-list detail-event-acknowledged")], acknowledged.map((event) =>
        h.keyed("li")(event.id, [], [
          h.div([h.Class("detail-event-row")], eventLine(h, model, { number: event.number, event }))
        ])
      ))
    ], count(h, acknowledged.length))
  ], pendingCount <= 0 ? undefined : h.span([h.Class("detail-pending-count")], [`${pendingCount} pending`]))
}

const wakeFacts = (now: number, wake: Wake.Wake): string =>
  [
    ...(wake.attempts.count > 1 ? [`${wake.attempts.count} attempts`] : []),
    ...(wake.attempts.lastError === undefined ? [] : [`last error: ${wake.attempts.lastError}`]),
    ...(wake.attempts.nextAttemptAt === undefined ? [] : [`next attempt ${Facts.until(now, wake.attempts.nextAttemptAt)}`])
  ].join(", ")

const wakesSection = (h: H, model: Model, detail: Detail): Html => {
  const wakes = [...detail.wakes].sort((a, b) => DateTime.toEpochMillis(b.createdAt) - DateTime.toEpochMillis(a.createdAt))
  return section(h, "Wakes", [
    wakes.length === 0 ? h.p([h.Class("quiet-line")], ["No wakes yet."]) : null,
    ...wakes.map((wake) => {
      const attempts = wakeFacts(model.now, wake)
      return h.keyed("div")(wake.id, [h.Class("wake")], [
        h.p([h.Class("line-main")], [
          h.strong([], [Facts.wakeReason(wake)]),
          h.span([h.Class(`detail-wake-state detail-wake-${wake.state}`)], [pill(h, Facts.wakeState(wake))]),
          h.span([h.Class("time")], [Facts.ago(model.now, wake.createdAt)])
        ]),
        attempts === "" ? null : h.p([h.Class("line-quiet")], [attempts])
      ])
    })
  ])
}

const history = (h: H, model: Model, detail: Detail, titles: Facts.Titles): Html => {
  const entries = Facts.history(detail, titles)
  return disclosure(h, "History", [
    entries.length === 0 ? h.p([h.Class("quiet-line")], ["Nothing has changed yet."]) : null,
    ...entries.map((entry) => h.div([h.Class("detail-history-entry")], [
      h.span([h.Class("detail-history-title")], [entry.title]),
      h.span([h.Class("detail-history-meta")], [Facts.ago(model.now, entry.at)]),
      h.span([h.Class("detail-history-meta")], [entry.by])
    ]))
  ])
}

const sameTarget = (a: Session.Target | undefined, b: Session.Target | undefined): boolean =>
  a === undefined || b === undefined ? a === b : a.harness === b.harness && a.sessionId === b.sessionId

const retargetSection = (h: H, model: Model, subscription: Subscription.Subscription, state: Ready, titles: Facts.Titles): Html => {
  const sessions = Facts.knownSessions(Result.getOrElse(state.subscriptions, () => []))
  const choices: ReadonlyArray<readonly [string, DaemonContract.TargetChoice]> = [
    ...sessions
      .filter((session) => !sameTarget(session, subscription.wakeTarget))
      .map((session) => [wakeTargetText(session, titles), { _tag: "Session", session }] as const),
    ...(subscription.wakeTarget === undefined ? [] : [["Pull-only, no wake target", { _tag: "PullOnly" }] as const])
  ]
  return h.div([h.Id("detail-retarget")], [section(h, "Wake another session", [
    choices.length === 0
      ? h.p([h.Class("quiet-line")], ["No other session is known. A session becomes known once it subscribes."])
      : h.div([h.Class("retarget-choices")], choices.map(([label, target]) =>
        ask(h, model, label, Request.Retarget({ id: subscription.id, target }))
      ))
  ])])
}

const actions = (h: H, model: Model, subscription: Subscription.Subscription, ackThrough: number | undefined): Html => {
  const { id } = subscription
  const tag = subscription.state._tag
  const open = Facts.isOpen(subscription)
  if (!open && ackThrough === undefined) return null
  if (model.confirming?._tag === "Cancel") return h.footer([h.Class("bar bar-bottom detail-actions detail-cancel")], [
    h.div([h.Role("alertdialog"), h.AriaLabel("Cancel this subscription?")], [
      warning(h, "Cancel this subscription?", "It closes for good, and the agent hears no more about its subject."),
      h.div([h.Class("detail-action-row")], [
        h.button([
          h.Type("button"), h.Class("button button-plain"), h.DataAttribute("confirm-keep", ""), h.OnClick(Message.Dismissed())
        ], ["Keep"]),
        button(h, "Cancel subscription", Message.Confirmed(), { tone: "danger", disabled: model.busy })
      ])
    ])
  ])
  return h.footer([h.Class("bar bar-bottom detail-actions")], [
    h.div([h.Class("detail-action-row")], [
      tag === "Active" ? ask(h, model, "Pause", Request.Pause({ id })) : null,
      tag === "Paused" || tag === "Expired" ? ask(h, model, "Resume", Request.Resume({ id })) : null,
      open ? h.button([
        h.Type("button"),
        h.Class("button button-plain"),
        h.Id("detail-retarget-button"),
        h.AriaExpanded(model.retargeting),
        ...(model.retargeting ? [h.AriaControls("detail-retarget")] : []),
        h.Disabled(model.busy),
        h.OnClick(Message.ToggledRetarget())
      ], ["Retarget"]) : null,
      ackThrough === undefined ? null : h.button([
        h.Type("button"),
        h.Class("button button-primary"),
        h.Disabled(model.busy),
        h.OnClick(Message.Requested({ request: Request.Ack({ id, through: ackThrough }) }))
      ], [
        model.busy ? h.span([h.Class("detail-spinner"), h.AriaHidden(true)], []) : null,
        `Acknowledge through #${ackThrough}`
      ]),
      open ? h.button([
        h.Id("detail-cancel-button"), h.Type("button"), h.Class("button button-danger"),
        h.Disabled(model.busy), h.OnClick(Message.Requested({ request: Request.Cancel({ id }) }))
      ], ["Cancel"]) : null
    ])
  ])
}

export const subscription = (h: H, model: Model, id: string): ReadonlyArray<Html> => {
  const { state } = model
  if (state._tag === "Loading") return plain(h, model, "Asking the daemon.")
  if (state._tag === "DaemonNotRunning") return plain(h, model, `The daemon is not running: ${state.message}`)
  if (Result.isFailure(state.subscriptions)) return plain(h, model, `Could not load subscriptions: ${state.subscriptions.failure}`)
  const found = state.subscriptions.success.find((subscription) => subscription.id === id)
  if (found === undefined) return plain(h, model, "", id)
  const titles = titlesOf(state)
  const detail = Result.getOrElse(state.details, () => []).find((entry) => entry.subscription.id === id)
  const pending = pendingStops(found, detail, model.notice)
  const ackThrough = pending.find((stop) => stop.number === model.ackThrough)?.number
  const loadError = Result.isFailure(state.details) ? state.details.failure : undefined
  return [
    header(h, model, Facts.rowLabel(found), true),
    h.main([h.Class(`body detail-body detail-connector-${found.connector}`), h.AriaBusy(model.busy)], [
      hero(h, model, found, state, titles),
      Facts.isOpen(found) && model.retargeting ? retargetSection(h, model, found, state, titles) : null,
      detail === undefined ? h.p([h.Class("quiet-line")], ["Its events and wakes have not loaded yet."]) : null,
      loadError === undefined ? null : h.p([h.Class("load-error")], [loadError]),
      detail !== undefined || pending.length > 0 ? eventsSection(h, model, found, pending, detail, ackThrough) : null,
      detail === undefined ? null : wakesSection(h, model, detail),
      detail === undefined ? null : history(h, model, detail, titles),
      facts(h, found, titles)
    ]),
    actions(h, model, found, ackThrough)
  ]
}

