import { describe, expect, it } from "@effect/vitest"
import { type Connector, Ids } from "@exangelos/domain"
import { Effect, Result } from "effect"
import { Scene } from "foldkit/test"
import { Request } from "../src/state/Panel.ts"
import { initial, makeUpdate, Message, type Screen } from "../src/view/Model.ts"
import { view } from "../src/view/PanelView.ts"
import * as Fixtures from "./fixtures.ts"

const update = makeUpdate(() => Effect.void)
const config = { update, view }

const makeConnector = (name: string, changes: Partial<Connector.Status> = {}): Connector.Status =>
  Fixtures.connector({ name: Ids.ConnectorName.make(name), ...changes })

const model = (connectors: ReadonlyArray<Connector.Status>, screen: Screen = { _tag: "Connectors" }) => {
  const state = Fixtures.quiet
  if (state._tag !== "Ready") throw new Error("Expected a ready fixture")
  return initial({ ...state, connectors: Result.succeed(connectors) }, Fixtures.now, screen)
}

const list = Scene.selector(".connector-list")
const statusOf = (name: string) => Scene.selector(`#connector-row-${name} .connector-status`)
const reasonOf = (name: string) => Scene.selector(`#connector-row-${name} .connector-row-reason`)

describe("connector screens", () => {
  it("uses precedence for one status, then sorts by status rank and connector name", () => {
    const rejected = { _tag: "Rejected", reason: "Source rejected the credentials" } as const
    Scene.scene(
      config,
      Scene.given(model([
        makeConnector("active-z", { trust: "dev" }),
        makeConnector("failing", { process: "failing", configuration: rejected }),
        makeConnector("stopped", { process: "stopped" }),
        makeConnector("inert", { trust: "inert", process: "stopped", configuration: { _tag: "Missing" } }),
        makeConnector("restarting", { process: "restarting" }),
        makeConnector("active-a"),
        makeConnector("misconfigured", { configuration: rejected, configuredBy: { _tag: "You" }, process: "restarting" })
      ])),
      Scene.expect(list).toHaveText(/misconfigured.*inert.*failing.*restarting.*stopped.*active-a.*active-z/s),
      Scene.expect(statusOf("misconfigured")).toHaveText("Misconfigured"),
      Scene.expect(statusOf("inert")).toHaveText("Needs enabling"),
      Scene.expect(statusOf("failing")).toHaveText("Failing"),
      Scene.expect(statusOf("restarting")).toHaveText("Restarting"),
      Scene.expect(statusOf("stopped")).toHaveText("Stopped"),
      Scene.expect(statusOf("active-a")).toHaveText("Active"),
      Scene.expect(reasonOf("misconfigured")).toHaveText("Rejected by the source · configured by you"),
      Scene.expect(reasonOf("inert")).toHaveText("Open to enable"),
      Scene.expect(reasonOf("failing")).toBeAbsent(),
      Scene.expect(Scene.selector("#connector-row-active-z .connector-dev")).toHaveText("DEV"),
      Scene.expect(Scene.selector("#connector-row-active-a .connector-dev")).toBeAbsent()
    )
  })

  it("shows a source outage the daemon retries as temporary, without a credential prompt", () => {
    const outage = makeConnector("flaky", {
      configuration: { _tag: "Rejected", reason: "Jira is unavailable (503)", retryable: true },
      configuredBy: { _tag: "You" }
    })
    const notice = Scene.selector(".connector-notice")
    Scene.scene(
      config,
      Scene.given(model([outage, makeConnector("restarting", { process: "restarting" })])),
      Scene.expect(list).toHaveText(/flaky.*restarting/s),
      Scene.expect(statusOf("flaky")).toHaveText("Temporarily unavailable"),
      Scene.expect(reasonOf("flaky")).toHaveText("Retrying automatically"),
      Scene.expect(Scene.text(/Rejected|Misconfigured/)).toBeAbsent()
    )
    Scene.scene(
      config,
      Scene.given(model([outage], { _tag: "Connector", name: outage.name })),
      Scene.expect(notice).toHaveText(/The source is temporarily unavailable\. Retrying automatically\..*Jira is unavailable \(503\)/s),
      Scene.expect(notice).toHaveAttr("role", "status"),
      Scene.expect(Scene.text(/Rejected|Misconfigured|credentials/)).toBeAbsent()
    )
    Scene.scene(
      config,
      Scene.given(model([outage], { _tag: "Main" })),
      Scene.expect(Scene.selector(".graph-outage")).toHaveText(/Temporarily unavailable.*Retrying automatically/s),
      Scene.expect(Scene.text(/Credentials rejected|Enter credentials/)).toBeAbsent()
    )
  })

  it("opens the archive form from the empty list and keeps Import disabled until the path is entered", () => {
    Scene.scene(
      config,
      Scene.given(model([])),
      Scene.expect(Scene.text("No connectors yet.")).toExist(),
      Scene.expect(Scene.selector(".connector-import-form")).toBeAbsent(),
      Scene.click(Scene.selector("#connector-import-open")),
      Scene.expect(Scene.role("button", { name: "Archive file" })).toHaveAttr("aria-pressed", "true"),
      Scene.expect(Scene.role("button", { name: "Import" })).toBeDisabled(),
      Scene.type(Scene.selector("#import-location"), "/tmp/example.tar.gz"),
      Scene.expect(Scene.role("button", { name: "Import" })).toBeEnabled()
    )
  })

  it("omits a blank configuration section and presents inert source details before Enable", () => {
    const connector = Fixtures.inertConnector
    Scene.scene(
      config,
      Scene.given(model([connector], { _tag: "Connector", name: connector.name })),
      Scene.expect(Scene.role("heading", { name: connector.name })).toExist(),
      Scene.expect(Scene.text("Configuration")).toBeAbsent(),
      Scene.expect(Scene.role("button", { name: "Save" })).toBeAbsent(),
      Scene.expect(Scene.text("Enabling runs this code on your Mac.")).toExist(),
      Scene.expect(Scene.selector(".connector-source details")).toBeAbsent(),
      Scene.expect(Scene.selector(".connector-digest-full")).toHaveText(connector.digest),
      Scene.expect(Scene.role("button", { name: "Enable" })).toBeEnabled()
    )
  })

  it("shows a replacement cue only for a known stored secret and swaps the confirmation footer", () => {
    const connector = makeConnector("configured", {
      catalogue: {
        eventTypes: [{ type: Ids.EventType.make("changed"), description: "Changed", payload: {} }],
        parameters: { main: "subject", schema: {} },
        configuration: [
          { _tag: "Secret", key: "stored", label: "Stored secret", required: true },
          { _tag: "Secret", key: "optional", label: "Optional secret", required: false }
        ]
      }
    })
    Scene.scene(
      config,
      Scene.given(model([connector], { _tag: "Connector", name: connector.name })),
      Scene.expect(Scene.selector("#configuration-stored")).toHaveAttr("type", "password"),
      Scene.expect(Scene.selector("#configuration-stored")).toHaveAttr("placeholder", "Type to replace it"),
      Scene.expect(Scene.selector("#configuration-optional")).not.toHaveAttr("placeholder"),
      Scene.expect(Scene.text("Set · Keychain")).toExist(),
      Scene.expect(Scene.role("button", { name: "Save" })).toBeDisabled(),
      Scene.click(Scene.selector("#connector-disable")),
      Scene.expect(Scene.text("Disable configured?")).toExist(),
      Scene.expect(Scene.role("button", { name: "Remove" })).toBeAbsent(),
      Scene.click(Scene.selector("#connector-confirm-keep")),
      Scene.expect(Scene.text("Disable configured?")).toBeAbsent(),
      Scene.expect(Scene.role("button", { name: "Save" })).toBeDisabled()
    )
  })
})

describe("connector update", () => {
  const request = Request.UpdateConnectors()
  const button = Scene.selector("#connector-update")
  const notice = Scene.selector(".connector-notice")
  const answered = (report: Connector.UpdateReport) => ({
    name: "Perform",
    args: { request },
    effect: Effect.succeed(Message.Updated({ report }))
  })

  it("shows busy while it checks, then only what changed and what failed", () => {
    const report: Connector.UpdateReport = {
      updated: [{ name: Ids.ConnectorName.make("slack"), from: "1.0.0", to: "1.1.0" }],
      failed: [{ name: Ids.ConnectorName.make("teams"), reason: "its files do not match the list" }]
    }
    Scene.scene(
      config,
      Scene.given(model([makeConnector("slack")])),
      Scene.expect(button).toHaveText("Check for updates"),
      Scene.expect(notice).toBeAbsent(),
      Scene.click(button),
      Scene.expect(button).toHaveText("Checking…"),
      Scene.expect(button).toBeDisabled(),
      Scene.Command.resolve(answered(report), Message.Updated({ report })),
      Scene.expect(button).toHaveText("Check for updates"),
      Scene.expect(button).toBeEnabled(),
      Scene.expect(notice).toHaveText(/slack 1\.0\.0 -> 1\.1\.0.*teams was not updated: its files do not match the list/s)
    )
  })

  it("keeps a failure that arrives while you are away until you are back on the list", () => {
    const checking = update(model([makeConnector("slack")]), Message.Requested({ request })).model
    const away = update(checking, Message.Navigated({ screen: { _tag: "Main" } })).model
    expect(away.update?.phase).toBe("checking")
    const failed = update(away, Message.Refused({ text: "The daemon is not running" })).model
    expect(failed.notice).toBeNull()
    const back = update(failed, Message.Navigated({ screen: { _tag: "Connectors" } })).model
    Scene.scene(config, Scene.given(back), Scene.expect(notice).toHaveText("The daemon is not running"))
  })

  it("confirms an up-to-date list on the button for a moment and leaves no notice", () => {
    const report: Connector.UpdateReport = { updated: [], failed: [] }
    Scene.scene(
      config,
      Scene.given(model([makeConnector("slack")])),
      Scene.click(button),
      Scene.Command.resolve(answered(report), Message.Updated({ report })),
      Scene.expect(button).toHaveText("Up to date"),
      Scene.expect(notice).toBeAbsent(),
      Scene.Command.resolve(
        { name: "ClearUpdate", effect: Effect.succeed(Message.ClearedUpdate()) },
        Message.ClearedUpdate()
      ),
      Scene.expect(button).toHaveText("Check for updates")
    )
  })
})
