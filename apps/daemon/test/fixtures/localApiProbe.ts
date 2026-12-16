import * as Fs from "node:fs/promises"
import * as Path from "node:path"
import { BunRuntime, BunStdio } from "@effect/platform-bun"
import { Effect, Layer, Schema, Stream } from "effect"
import { Catalogue, Connector } from "@exangelos/connector-sdk"

const name = Path.basename(process.cwd())
const root = Path.resolve(process.cwd(), "../..")
const activity = Catalogue.event("activity", { description: "Fixture activity", payload: Schema.Struct({}) })
const connector = Connector.make({
  events: [activity],
  parameters: Catalogue.parameters({ main: "subject", schema: Schema.Struct({
    subject: Schema.String,
    label: Schema.String,
    renamed: Schema.optionalKey(Schema.String),
    threadRootId: Schema.optionalKey(Schema.String)
  }) }),
  configuration: [
    Catalogue.secret("token", { label: "Fixture token" }),
    Catalogue.text("cachePath", { label: "Fixture cache path" })
  ],
  handlers: Effect.succeed({
    configure: () => Effect.void,
    describe: ({ subject, label, threadRootId }) => Effect.promise(async () => ({
      subject,
      label: await Fs.readFile(Path.join(root, name + "-label"), "utf8").catch(() => label),
      ...(threadRootId === undefined ? {} : { threadRootId })
    })),
    watch: ({ parameters }) => parameters.renamed === undefined
      ? Stream.never
      : Stream.concat(Stream.make(Connector.renamed(parameters.renamed)), Stream.never),
    icon: Effect.gen(function*() {
      if (name === "teams") return { mediaType: "image/svg+xml", bytes: new TextEncoder().encode("<html/>") } as const
      if (name !== "slack") return undefined
      yield* Effect.promise(() => Fs.appendFile(Path.join(root, "slack-icon-requests"), "requested\n"))
      const path = Path.join(root, "slack-icon.svg")
      yield* Effect.promise(async (signal) => {
        while (!(await Bun.file(path).exists())) {
          if (signal.aborted) return
          await Bun.sleep(20)
        }
      })
      return yield* Connector.iconFile(path)
    })
  })
})

Connector.serve(connector).pipe(Layer.provide(BunStdio.layer), Layer.launch, BunRuntime.runMain)
