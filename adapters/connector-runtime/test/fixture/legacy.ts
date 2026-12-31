import { BunRuntime, BunStdio } from "@effect/platform-bun"
import { Effect, Layer, Logger, Stream } from "effect"
import { Rpc, RpcGroup, RpcSerialization, RpcServer } from "effect/rpc"
import { ConnectorProtocol } from "@exangelos/contracts"
import { Event } from "@exangelos/domain"
import { Template } from "@exangelos/connector-template"

const { workflowTarget: _workflowTarget, ...payload } = ConnectorProtocol.Watch.payloadSchema.fields
const Watch = Rpc.make("Watch", { payload, success: Event.WatchItem, error: ConnectorProtocol.WatchError, stream: true })

/** A connector built before the Icon method: its group has only the first four. */
class Legacy extends RpcGroup.make(
  ConnectorProtocol.Handshake,
  ConnectorProtocol.Configure,
  ConnectorProtocol.Describe,
  Watch
) {}

const handlers = Legacy.toLayer({
  Handshake: () => Effect.succeed({ protocolVersion: ConnectorProtocol.version, catalogue: Template.connector.catalogue }),
  Configure: () => Effect.succeed({ _tag: "Accepted" } as const),
  Describe: () => Effect.die("unused"),
  Watch: () => Stream.make({ _tag: "End", reason: "Legacy watch ended" } as const)
})

RpcServer.layer(Legacy).pipe(
  Layer.provide(handlers),
  Layer.provide(RpcServer.layerProtocolStdio),
  Layer.provide(RpcSerialization.layerNdjson),
  Layer.provide(Layer.succeed(Logger.LogToStderr, true)),
  Layer.provide(BunStdio.layer),
  Layer.launch,
  BunRuntime.runMain
)
