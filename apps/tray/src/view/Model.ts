import type { Connector, Limits, Settings } from "@exangelos/domain"
import { Duration, Effect, Result, Schema } from "effect"
import { Command } from "foldkit"
import type { Update } from "foldkit"
import { defineMessageUnion } from "foldkit/message"
import type { AppInfo } from "../host/Host.ts"
import { type Outcome, type PanelState, type Refusal, Request } from "../state/Panel.ts"
import { refusalText } from "./Facts.ts"

/** A value the view keeps as it came; the schema only marks its place in the model. */
const opaque = <A>(name: string) => Schema.declare((_: unknown): _ is A => true, { identifier: name })

const PanelStateSchema = opaque<PanelState>("PanelState")
const ReadyPanelStateSchema = opaque<Extract<PanelState, { _tag: "Ready" }>>("ReadyPanelState")
const RequestSchema = opaque<Request>("Request")
const UpdateReportSchema = opaque<Connector.UpdateReport>("UpdateReport")

export const Screen = Schema.TaggedUnion({
  Main: {},
  Subscription: { id: Schema.String },
  Connectors: {},
  Connector: { name: Schema.String },
  Settings: {}
})
export type Screen = typeof Screen.Type

export const ImportKind = Schema.Literals(["ArchiveFile", "HttpsLink", "Directory", "GitRepository"])
export type ImportKind = typeof ImportKind.Type

export const Notice = Schema.Struct({ tone: Schema.Literals(["refused", "done"]), text: Schema.String })
export type Notice = typeof Notice.Type

export const UpdateStatus = Schema.Struct({
  phase: Schema.Literals(["checking", "current", "updated", "failed"]),
  lines: Schema.Array(Schema.String)
})
export type UpdateStatus = typeof UpdateStatus.Type

const graphStation = {
  kind: Schema.Literals(["session", "connector"]),
  id: Schema.String,
  harness: Schema.optional(Schema.String)
}

export const Model = Schema.Struct({
  state: PanelStateSchema,
  now: Schema.Finite,
  screen: Screen,
  /** This app's version and platform, unknown until the host says. */
  app: Schema.NullOr(Schema.Struct({ version: Schema.String, platform: Schema.Literals(["macos", "linux"]) })),
  closedOpen: Schema.Boolean,
  lastKnownGraph: Schema.NullOr(ReadyPanelStateSchema),
  arrivals: Schema.Record(Schema.String, Schema.Finite),
  // One harness can disclose its members while a station independently discloses its watches.
  graphHarness: Schema.NullOr(Schema.String),
  graphExpansion: Schema.NullOr(Schema.Struct(graphStation)),
  acknowledgedOpen: Schema.Boolean,
  ackThrough: Schema.NullOr(Schema.Finite),
  retargeting: Schema.Boolean,
  daemonDetailsOpen: Schema.Boolean,
  importing: Schema.NullOr(ImportKind),
  importLocation: Schema.String,
  importRef: Schema.String,
  configuration: Schema.Record(Schema.String, Schema.String),
  settings: Schema.Record(Schema.String, Schema.String),
  confirming: Schema.NullOr(RequestSchema),
  busy: Schema.Boolean,
  notice: Schema.NullOr(Notice),
  update: Schema.NullOr(UpdateStatus),
  /** Icons the panel could not draw; their connectors show initials instead. */
  brokenIcons: Schema.Array(Schema.String)
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
  Changed: { state: PanelStateSchema },
  Ticked: { now: Schema.Finite },
  Navigated: { screen: Screen },
  ToggledClosed: {},
  ToggledGraphHarness: { harness: Schema.String },
  ToggledGraphStation: graphStation,
  ToggledAcknowledged: {},
  ToggledDaemonDetails: {},
  ClosedDaemonDetails: {},
  ChoseAckThrough: { number: Schema.Finite },
  ToggledRetarget: {},
  ChoseImport: { kind: Schema.NullOr(ImportKind) },
  EditedImportLocation: { value: Schema.String },
  EditedImportRef: { value: Schema.String },
  EditedConfiguration: { key: Schema.String, value: Schema.String },
  EditedSetting: { key: Schema.String, value: Schema.String },
  SavedSettings: {},
  Requested: { request: RequestSchema },
  Confirmed: {},
  Dismissed: {},
  Performed: { request: RequestSchema, pending: Schema.optionalKey(Schema.Boolean) },
  Updated: { report: UpdateReportSchema },
  ClearedUpdate: {},
  Refused: { text: Schema.String },
  IconFailed: { src: Schema.String }
})
export type Message = typeof Message.Type

export const initial = (
  state: PanelState,
  now: number,
  screen: Screen = { _tag: "Main" },
  app: AppInfo | null = null
): Model => ({
  state,
  now,
  screen,
  app,
  closedOpen: false,
  graphHarness: null,
  graphExpansion: null,
  arrivals: {},
  lastKnownGraph: state._tag === "Ready" && Result.isSuccess(state.subscriptions) ? state : null,
  acknowledgedOpen: false,
  ackThrough: null,
  retargeting: false,
  daemonDetailsOpen: false,
  importing: null,
  importLocation: "",
  importRef: "",
  configuration: {},
  settings: {},
  confirming: null,
  busy: false,
  notice: null,
  update: null,
  brokenIcons: []
})

const drafts = {
  ackThrough: null,
  retargeting: false,
  daemonDetailsOpen: false,
  importing: null,
  importLocation: "",
  importRef: "",
  configuration: {},
  settings: {},
  confirming: null
} as const

type LimitKey = keyof Limits.Limits

export interface LimitField {
  readonly key: LimitKey
  readonly label: string
  readonly unit: string
  readonly toInput: (limits: Limits.Limits) => number
  readonly fromInput: (value: number) => Limits.Limits[LimitKey]
}

const durationField = (key: Exclude<LimitKey, "backlogCount">, label: string, unit: string, unitMs: number): LimitField => ({
  key,
  label,
  unit,
  toInput: (limits) => Math.round(Duration.toMillis(limits[key]) / unitMs),
  fromInput: (value) => Duration.millis(value * unitMs)
})

/** The default limits as you edit them, each in the unit it is usually thought of in. */
export const limitFields: ReadonlyArray<LimitField> = [
  durationField("wakeWindow", "First event window", "seconds", 1_000),
  { key: "backlogCount", label: "Backlog count", unit: "events", toInput: (l) => l.backlogCount, fromInput: (v) => v },
  durationField("backlogAge", "Backlog age", "hours", 3_600_000),
  durationField("lifetime", "Subscription lifetime", "days", 86_400_000),
  durationField("unavailableBeforeWake", "Wake after connector downtime", "minutes", 60_000),
  durationField("maxRetryDelay", "Wake retry cap", "minutes", 60_000),
  durationField("retention", "Closed retention", "days", 86_400_000)
]

export const eventAlertsKey = "eventAlerts"

export const parseLimitInput = (raw: string): number | undefined => {
  const value = Number(raw.trim())
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** The settings with your edits applied, or the label of the first field that holds no whole number above zero. */
export const editedSettings = (current: Settings.Settings, edits: Readonly<Record<string, string>>): Result.Result<Settings.Settings, string> => {
  let limits: Limits.Limits = current.limits
  for (const field of limitFields) {
    const raw = edits[field.key]
    if (raw === undefined) continue
    const value = parseLimitInput(raw)
    if (value === undefined) return Result.fail(field.label)
    limits = { ...limits, [field.key]: field.fromInput(value) }
  }
  const alerts = edits[eventAlertsKey]
  return Result.succeed({ ...current, eventAlerts: alerts === undefined ? current.eventAlerts : alerts === "on", limits })
}

/** The drafts a finished request used up; every other draft stays as you left it. */
const settled = (request: Request): Partial<Model> => {
  switch (request._tag) {
    case "Ack":
      return { ackThrough: null }
    case "Retarget":
      return { retargeting: false }
    case "ImportConnector":
      return { importing: null, importLocation: "", importRef: "" }
    case "ConfigureConnector":
      return { configuration: {} }
    case "SetSettings":
      return { settings: {} }
    default:
      return {}
  }
}

const checking: UpdateStatus = { phase: "checking", lines: [] }

const updateStatus = ({ failed, unreachable, updated }: Connector.UpdateReport): UpdateStatus => {
  const lines = [
    ...updated.map(({ from, name, to }) => `${name} ${from} -> ${to}`),
    ...failed.map(({ name, reason }) => `${name} was not updated: ${reason}`),
    ...(unreachable === undefined ? [] : [`The list of official connectors could not be read: ${unreachable}`])
  ]
  return {
    phase: failed.length > 0 || unreachable !== undefined ? "failed" : lines.length > 0 ? "updated" : "current",
    lines
  }
}

const reported = (outcome: Outcome): outcome is Connector.UpdateReport => outcome !== undefined

const needsConfirming = (request: Request): boolean =>
  request._tag === "Cancel" || request._tag === "RemoveConnector" || request._tag === "DisableConnector"

const doneText = (request: Request): string | null => {
  switch (request._tag) {
    case "ImportConnector":
      return "Imported."
    case "ConfigureConnector":
    case "SetSettings":
      return "Saved."
    default:
      return null
  }
}

/** Remember which live subscriptions acquired an event, to animate the corresponding routes once. */
const arrivals = (model: Model, state: PanelState): Model["arrivals"] => {
  const prior = model.lastKnownGraph
  if (state._tag !== "Ready" || Result.isFailure(state.subscriptions) || prior === null || Result.isFailure(prior.subscriptions)) {
    return model.arrivals
  }
  const numbers = new Map(prior.subscriptions.success.map((item) => [item.id, item.lastNumber]))
  return Object.fromEntries(state.subscriptions.success.flatMap((item) => {
    const existing = numbers.get(item.id)
    const previousArrival = model.arrivals[item.id]
    const latest = existing !== undefined && item.lastNumber > existing ? item.lastNumber : previousArrival
    return latest === undefined ? [] : [[item.id, latest]]
  }))
}

/** The update for a panel whose actions run through `perform`; the view itself never calls the daemon or the host. */
export const makeUpdate = (perform: (request: Request) => Effect.Effect<Outcome, Refusal>) => {
  const Perform = Command.define("Perform", {
    args: { request: RequestSchema },
    messages: [Message.Performed, Message.Updated, Message.Refused],
    execute: ({ request }) =>
      perform(request).pipe(
        Effect.map((outcome) => reported(outcome) ? Message.Updated({ report: outcome }) : Message.Performed({ request })),
        Effect.catch((refusal: Refusal) =>
          Effect.succeed(request._tag === "ConfigureConnector" && refusal._tag === "ConfigurationRejected" && refusal.retryable
            ? Message.Performed({ request, pending: true })
            : Message.Refused({ text: refusalText(refusal) })))
      )
  })

  const ClearUpdate = Command.define("ClearUpdate", {
    messages: [Message.ClearedUpdate],
    execute: Effect.sleep(Duration.seconds(2)).pipe(Effect.as(Message.ClearedUpdate()))
  })

  const run = (model: Model, request: Request): Update.Return<Model, Message> => ({
    model: { ...model, confirming: null, busy: true, notice: null, update: request._tag === "UpdateConnectors" ? checking : null },
    commands: [Perform({ request })]
  })

  return (model: Model, message: Message): Update.Return<Model, Message> =>
    Message.match<Update.Return<Model, Message>>(message, {
      Changed: ({ state }) => ({
        model: {
          ...model,
          state,
          arrivals: arrivals(model, state),
          lastKnownGraph: state._tag === "Ready" && Result.isSuccess(state.subscriptions) ? state : model.lastKnownGraph
        }
      }),
      Ticked: ({ now }) => ({ model: { ...model, now } }),
      Navigated: ({ screen }) => ({
        model: {
          ...model,
          ...drafts,
          screen,
          notice: null,
          update: model.screen._tag === "Connectors" && model.update?.phase !== "checking" ? null : model.update,
          acknowledgedOpen: false
        }
      }),
      ToggledGraphHarness: ({ harness }) => ({
        model: {
          ...model,
          graphHarness: model.graphHarness === harness ? null : harness,
          graphExpansion: model.graphExpansion?.harness === model.graphHarness ? null : model.graphExpansion
        }
      }),
      ToggledGraphStation: ({ kind, id, harness }) => ({
        model: {
          ...model,
          graphExpansion: model.graphExpansion?.kind === kind && model.graphExpansion.id === id
            ? null
            : { kind, id, ...(harness === undefined ? {} : { harness }) }
        }
      }),
      ToggledClosed: () => ({ model: { ...model, closedOpen: !model.closedOpen } }),
      IconFailed: ({ src }) =>
        ({ model: model.brokenIcons.includes(src) ? model : { ...model, brokenIcons: [...model.brokenIcons, src] } }),
      ToggledAcknowledged: () => ({ model: { ...model, acknowledgedOpen: !model.acknowledgedOpen } }),
      ChoseAckThrough: ({ number }) => ({ model: { ...model, ackThrough: model.ackThrough === number ? null : number } }),
      ToggledDaemonDetails: () => ({ model: { ...model, daemonDetailsOpen: !model.daemonDetailsOpen } }),
      ClosedDaemonDetails: () => ({ model: { ...model, daemonDetailsOpen: false } }),
      ToggledRetarget: () => ({ model: { ...model, retargeting: !model.retargeting } }),
      ChoseImport: ({ kind }) => ({ model: { ...model, importing: kind, importLocation: "", importRef: "", notice: null } }),
      EditedImportLocation: ({ value }) => ({ model: { ...model, importLocation: value } }),
      EditedImportRef: ({ value }) => ({ model: { ...model, importRef: value } }),
      EditedConfiguration: ({ key, value }) => ({
        model: { ...model, configuration: { ...model.configuration, [key]: value } }
      }),
      EditedSetting: ({ key, value }) => ({ model: { ...model, settings: { ...model.settings, [key]: value } } }),
      SavedSettings: () => {
        if (model.state._tag !== "Ready" || Result.isFailure(model.state.settings)) return { model }
        return Result.match(editedSettings(model.state.settings.success, model.settings), {
          onSuccess: (settings) => run(model, Request.SetSettings({ settings })),
          onFailure: (label) => ({
            model: { ...model, notice: { tone: "refused", text: `${label} takes a whole number above zero.` } }
          })
        })
      },
      Requested: ({ request }) =>
        model.busy
          ? { model }
          : needsConfirming(request)
          ? { model: { ...model, confirming: request, notice: null } }
          : run(model, request),
      Confirmed: () => (model.confirming === null || model.busy ? { model } : run(model, model.confirming)),
      Dismissed: () => ({ model: { ...model, confirming: null } }),
      Performed: ({ request, pending }) => {
        const text = pending ? null : doneText(request)
        return {
          model: {
            ...model,
            ...settled(request),
            busy: false,
            notice: text === null ? null : { tone: "done", text },
            screen: request._tag === "RemoveConnector" ? { _tag: "Connectors" } : model.screen
          }
        }
      },
      Updated: ({ report }) => {
        const update = updateStatus(report)
        return {
          model: { ...model, busy: false, update },
          commands: update.phase === "current" ? [ClearUpdate()] : []
        }
      },
      ClearedUpdate: () => ({ model: model.update?.phase === "current" ? { ...model, update: null } : model }),
      Refused: ({ text }) => ({
        model: model.update?.phase === "checking"
          ? { ...model, busy: false, update: { phase: "failed", lines: [text] } }
          : { ...model, busy: false, notice: { tone: "refused", text } }
      })
    })
}
