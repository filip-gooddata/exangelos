import { describe, expect, it } from "@effect/vitest"
import { DaemonContract } from "@exangelos/contracts"
import { Ids, Limits, type Session, Settings } from "@exangelos/domain"
import { Duration, Effect, Result } from "effect"
import { Scene } from "foldkit/test"
import { Request } from "../src/state/Panel.ts"
import { editedSettings, eventAlertsKey, initial, makeUpdate, Message } from "../src/view/Model.ts"
import { iconOf } from "../src/view/Parts.ts"
import { view } from "../src/view/PanelView.ts"
import * as Fixtures from "./fixtures.ts"

const update = makeUpdate(() => Effect.void)
const ready = initial(Fixtures.quiet, Fixtures.now)
const id = Ids.SubscriptionId.make("sub_7f3k")

describe("panel update", () => {
  it.effect("clears the saved draft and leaves retry feedback to live connector status", () =>
    Effect.gen(function*() {
      const save = makeUpdate(() => Effect.fail(new DaemonContract.ConfigurationRejected({ reason: "offline", retryable: true })))
      const request = Request.ConfigureConnector({ name: Ids.ConnectorName.make("jira"), values: { token: "value" } })
      const editing = save(ready, Message.EditedConfiguration({ key: "token", value: "value" })).model
      const saving = save(editing, Message.Requested({ request }))
      const command = saving.commands?.[0]
      if (!command) throw new Error("Missing save command")
      const result = yield* command.effect
      const saved = save(saving.model, result).model
      expect(saved.configuration).toEqual({})
      expect(saved.busy).toBe(false)
      expect(saved.notice).toBeNull()
    }))

  it("asks before cancelling and runs the request once you confirm", () => {
    const asked = update(ready, Message.Requested({ request: Request.Cancel({ id }) }))
    expect(asked.model.confirming?._tag).toBe("Cancel")
    expect(asked.commands ?? []).toHaveLength(0)

    const confirmed = update(asked.model, Message.Confirmed())
    expect(confirmed.model.confirming).toBeNull()
    expect(confirmed.model.busy).toBe(true)
    expect(confirmed.commands).toHaveLength(1)
  })

  it("sends the opposite of a subscription's alerts from its switch in Settings, without asking", () => {
    const turnOff = Request.SetEventAlerts({ id, eventAlerts: false })
    Scene.scene(
      { update, view },
      Scene.given(initial(Fixtures.quiet, Fixtures.now, { _tag: "Settings" })),
      Scene.click(Scene.label("Event alerts for Fix flaky checkout test")),
      Scene.Command.resolve(
        { name: "Perform", args: { request: turnOff }, effect: Effect.succeed(Message.Performed({ request: turnOff })) },
        Message.Performed({ request: turnOff })
      ),
      Scene.Command.expectNone()
    )
  })

  it("refuses to save a limit that is not a whole number above zero", () => {
    const edited = update(ready, Message.EditedSetting({ key: "backlogCount", value: "0" }))
    const saved = update(edited.model, Message.SavedSettings())
    expect(saved.model.notice).toEqual({ tone: "refused", text: "Backlog count takes a whole number above zero." })
    expect(saved.commands ?? []).toHaveLength(0)
  })

  it("goes back to the list once a removal is done", () => {
    const onConnector = initial(Fixtures.needsYou, Fixtures.now, { _tag: "Connector", name: "jira" })
    const done = update(onConnector, Message.Performed({ request: Request.RemoveConnector({ name: Ids.ConnectorName.make("jira") }) }))
    expect(done.model.screen).toEqual({ _tag: "Connectors" })
    expect(done.model.busy).toBe(false)
  })

  it("keeps unsaved limits when a subscription's alerts switch finishes", () => {
    const editing = update(initial(Fixtures.quiet, Fixtures.now, { _tag: "Settings" }), Message.EditedSetting({ key: "backlogCount", value: "30" })).model
    const request = Request.SetEventAlerts({ id: Ids.SubscriptionId.make("sub_7f3k"), eventAlerts: false })
    expect(update(editing, Message.Performed({ request })).model.settings).toEqual({ backlogCount: "30" })
    expect(update(editing, Message.Performed({ request: Request.SetSettings({ settings: Settings.initial }) })).model.settings).toEqual({})
  })
})

describe("editedSettings", () => {
  it("reads each edit in its field's unit and keeps what you did not touch", () => {
    const result = editedSettings(Settings.initial, { wakeWindow: " 10 ", [eventAlertsKey]: "on" })
    const settings = Result.getOrThrow(result)
    expect(Duration.toMillis(settings.limits.wakeWindow)).toBe(10_000)
    expect(settings.limits.backlogCount).toBe(Limits.defaults.backlogCount)
    expect(settings.eventAlerts).toBe(true)
  })

  it("names the first field that holds no whole number", () => {
    expect(editedSettings(Settings.initial, { backlogAge: "1.5" })).toEqual(Result.fail("Backlog age"))
  })
})

describe("panel view", () => {
  it("hides only the watched root in graph and closed rows, including hover text", () => {
    const state = Fixtures.quiet
    if (state._tag !== "Ready") throw new Error("Missing graph fixture")
    const conversation = {
      connector: Ids.ConnectorName.make("teams"),
      threadRootId: "1763221545123",
      label: "Follow-up for 1763221545123 · Release 1763221545999",
      intent: "Watch 1763221545123 and check archived message 1763221545999"
    }
    const subscriptions = Result.getOrThrow(state.subscriptions).map(watch =>
      watch.id === "sub_7f3k" || watch.id === "sub_a3lr" ? { ...watch, ...conversation } : watch)
    const titles = Fixtures.titles.map(target => ({ ...target, title: "Watch Teams thread 1763221545123 for order 1763221545999" }))
    const endpoint = "Watch Teams thread for order 1763221545999"
    const title = "Follow-up for this thread · Release 1763221545999"
    const purpose = "Watch this thread and check archived message 1763221545999"
    Scene.scene(
      { update, view },
      Scene.given(initial({ ...state, subscriptions: Result.succeed(subscriptions), titles: Result.succeed(titles) }, Fixtures.now)),
      Scene.expect(Scene.role("button", { name: endpoint })).toExist(),
      Scene.click(Scene.role("button", { name: "teams" })),
      Scene.expect(Scene.selector("#graph-watch-sub_7f3k .graph-watch-facts span[title]")).toHaveText(endpoint),
      Scene.expect(Scene.title(endpoint)).toHaveText(endpoint),
      Scene.expect(Scene.selector("#graph-watch-sub_7f3k .graph-watch-context")).toHaveText(/T3 Code · Watch Teams thread for order 1763221545999/),
      Scene.expect(Scene.selector("#graph-watch-sub_7f3k .graph-watch-title")).toHaveText(title),
      Scene.expect(Scene.selector("#graph-watch-sub_7f3k .graph-watch-subject")).toHaveText(purpose),
      Scene.expect(Scene.selector("#graph-watch-sub_7f3k .graph-watch-context")).toHaveText(/Follow-up for this thread · Release 1763221545999.*Watch this thread and check archived message 1763221545999/),
      Scene.click(Scene.selector(".closed .disclosure")),
      Scene.expect(Scene.selector("#closed-watch-sub_a3lr .row-label")).toHaveText(title),
      Scene.expect(Scene.title(title + "\n" + purpose)).toExist()
    )
  })

  it("opens a session station to display the watches and keeps the full identity for focus", () => {
    Scene.scene(
      { update, view },
      Scene.given(ready),
      Scene.expect(Scene.text("Fix flaky checkout test")).toBeAbsent(),
      Scene.click(Scene.role("button", { name: "Checkout CI cleanup" })),
      Scene.expect(Scene.selector('.graph-watch[data-graph-harness="t3"]')).toExist(),
      Scene.expect(Scene.text("Fix flaky checkout test")).toExist(),
      Scene.expect(Scene.text("Waiting on checks and review for the checkout test fix.")).toExist(),
      Scene.expect(Scene.title("T3 Code session 5c1e0a4f-2b7d-4e19-9a63-0f8d2c41b7e5")).toHaveText(/Checkout CI cleanup/),
      Scene.expect(Scene.text("b81f3d02…")).toExist(),
      Scene.expect(Scene.text("Slack #releases")).toExist()
    )
  })

  it("groups repeated harnesses, aggregates their watches and discloses a member in place", () => {
    const group = Scene.role("button", { name: "T3 Code · 8 sessions" })
    const session = Scene.role("button", { name: "MCMIC-4471: Fix AI draft insights for long titles" })
    const alert = Scene.selector(".graph-harness-group .graph-alert")
    const githubWatches = JSON.stringify(Array.from({ length: 8 }, (_, index) => `sub_many${index}x${index < 4 ? 1 : 0}`))
    const aggregate = Scene.selector(`.graph-route[data-graph-watches='${githubWatches}']`)
    Scene.scene(
      { update, view },
      Scene.given(initial(Fixtures.manySessions, Fixtures.now)),
      Scene.expect(group).toExist(),
      Scene.expect(Scene.role("button", { name: "b81f3d02…" })).toExist(),
      Scene.expect(Scene.role("button", { name: "019a4c2e…" })).toExist(),
      Scene.expect(session).toBeAbsent(),
      Scene.expect(aggregate).toExist(),
      Scene.expect(alert).toHaveText(/Not answering.*0aa23a09.*Retrying wake/),
      Scene.click(group),
      Scene.expect(alert).toBeAbsent(),
      Scene.expect(aggregate).toBeAbsent(),
      Scene.expect(Scene.selector(".graph-group-member .graph-alert")).toHaveText(/Not answering/),
      Scene.expect(session).toExist(),
      Scene.click(session),
      Scene.expect(Scene.role("button", { name: /Example watch 1\.1/ })).toExist(),
      Scene.click(group),
      Scene.expect(session).toBeAbsent(),
      Scene.expect(Scene.role("button", { name: /Example watch 1\.1/ })).toBeAbsent(),
      Scene.expect(alert).toExist()
    )
  })

  it("keeps an independently expanded connector open while toggling a harness", () => {
    const group = Scene.role("button", { name: "T3 Code · 8 sessions" })
    const connector = Scene.role("button", { name: "file-watch" })
    const watch = Scene.role("button", { name: /Example watch 10\.1/ })
    Scene.scene(
      { update, view },
      Scene.given(initial(Fixtures.manySessions, Fixtures.now)),
      Scene.click(connector),
      Scene.expect(Scene.selector("#graph-watch-sub_many8x1 .graph-watch-facts")).toHaveText(/b81f3d02…/),
      Scene.expect(Scene.selector("#graph-watch-sub_many9x0 .graph-watch-facts")).toHaveText(/019a4c2e…/),
      Scene.expect(watch).toExist(),
      Scene.click(group),
      Scene.expect(watch).toExist(),
      Scene.click(group),
      Scene.expect(watch).toExist()
    )
  })

  it("counts affected sessions on a collapsed harness when several are retrying", () => {
    const state = Fixtures.manySessions
    if (state._tag !== "Ready") throw new Error("Missing many-session graph fixture")
    const details = Result.getOrThrow(state.details)
    const retry = details.find(({ subscription }) => subscription.id === "sub_many7x0")!.wakes[0]!
    const updated = details.map((detail) => detail.subscription.id === "sub_many0x0"
      ? { ...detail, wakes: [{ ...retry, subscription: detail.subscription.id }] }
      : detail)
    Scene.scene(
      { update, view },
      Scene.given(initial({ ...state, details: Result.succeed(updated) }, Fixtures.now)),
      Scene.expect(Scene.selector(".graph-harness-group .graph-alert")).toHaveText(/2 sessions not answering.*Retrying wakes/)
    )
  })

  it("shows a connector's logo where it has one and its initials where it has none", () => {
    Scene.scene(
      { update, view },
      Scene.given(ready),
      Scene.expect(Scene.selector("img.badge-logo")).toExist(),
      Scene.expect(Scene.text("SL")).toExist()
    )
  })

  it("badges each workflow subscription according to its own wake target", () => {
    const state = Fixtures.quiet
    if (state._tag !== "Ready") throw new Error("Missing graph fixture")
    const wakeTarget: Session.WorkflowRun = { harness: "t3-workflow", sessionId: "run-123/pr-drive/wake" }
    const subscriptions = Result.getOrThrow(state.subscriptions).map((subscription) => {
      switch (subscription.id) {
        case "sub_7f3k":
        case "sub_a3lr":
        case "sub_s1ck":
          return { ...subscription, wakeTarget }
        case "sub_2m9x":
          return { ...subscription, wakeTarget: { ...wakeTarget, harness: "t3" as const }, intent: "Drive the workflow" }
        default:
          return subscription
      }
    })
    const model = initial({ ...state, subscriptions: Result.succeed(subscriptions) }, Fixtures.now)
    const logo = (parent: string) => Scene.selector(`${parent} .workflow-connector img.badge-logo`)
    const badge = (parent: string) => Scene.selector(`${parent} .workflow-badge`)
    Scene.scene(
      { update, view },
      Scene.given(model),
      Scene.expect(Scene.selector(".graph-connector .workflow-badge")).toBeAbsent(),
      Scene.click(Scene.role("button", { name: "github-pr" })),
      Scene.expect(logo("#graph-watch-sub_7f3k")).toExist(),
      Scene.expect(Scene.role("img", { name: "Workflow subscription" })).toExist(),
      Scene.expect(badge("#graph-watch-sub_7f3k")).toHaveAttr("aria-hidden", "true"),
      Scene.expect(badge("#graph-watch-sub_2m9x")).toBeAbsent(),
      Scene.click(Scene.role("button", { name: "jira" })),
      Scene.expect(Scene.selector("#graph-watch-sub_e0pz")).toExist(),
      Scene.expect(badge("#graph-watch-sub_e0pz")).toBeAbsent(),
      Scene.click(Scene.role("button", { name: "slack" })),
      Scene.expect(Scene.selector("#graph-watch-sub_s1ck .workflow-connector .badge-connector")).toHaveText("SL"),
      Scene.expect(badge("#graph-watch-sub_s1ck")).toExist(),
      Scene.click(Scene.selector(".closed .disclosure")),
      Scene.expect(logo("#closed-watch-sub_a3lr")).toExist(),
      Scene.expect(badge("#closed-watch-sub_k7vy")).toBeAbsent(),
      Scene.click(Scene.selector("#closed-watch-sub_a3lr")),
      Scene.expect(logo(".detail-endpoint-connector")).toExist(),
      Scene.expect(badge(".detail-endpoint-connector")).toExist()
    )

    const src = iconOf(model, Result.getOrThrow(state.connectors), "github-pr")
    expect(src).toBeDefined()
    const detail = initial(model.state, Fixtures.now, { _tag: "Subscription", id })
    const broken = update(detail, Message.IconFailed({ src: src! })).model
    Scene.scene(
      { update, view },
      Scene.given(broken),
      Scene.expect(Scene.selector(".detail-endpoint-connector .badge-connector")).toHaveText("GP"),
      Scene.expect(badge(".detail-endpoint-connector")).toExist()
    )
  })

  it("draws initials for a connector whose logo failed to load", () => {
    const connectors = Result.getOrThrow((Fixtures.quiet as Extract<typeof Fixtures.quiet, { _tag: "Ready" }>).connectors)
    const src = iconOf(ready, connectors, "github-pr")
    expect(src).toBeDefined()
    const broken = update(ready, Message.IconFailed({ src: src! })).model
    expect(iconOf(broken, connectors, "github-pr")).toBeUndefined()
    expect(iconOf(broken, connectors, "jira")).toBeDefined()
    Scene.scene({ update, view }, Scene.given(broken), Scene.expect(Scene.text("GP")).toExist())
  })
})
