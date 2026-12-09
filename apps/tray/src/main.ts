import { BrowserRuntime } from "@effect/platform-browser"
import { TauriIpcSocket } from "@exangelos/rpc-tauri-ipc"
import { Channel, invoke, type InvokeArgs } from "@tauri-apps/api/core"
import { Effect, Layer, Option, Queue, Schedule, Stream } from "effect"
import { DaemonClient, Host, Panel, PanelView } from "./index.ts"
import { screenFadeSizingAttribute } from "./view/ScreenMotion.ts"

const live = Panel.layer("5 seconds").pipe(
  Layer.provide(DaemonClient.layer),
  Layer.provide(TauriIpcSocket.layer({
    invoke: (command, args, options) => invoke(command, args as InvokeArgs, options?.headers === undefined ? undefined : { headers: options.headers }),
    makeChannel: (onMessage) => new Channel(onMessage)
  })),
  Layer.provideMerge(Host.layer(invoke))
)

const smoke = Effect.gen(function*() {
  const panel = yield* Panel.Panel
  const host = yield* Host.Host
  const loaded = yield* panel.changes.pipe(
    Stream.filter((state) => state._tag !== "Loading"),
    Stream.runHead,
    Effect.timeoutOption("10 seconds"),
    Effect.map(Option.flatten)
  )
  yield* host.smokeReport(Panel.smokeReport(Option.getOrElse(loaded, () => Panel.PanelState.Loading())))
})

const panelHeights = (container: HTMLElement) =>
  Stream.callback<number>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const measure = () => {
            const panel = container.querySelector<HTMLElement>(".panel")
            if (panel === null) return
            const body = panel.querySelector<HTMLElement>(".body")
            const clipped = body ? Math.max(0, body.scrollHeight - body.clientHeight) : 0
            const height = Math.min(660, Math.ceil(panel.getBoundingClientRect().height + clipped))
            // Keep the viewport around the outgoing visual and travelling marker.
            const wouldClipFade = container.hasAttribute(screenFadeSizingAttribute) && height < window.innerHeight
            if (height > 0 && !wouldClipFade) Queue.offerUnsafe(queue, height)
          }
          const resize = new ResizeObserver(measure)
          resize.observe(container, { box: "border-box" })
          const content = new MutationObserver(measure)
          content.observe(container, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["open", screenFadeSizingAttribute] })
          return () => {
            resize.disconnect()
            content.disconnect()
          }
        }),
        (disconnect) => Effect.sync(disconnect)
      ),
    { bufferSize: 1, strategy: "sliding" }
  ).pipe(Stream.changes)

const main = Effect.gen(function*() {
  const host = yield* Host.Host
  const info = yield* host.info
  if (info.smoke) return yield* smoke
  const container = document.getElementById("panel")
  if (container === null) return
  PanelView.mount(container, yield* Panel.Panel, { app: { version: info.version, platform: info.platform } })
  return yield* panelHeights(container).pipe(
    Stream.runForEach((height) => host.setPanelHeight(height).pipe(
      Effect.retry({ times: 2, schedule: Schedule.spaced("100 millis") }),
      Effect.catch(Effect.logWarning)
    ))
  )
}).pipe(Effect.provide(live))

BrowserRuntime.runMain(main)
