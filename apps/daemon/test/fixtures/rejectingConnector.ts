import { BunRuntime, BunStdio } from "@effect/platform-bun"
import { Effect, Layer, Schema, Stream } from "effect"
import { Catalogue, Connector } from "@exangelos/connector-sdk"

const tick = Catalogue.event("tick", { description: "Fixture tick", payload: Schema.Struct({ index: Schema.Int }) })
const connector = Connector.make({
  events: [tick],
  parameters: Catalogue.parameters({ main: "ticks", schema: Schema.Struct({ ticks: Schema.Int }) }),
  configuration: [
    Catalogue.secret("token", { label: "Token" }),
    Catalogue.text("interval", { label: "Interval", required: false })
  ],
  handlers: Effect.succeed({
    configure: (values) =>
      values.interval === "0"
        ? Effect.void
        : Effect.fail(new Connector.ConfigurationRejected({ ...(values.interval === "retry" ? { retryable: true, retryAfterSeconds: 3600 } : {}), reason: `Invalid interval ${values.interval}; token ${values.token}` })),
    describe: ({ ticks }) => Effect.succeed({ subject: `ticks:${ticks}`, label: `${ticks} ticks` }),
    watch: () => Stream.never
  })
})

Connector.serve(connector).pipe(Layer.provide(BunStdio.layer), Layer.launch, BunRuntime.runMain)
