import { BrowserRuntime } from "@effect/platform-browser"
import { TauriIpcSocket } from "@exangelos/rpc-tauri-ipc"
import { Channel, invoke, type InvokeArgs } from "@tauri-apps/api/core"
import { Effect, Layer, Option, Queue, Stream } from "effect"
import { DaemonClient, Host, Panel, PanelView } from "./index.ts"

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
          const observer = new ResizeObserver(() => {
            const height = Math.ceil(container.getBoundingClientRect().height)
            if (height > 0) Queue.offerUnsafe(queue, height)
          })
          observer.observe(container, { box: "border-box" })
          return observer
        }),
        (observer) => Effect.sync(() => observer.disconnect())
      ),
    { bufferSize: 1, strategy: "sliding" }
  ).pipe(Stream.changes)

const main = Effect.gen(function*() {
  const host = yield* Host.Host
  if ((yield* host.info).smoke) return yield* smoke
  const container = document.getElementById("panel")
  if (container === null) return
  PanelView.mount(container, yield* Panel.Panel)
  return yield* panelHeights(container).pipe(
    Stream.runForEach((height) => host.setPanelHeight(height).pipe(Effect.catch(Effect.logWarning)))
  )
}).pipe(Effect.provide(live))

BrowserRuntime.runMain(main)
