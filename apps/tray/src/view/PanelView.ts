import { Effect, Schema, Stream } from "effect"
import { Runtime, Subscription } from "foldkit"
import type { Html } from "foldkit/html"
import type { AppInfo } from "../host/Host.ts"
import { type Outcome, PanelState, type Refusal, type Request } from "../state/Panel.ts"
import type { Selection } from "./GraphLayout.ts"
import { connectGraphMotion } from "./GraphMotion.ts"
import { main } from "./Main.ts"
import { connectPanelInteraction } from "./PanelInteraction.ts"
import { connectScreenMotion } from "./ScreenMotion.ts"
import { initial, makeUpdate, Message, Model, type Screen } from "./Model.ts"
import type { H } from "./Parts.ts"
import { connector, connectors } from "./Connectors.ts"
import { settings } from "./Settings.ts"
import { subscription } from "./Subscription.ts"

/** What the view needs from the Panel service. */
export interface Source {
  readonly changes: Stream.Stream<PanelState>
  readonly perform: (request: Request) => Effect.Effect<Outcome, Refusal>
}

export interface Options {
  /** A fixed time; the clock then never moves. */
  readonly now?: number
  readonly screen?: Screen
  readonly expandedStation?: Selection
  /** This app's version, which the footer shows and the daemon's is compared with, and the platform that decides how it updates. */
  readonly app?: AppInfo
}

const screen = (h: H, model: Model): ReadonlyArray<Html> => {
  switch (model.screen._tag) {
    case "Main":
      return main(h, model)
    case "Subscription":
      return subscription(h, model, model.screen.id)
    case "Connectors":
      return connectors(h, model)
    case "Connector":
      return connector(h, model, model.screen.name)
    case "Settings":
      return settings(h, model)
  }
}

export const view = (model: Model, h: H): Html => h.div([
  h.Class("panel"),
  h.DataAttribute("screen", model.screen._tag),
  h.DataAttribute("state", model.state._tag),
  h.DataAttribute("connector", model.screen._tag === "Connector" ? model.screen.name : ""),
  h.DataAttribute("import", model.importing ?? ""),
  h.DataAttribute("confirm", model.confirming?._tag ?? ""),
  h.DataAttribute("retarget", model.retargeting ? "open" : "")
], [...screen(h, model)])

const closeDaemonDetails = () => Stream.merge(
  Stream.fromEventListener<PointerEvent>(document, "pointerdown").pipe(
    Stream.filter((event) => !(event.target instanceof Element && event.target.closest(".settings-daemon-info")))
  ),
  Stream.fromEventListener<KeyboardEvent>(document, "keydown").pipe(
    Stream.filter((event) => event.key === "Escape"),
    Stream.tap((event) => Effect.sync(() => {
      event.preventDefault()
      document.getElementById("settings-daemon-details-button")?.focus({ preventScroll: true })
    }))
  )
).pipe(Stream.map(() => Message.ClosedDaemonDetails()))

const tick = "30 seconds"

/** Mounts the panel in `container`: it redraws on every state from `source` and sends your actions to `source.perform`. */
export const mount = (container: HTMLElement | null, source: Source, options: Options = {}): void => {
  if (container === null) return
  // Foldkit replaces its mount target. Keep the host element for height and DOM observers.
  const target = document.createElement("div")
  target.id = `${container.id || "panel"}-app`
  container.append(target)
  const motion = connectScreenMotion(container)
  const disconnect = connectPanelInteraction(container, motion.animate)
  const disconnectGraph = connectGraphMotion(container)
  window.addEventListener("pagehide", () => {
    disconnect()
    disconnectGraph()
    motion.disconnect()
  }, { once: true })
  const update = makeUpdate(source.perform)
  Runtime.run(Runtime.makeElement({
    Model,
    init: () => ({
      model: {
        ...initial(PanelState.Loading(), options.now ?? Date.now(), options.screen, options.app),
        graphExpansion: options.expandedStation ?? null
      }
    }),
    update: (model, message) => {
      const result = update(model, message)
      if (model.screen._tag !== result.model.screen._tag) motion.prepare(model.screen, result.model.screen)
      return result
    },
    view,
    container: target,
    subscriptions: Subscription.make<Model, Message>()((entry) => ({
      panel: Subscription.persistentEntry(Stream.map(source.changes, (state) => Message.Changed({ state }))),
      daemonDetails: entry({ open: Schema.Boolean }, {
        modelToDependencies: (model) => ({ open: model.daemonDetailsOpen }),
        dependenciesToStream: ({ open }) => open ? closeDaemonDetails() : Stream.never
      }),
      clock: Subscription.persistentEntry(
        options.now === undefined ? Stream.map(Stream.tick(tick), () => Message.Ticked({ now: Date.now() })) : Stream.never
      )
    }))
  }))
}
