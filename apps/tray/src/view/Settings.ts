import type { Settings, Subscription } from "@exangelos/domain"
import { Result } from "effect"
import type { Html } from "foldkit/html"
import type { ServiceStatus } from "../daemon/DaemonClient.ts"
import { type PanelState, Request } from "../state/Panel.ts"
import * as Facts from "./Facts.ts"
import { eventAlertsKey, limitFields, Message, type Model, parseLimitInput } from "./Model.ts"
import { button, header, type H, mono, notices, section } from "./Parts.ts"

type Ready = Extract<PanelState, { _tag: "Ready" }>

const toggle = (h: H, label: string, on: boolean, message: Message | null): Html =>
  h.button([
    h.Type("button"),
    h.Role("switch"),
    h.AriaChecked(on),
    h.AriaLabel(label),
    h.Class(on ? "switch switch-on" : "switch"),
    h.Disabled(message === null),
    ...(message === null ? [] : [h.OnClick(message)])
  ], [h.span([h.Class("switch-knob")], [])])

const daemonDetails = (h: H, model: Model, details: ReadonlyArray<Html>, offline = false): Html =>
  h.div([h.Class(offline ? "settings-daemon-info settings-daemon-info-offline" : "settings-daemon-info")], [
    h.button([
      h.Id("settings-daemon-details-button"),
      h.Type("button"),
      h.Class("settings-info-button"),
      h.AriaLabel("Daemon details"),
      h.AriaControls("settings-daemon-details"),
      h.AriaExpanded(model.daemonDetailsOpen),
      h.OnClick(Message.ToggledDaemonDetails())
    ], ["i"]),
    h.div([
      h.Id("settings-daemon-details"),
      h.Class("settings-daemon-card"),
      h.AriaHidden(!model.daemonDetailsOpen)
    ], details)
  ])

const daemonNotice = (h: H, lead: string, reason: string): Html =>
  h.div([h.Class("settings-load-notice"), h.Role("alert")], [
    h.span([h.Class("settings-warning-mark"), h.AriaHidden(true)], ["!"]),
    h.div([], [h.strong([], [lead]), h.p([], [reason])])
  ])

const daemonStatus = (h: H, text: string, tone: "connecting" | "running" | "offline"): Html =>
  h.span([h.Class("settings-daemon-status"), ...(tone === "connecting" ? [h.Role("status")] : [])], [
    h.span([h.Class("settings-daemon-dot settings-daemon-dot-" + tone), h.AriaHidden(true)], []),
    text
  ])

const daemon = (h: H, model: Model): Html => {
  const { state } = model
  const details = state._tag === "DaemonNotRunning"
    ? daemonDetails(h, model, [mono(h, state.message)], true)
    : state._tag === "Ready" && Result.isSuccess(state.status)
    ? daemonDetails(h, model, daemonDetailsContent(h, state.status.success))
    : null
  return h.section([h.Class("section settings-connection"), h.AriaLabel("Daemon")], [
    h.div([h.Class("settings-daemon-row")], [
      h.h2([], ["Daemon"]),
      h.div([h.Class("settings-daemon-value")], [
        state._tag === "Loading"
          ? daemonStatus(h, "Connecting", "connecting")
          : state._tag === "DaemonNotRunning"
          ? daemonStatus(h, "The daemon is not running.", "offline")
          : daemonStatus(h, "Running", "running"),
        details
      ])
    ])
  ])
}

const daemonDetailsContent = (h: H, status: ServiceStatus): ReadonlyArray<Html> => [
  mono(h, status.version),
  h.p([], [Facts.startMethodText[status.startMethod]])
]

const loadNotices = (h: H, state: Ready): ReadonlyArray<Html> => {
  const statusReason = Result.isFailure(state.status) ? state.status.failure.replace(/^ServiceStatus: /, "") : undefined
  const settingsReason = Result.isFailure(state.settings) ? state.settings.failure.replace(/^GetSettings: /, "") : undefined
  if (statusReason !== undefined && statusReason === settingsReason) {
    return [daemonNotice(h, "Could not load settings and daemon details.", statusReason)]
  }
  return [
    statusReason === undefined ? null : daemonNotice(h, "Could not load daemon details.", statusReason),
    settingsReason === undefined ? null : daemonNotice(h, "Could not load settings.", settingsReason)
  ]
}

const alertsOn = (model: Model, settings: Settings.Settings): boolean => {
  const edited = model.settings[eventAlertsKey]
  return edited === undefined ? settings.eventAlerts : edited === "on"
}

const subscriptionAlerts = (h: H, model: Model, subscription: Subscription.Subscription): Html => {
  const name = Facts.rowLabel(subscription)
  return h.keyed("div")(subscription.id, [h.Class("setting-row settings-subscription-alert")], [
    h.span([h.Class("settings-subscription-name")], [name]),
    toggle(
      h,
      "Event alerts for " + name,
      subscription.eventAlerts,
      model.busy
        ? null
        : Message.Requested({
          request: Request.SetEventAlerts({ id: subscription.id, eventAlerts: !subscription.eventAlerts })
        })
    )
  ])
}

const alerts = (h: H, model: Model, state: Ready, settings: Settings.Settings): Html => {
  const on = alertsOn(model, settings)
  return h.section([h.Class("section settings-alerts")], [
    h.div([h.Class("setting-row settings-global-alert")], [
      h.h2([h.Class("section-title")], ["Event alerts"]),
      toggle(h, "Alerts for new events", on, model.busy ? null : Message.EditedSetting({ key: eventAlertsKey, value: on ? "off" : "on" }))
    ]),
    on ? null : h.p([h.Class("line-quiet")], ["Needs-you alerts stay on."]),
    ...Result.match(state.subscriptions, {
      onFailure: (reason) => [daemonNotice(h, "Could not load the subscriptions.", reason)],
      onSuccess: (all) => {
        const open = all.filter(Facts.isOpen)
        return open.length === 0 ? [] : [
          h.h3([h.Class("subsection-title")], ["Per subscription"]),
          ...open.map((subscription) => subscriptionAlerts(h, model, subscription))
        ]
      }
    })
  ])
}

const limitCopy = {
  wakeWindow: { label: "First event window", unit: "sec" },
  backlogCount: { label: "Backlog count", unit: "events" },
  backlogAge: { label: "Backlog age", unit: "hr" },
  lifetime: { label: "Subscription lifetime", unit: "days" },
  unavailableBeforeWake: { label: "Wake after connector downtime", unit: "min" },
  maxRetryDelay: { label: "Wake retry cap", unit: "min" },
  retention: { label: "Closed retention", unit: "days" }
} as const satisfies Record<(typeof limitFields)[number]["key"], { readonly label: string; readonly unit: string }>

const limits = (h: H, model: Model, settings: Settings.Settings): Html =>
  section(h, "Default limits", [
    h.div([h.Class("settings-limit-grid")], limitFields.map((field) => {
      const id = "limit-" + field.key
      const { label, unit } = limitCopy[field.key]
      const raw = model.settings[field.key]
      const invalid = raw !== undefined && parseLimitInput(raw) === undefined
      return h.div([h.Class("settings-limit")], [
        h.label([h.Class("settings-limit-label"), h.For(id)], [label]),
        h.div([h.Class("settings-limit-quantity")], [
          h.input([
            h.Id(id),
            h.Type("text"),
            h.InputMode("numeric"),
            h.Class("input settings-limit-input"),
            h.AriaInvalid(invalid),
            h.AriaDescribedBy(invalid ? id + "-unit " + id + "-error" : id + "-unit"),
            h.Disabled(model.busy),
            h.Value(raw ?? String(field.toInput(settings.limits))),
            h.OnInput((value) => Message.EditedSetting({ key: field.key, value }))
          ]),
          h.span([h.Id(id + "-unit"), h.Class("settings-limit-unit")], [unit])
        ]),
        h.p([
          h.Id(id + "-error"),
          h.Class("settings-limit-error"),
          h.AriaLive("polite")
        ], [invalid ? "Enter a whole number above zero." : ""])
      ])
    }))
  ])

const commandText = (command: ReadonlyArray<string>): string =>
  command.map((arg) => /^[^\s"'\\]+$/.test(arg) ? arg : JSON.stringify(arg)).join(" ")

const harnesses = (h: H, settings: Settings.Settings): Html => {
  const defined = Object.entries(settings.harnesses)
  return section(h, "Harnesses", defined.length === 0
    ? [h.p([h.Class("line-quiet")], [
      "None defined. Add one with ", h.code([h.Class("mono settings-command")], ["exangelos settings harness set"]), "."
    ])]
    : defined.map(([name, harness]) => h.keyed("div")(name, [h.Class("settings-harness")], [
      h.strong([], [name]),
      h.code([h.Class("mono settings-command settings-command-block")], [commandText(harness.command)])
    ])))
}

const canSave = (model: Model, settings: Settings.Settings): boolean => {
  let changed = alertsOn(model, settings) !== settings.eventAlerts
  for (const field of limitFields) {
    const raw = model.settings[field.key]
    if (raw === undefined) continue
    const value = parseLimitInput(raw)
    if (value === undefined) return false
    if (value !== field.toInput(settings.limits)) changed = true
  }
  return changed
}

export const settings = (h: H, model: Model): ReadonlyArray<Html> => {
  const { state } = model
  const current = state._tag === "Ready" && Result.isSuccess(state.settings) ? state.settings.success : undefined
  return [
    header(h, model, "Settings"),
    h.main([h.Class("body settings-body")], [
      ...notices(h, model),
      daemon(h, model),
      ...(state._tag === "Ready" ? loadNotices(h, state) : []),
      ...(state._tag !== "Ready" || current === undefined ? [] : [
        alerts(h, model, state, current),
        limits(h, model, current),
        harnesses(h, current)
      ])
    ]),
    h.footer([h.Class("bar bar-bottom settings-actions")], [
      button(h, "Quit Exangelos", Message.Requested({ request: Request.Quit() }), { disabled: model.busy }),
      h.span([h.Class("bar-spacer")], []),
      current === undefined ? null : button(h, "Save", Message.SavedSettings(), {
        tone: "primary",
        disabled: model.busy || !canSave(model, current)
      })
    ])
  ]
}
