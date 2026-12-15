import type { Catalogue, Connector } from "@exangelos/domain"
import { Option, Result } from "effect"
import type { Html } from "foldkit/html"
import { Request } from "../state/Panel.ts"
import * as Facts from "./Facts.ts"
import { type ImportKind, Message, type Model } from "./Model.ts"
import { ask, button, connectorBadge, fact, go, type H, header, iconOf, mono, section } from "./Parts.ts"

const loadedConnectors = (model: Model): Result.Result<ReadonlyArray<Connector.Status>, string> => {
  const { state } = model
  switch (state._tag) {
    case "Loading":
      return Result.fail("Asking the daemon.")
    case "DaemonNotRunning":
      return Result.fail(`The daemon is not running: ${state.message}`)
    case "Ready":
      return Result.mapError(state.connectors, (reason) => `Could not load connectors: ${reason}`)
  }
}

const connectorStatuses = {
  misconfigured: { label: "Misconfigured", order: 0, tone: "bad" },
  inert: { label: "Needs enabling", order: 1, tone: "attn" },
  failing: { label: "Failing", order: 2, tone: "bad" },
  outage: { label: "Temporarily unavailable", order: 3, tone: "attn" },
  restarting: { label: "Restarting", order: 4, tone: "attn" },
  stopped: { label: "Stopped", order: 5, tone: "off" },
  active: { label: "Active", order: 6, tone: "ok" }
} as const

type Status = keyof typeof connectorStatuses

const statusOf = (connector: Connector.Connector): Status => {
  if (connector.process === "failing") return "failing"
  if (Facts.temporaryOutage(connector)) return connector.trust === "inert" ? "inert" : "outage"
  if (
    connector.configuration._tag === "Rejected" ||
    (connector.configuration._tag === "Missing" && Facts.configurationFields(connector).some((field) => field.required))
  ) return "misconfigured"
  if (connector.trust === "inert") return "inert"
  switch (connector.process) {
    case "restarting":
      return "restarting"
    case "stopped":
      return "stopped"
    case "running":
      return "active"
  }
}

const rowReason = (connector: Connector.Connector, status: Status): string | undefined => {
  switch (status) {
    case "misconfigured":
      if (connector.configuration._tag === "Missing") return "Required settings missing"
      return connector.configuredBy === undefined
        ? "Rejected by the source"
        : `Rejected by the source · configured by ${Facts.actorName(connector.configuredBy)}`
    case "inert":
      return "Open to enable"
    case "outage":
      return "Retrying automatically"
    default:
      return undefined
  }
}

const statusLabel = (h: H, status: Status): Html => {
  const { label, tone } = connectorStatuses[status]
  return h.span([h.Class(`connector-status connector-tone-${tone}`)], [label])
}

const nameLine = (h: H, connector: Connector.Connector): Html =>
  h.span([h.Class("connector-name-line")], [
    h.span([h.Class("connector-name")], [connector.name]),
    connector.trust === "dev" ? h.span([h.Class("connector-dev")], ["DEV"]) : null,
    mono(h, connector.version, "connector-version")
  ])

const connectorRow = (h: H, model: Model, connector: Connector.Status, status: Status): Html => {
  const reason = rowReason(connector, status)
  return h.keyed("button")(connector.name, [
    h.Type("button"),
    h.Id(`connector-row-${connector.name}`),
    h.Class(`connector-row connector-tone-${connectorStatuses[status].tone}`),
    h.OnClick(go({ _tag: "Connector", name: connector.name }))
  ], [
    connectorBadge(h, connector.name, iconOf(model, [connector], connector.name)),
    h.span([h.Class("connector-row-labels")], [
      nameLine(h, connector),
      reason === undefined ? null : h.span([h.Class("connector-row-reason")], [reason]),
      h.span([h.Class("connector-row-origin")], [
        h.span([h.Class("connector-origin-label")], [Facts.originSummary(connector.origin)]),
        h.span([h.AriaHidden(true)], ["·"]),
        mono(h, Facts.shortDigest(connector.digest))
      ])
    ]),
    statusLabel(h, status),
    h.span([h.Class("connector-row-chevron"), h.AriaHidden(true)], ["›"])
  ])
}

const connectorList = (h: H, model: Model, entries: ReadonlyArray<Connector.Status>): Html => {
  if (entries.length === 0) return h.p([h.Class("quiet-line")], ["No connectors yet."])
  const rows = entries.map((connector) => ({ connector, status: statusOf(connector) }))
  rows.sort((a, b) => connectorStatuses[a.status].order - connectorStatuses[b.status].order ||
    a.connector.name.localeCompare(b.connector.name))
  return h.section(
    [h.Class("connector-list"), h.AriaLabel("Connectors")],
    rows.map(({ connector, status }) => connectorRow(h, model, connector, status))
  )
}

const connectorNotice = (h: H, tone: "bad" | "attn" | "ok" | "off", lead: string, detail?: string): Html =>
  h.div([
    h.Class(`connector-notice connector-tone-${tone}`),
    h.Role(tone === "bad" ? "alert" : "status")
  ], [
    h.strong([], [lead]),
    detail ? h.p([], [detail]) : null
  ])

const afterLead = (text: string, lead: string): string | undefined => {
  const prefix = `${lead}: `
  return text.startsWith(prefix) ? text.slice(prefix.length) : undefined
}

const importNotice = (h: H, model: Model): Html => {
  if (model.notice === null) return null
  if (model.notice.tone === "done") return connectorNotice(h, "ok", model.notice.text)
  const lead = "The import failed"
  return connectorNotice(h, "bad", lead, afterLead(model.notice.text, lead) ?? model.notice.text)
}

const importKinds: ReadonlyArray<readonly [ImportKind, string]> = [
  ["ArchiveFile", "Archive file"],
  ["HttpsLink", "HTTPS link"],
  ["Directory", "Directory"],
  ["GitRepository", "Git repository"]
]

const locationField: Record<ImportKind, { readonly label: string; readonly placeholder: string }> = {
  ArchiveFile: { label: "Path to the archive file", placeholder: "/Users/you/Downloads/connector.tar.gz" },
  HttpsLink: { label: "HTTPS link", placeholder: "https://example.com/connector.tar.gz" },
  Directory: { label: "Path to the directory", placeholder: "/Users/you/connectors/linear-issues" },
  GitRepository: { label: "Repository URL", placeholder: "https://github.com/example/exangelos-linear" }
}

const textInput = (
  h: H,
  model: Model,
  id: string,
  label: string,
  value: string,
  placeholder: string,
  toMessage: (value: string) => Message,
  submit: Message | undefined
): Html =>
  h.div([h.Class("field")], [
    h.label([h.Class("field-label"), h.For(id)], [label]),
    h.input([
      h.Id(id),
      h.Class("field-input mono"),
      h.Type("text"),
      h.Value(value),
      h.Placeholder(placeholder),
      h.Disabled(model.busy),
      h.Spellcheck(false),
      h.Autocomplete("off"),
      h.OnInput(toMessage),
      h.OnKeyDownPreventDefault((key) => key === "Enter" ? Option.fromUndefinedOr(submit) : Option.none())
    ])
  ])

const importSection = (h: H, model: Model, kind: ImportKind, submit: Message | undefined): Html =>
  h.section([h.Class("section connector-import-form"), h.AriaLabelledBy("connector-import-title")], [
    h.h2([h.Class("section-title"), h.Id("connector-import-title")], ["Import a connector"]),
    h.div([h.Class("connector-import-kinds"), h.Role("group"), h.AriaLabel("Import from")], importKinds.map(([choice, label]) =>
      h.button([
        h.Type("button"),
        h.Class("connector-import-kind"),
        h.AriaPressed(choice === kind ? "true" : "false"),
        h.Disabled(model.busy),
        ...(choice === kind ? [] : [h.OnClick(Message.ChoseImport({ kind: choice }))])
      ], [label])
    )),
    textInput(
      h,
      model,
      "import-location",
      locationField[kind].label,
      model.importLocation,
      locationField[kind].placeholder,
      (value) => Message.EditedImportLocation({ value }),
      submit
    ),
    kind === "GitRepository"
      ? textInput(h, model, "import-ref", "Ref", model.importRef, "v0.3.1", (value) => Message.EditedImportRef({ value }), submit)
      : null
  ])

const actionButton = (
  h: H,
  id: string,
  label: string,
  message: Message,
  tone: "plain" | "primary" | "danger",
  disabled: boolean
): Html =>
  h.button([
    h.Id(id),
    h.Type("button"),
    h.Class(`button button-${tone}`),
    h.Disabled(disabled),
    h.OnClick(message)
  ], [label])

const importFooter = (h: H, model: Model, submit: Message | undefined): Html =>
  h.footer([h.Class("bar bar-bottom actions connector-actions")], [
    h.span([h.Class("bar-spacer")], []),
    model.importing === null
      ? actionButton(h, "connector-import-open", "Import", Message.ChoseImport({ kind: "ArchiveFile" }), "primary", model.busy)
      : button(h, "Cancel", Message.ChoseImport({ kind: null }), { disabled: model.busy }),
    model.importing === null
      ? null
      : button(h, "Import", submit ?? Message.ChoseImport({ kind: model.importing }), {
        tone: "primary",
        disabled: submit === undefined
      })
  ])

const updateButton = (h: H, model: Model): Html => {
  const phase = model.update?.phase
  return actionButton(
    h,
    "connector-update",
    phase === "checking" ? "Checking…" : phase === "current" ? "Up to date" : "Check for updates",
    Message.Requested({ request: Request.UpdateConnectors() }),
    "plain",
    model.busy || phase === "current"
  )
}

const updateNotice = (h: H, update: Model["update"]): Html =>
  update === null || update.lines.length === 0
    ? null
    : h.div([
      h.Class(`connector-notice connector-tone-${update.phase === "failed" ? "bad" : "ok"}`),
      h.Role(update.phase === "failed" ? "alert" : "status")
    ], update.lines.map((line) => h.p([], [line])))

export const connectors = (h: H, model: Model): ReadonlyArray<Html> => {
  const loaded = loadedConnectors(model)
  const kind = model.importing
  const source = kind === null || model.busy ? undefined : Facts.importSource(kind, model.importLocation, model.importRef)
  const submit = source === undefined ? undefined : Message.Requested({ request: Request.ImportConnector({ source }) })
  return [
    header(h, model, "Connectors", true, updateButton(h, model)),
    h.main([h.Class("body connectors-body")], [
      importNotice(h, model),
      updateNotice(h, model.update),
      Result.isFailure(loaded)
        ? h.p([h.Class(model.state._tag === "Ready" ? "load-error" : "quiet-line")], [loaded.failure])
        : connectorList(h, model, loaded.success),
      kind === null ? null : importSection(h, model, kind, submit)
    ]),
    importFooter(h, model, submit)
  ]
}

const refusedDetail = (h: H, text: string): Html => {
  for (const lead of ["The source rejected this configuration", "The configuration is not valid"]) {
    const detail = afterLead(text, lead)
    if (detail !== undefined) return connectorNotice(h, "bad", lead, detail)
  }
  return connectorNotice(h, "bad", text)
}

const detailNotice = (h: H, model: Model, connector: Connector.Connector, status: Status): Html => {
  if (model.notice?.tone === "done") return connectorNotice(h, "ok", model.notice.text)
  if (model.notice?.tone === "refused") return refusedDetail(h, model.notice.text)
  if (connector.trust === "inert") {
    return connectorNotice(h, "attn", "Enabling runs this code on your Mac.", "Review the origin and SHA-256 digest below.")
  }
  if (status === "failing") return connectorNotice(h, "bad", "The connector process failed.")
  if (status === "outage" && connector.configuration._tag === "Rejected") {
    return connectorNotice(h, "attn", "The source is temporarily unavailable. Retrying automatically.", connector.configuration.reason)
  }
  if (connector.configuration._tag === "Rejected") {
    return connectorNotice(h, "bad", "Rejected by the source", connector.configuration.reason)
  }
  if (status === "misconfigured") {
    return connectorNotice(h, "bad", "Required settings missing", "Fill in the required fields below.")
  }
  return connector.catalogue === undefined
    ? connectorNotice(h, "off", "The configuration form isn’t available yet.")
    : null
}

const detailIdentity = (h: H, model: Model, connector: Connector.Status, status: Status): Html =>
  h.section([h.Class("connector-hero"), h.AriaLabel("Connector status")], [
    h.div([h.Class("connector-identity")], [
      connectorBadge(h, connector.name, iconOf(model, [connector], connector.name)),
      nameLine(h, connector),
      h.div([h.Class("connector-hero-state")], [
        statusLabel(h, status),
        connector.unavailableSince === undefined || connector.trust === "inert"
          ? null
          : h.span([h.Class("connector-unavailable")], [
            `Unavailable for ${Facts.age(model.now, connector.unavailableSince)}`
          ])
      ])
    ]),
    detailNotice(h, model, connector, status)
  ])

const fieldId = (field: Catalogue.ConfigurationField) => `configuration-${field.key}`

const fieldLabel = (h: H, field: Catalogue.ConfigurationField): Html =>
  h.label([h.Class("field-label"), h.For(fieldId(field))], [
    h.strong([], [field.label]),
    field.required ? h.span([h.Class("field-required")], ["required"]) : null
  ])

const configurationField = (h: H, model: Model, connector: Connector.Connector, field: Catalogue.ConfigurationField): Html => {
  const value = model.configuration[field.key] ?? ""
  const edit = (next: string) => Message.EditedConfiguration({ key: field.key, value: next })
  const secret = Facts.isSecretField(field)
  const stored = secret && Facts.secretStored(connector, field) === true
  const secretStatusId = `${fieldId(field)}-storage`
  return h.div([h.Class("field")], [
    fieldLabel(h, field),
    secret ? h.span([h.Class("field-status"), h.Id(secretStatusId)], [stored ? "Set · Keychain" : "Keychain"]) : null,
    field._tag === "Choice"
      ? h.select([h.Id(fieldId(field)), h.Class("field-input"), h.Disabled(model.busy), h.OnChange(edit)], [
        h.option([h.Value(""), h.Selected(value === "")], ["Choose"]),
        ...field.choices.map((choice) => h.option([h.Value(choice), h.Selected(value === choice)], [choice]))
      ])
      : h.input([
        h.Id(fieldId(field)),
        h.Class(secret ? "field-input" : "field-input mono"),
        h.Type(secret ? "password" : "text"),
        h.Value(value),
        h.Disabled(model.busy),
        h.Spellcheck(false),
        h.Autocomplete(secret ? "new-password" : "off"),
        ...(secret ? [h.AriaDescribedBy(secretStatusId)] : []),
        ...(stored ? [h.Placeholder("Type to replace it")] : []),
        h.OnInput(edit)
      ])
  ])
}

const configurationSection = (h: H, model: Model, connector: Connector.Connector): Html =>
  section(h, "Configuration", [
    h.div([h.Class("configuration-form")], [
      h.p([h.Class("quiet-line")], ["Blank fields keep saved values."]),
      ...Facts.configurationFields(connector).map((field) => configurationField(h, model, connector, field))
    ])
  ])

const sourceSection = (h: H, connector: Connector.Connector): Html => {
  const origin = Facts.originRows(connector.origin)
  const digest = connector.digest.replace(/^sha256[:-]?/, "")
  const facts = [
    ...origin.map(([label, value]) => fact(h, label === "Source" ? "Origin" : label, value, { mono: label !== "Source" })),
    fact(h, "SHA-256", h.code([
      h.Class("mono connector-digest-full"),
      h.Tabindex(0),
      h.Title("Select to copy")
    ], [digest.slice(0, 32), h.wbr([]), digest.slice(32)])),
    connector.configuredBy === undefined
      ? null
      : fact(h, "Configured by", connector.configuredBy._tag === "You" ? "You" : Facts.actorName(connector.configuredBy))
  ]
  if (connector.trust === "inert") {
    return h.section([h.Class("section connector-source"), h.AriaLabelledBy("connector-source-title")], [
      h.h2([h.Id("connector-source-title"), h.Class("section-title")], ["Source"]),
      ...facts
    ])
  }
  return h.section([h.Class("section connector-source")], [
    h.details([h.Open(connector.trust === "dev")], [
      h.summary([], [
        h.span([], ["Source"]),
        h.span([h.Class("connector-source-summary")], [origin[0]?.[1] ?? ""])
      ]),
      ...facts
    ])
  ])
}

const confirmFooter = (h: H, model: Model, request: Extract<Request, { readonly _tag: "RemoveConnector" | "DisableConnector" }>): Html => {
  const remove = request._tag === "RemoveConnector"
  const label = remove ? "Remove" : "Disable"
  return h.footer([h.Class("bar bar-bottom connector-confirm-footer")], [
    h.div([h.Class("connector-confirm"), h.Role("group"), h.AriaLabelledBy("connector-confirm-title")], [
      h.strong([h.Id("connector-confirm-title")], [`${label} ${request.name}?`]),
      h.p([], [
        remove
          ? "You would have to import it again to use it."
          : "It stops running, and its subscriptions wait until you enable it again."
      ]),
      h.div([h.Class("connector-confirm-actions")], [
        actionButton(h, "connector-confirm-keep", "Keep", Message.Dismissed(), "plain", model.busy),
        actionButton(h, "connector-confirm-commit", label, Message.Confirmed(), "danger", model.busy)
      ])
    ])
  ])
}

const detailFooter = (h: H, model: Model, connector: Connector.Connector): Html => {
  const { confirming } = model
  if (
    (confirming?._tag === "RemoveConnector" || confirming?._tag === "DisableConnector") &&
    confirming.name === connector.name
  ) return confirmFooter(h, model, confirming)
  const inert = connector.trust === "inert"
  const fields = Facts.configurationFields(connector)
  const values = Facts.filledValues(fields, model.configuration)
  return h.footer([h.Class("bar bar-bottom actions connector-actions")], [
    inert ? null : actionButton(h, "connector-disable", "Disable", Message.Requested({
      request: Request.DisableConnector({ name: connector.name })
    }), "plain", model.busy),
    actionButton(h, "connector-remove", "Remove", Message.Requested({
      request: Request.RemoveConnector({ name: connector.name })
    }), "danger", model.busy),
    h.span([h.Class("bar-spacer")], []),
    inert
      ? ask(h, model, "Enable", Request.EnableConnector({ name: connector.name, digest: connector.digest }), "primary")
      : fields.length === 0
      ? null
      : button(h, "Save", Message.Requested({ request: Request.ConfigureConnector({ name: connector.name, values }) }), {
        tone: "primary",
        disabled: Object.keys(values).length === 0 || model.busy
      })
  ])
}

export const connector = (h: H, model: Model, name: string): ReadonlyArray<Html> => {
  const loaded = loadedConnectors(model)
  const found = Result.isSuccess(loaded) ? loaded.success.find((entry) => entry.name === name) : undefined
  if (found === undefined) {
    const text = Result.isFailure(loaded) ? loaded.failure : `The daemon has no connector ${name}.`
    return [header(h, model, name), h.main([h.Class("body")], [h.p([h.Class("quiet-line")], [text])]), null]
  }
  const fields = Facts.configurationFields(found)
  return [
    header(h, model, found.name),
    h.main([h.Class("body connectors-body")], [
      detailIdentity(h, model, found, statusOf(found)),
      found.trust !== "inert" && fields.length > 0 ? configurationSection(h, model, found) : null,
      sourceSection(h, found)
    ]),
    detailFooter(h, model, found)
  ]
}
