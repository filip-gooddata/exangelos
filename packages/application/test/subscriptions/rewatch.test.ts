import { describe, expect, it } from "@effect/vitest"
import { DateTime, Duration, Effect, Layer } from "effect"
import type { Session } from "@exangelos/domain"
import { enableConnector, importConnector, ConnectorAccess } from "@exangelos/application"
import { ConnectorFilesFake, ConnectorRuntimeFake } from "@exangelos/application/testing"
import { layerSubscriptionLocks } from "../../src/subscriptions/Locks.ts"
import { layerSubscriptionSignals } from "../../src/subscriptions/Signals.ts"
import { retarget, update } from "../../src/subscriptions/useCases/index.ts"
import { activeSubscription, catalogue, installed, name, settle, tick, withConnectorsOver, you } from "../connectors/harness.ts"

const acme = name("acme")

describe("update of an active subscription", () => {
  it.effect("reopens its Watch stream with the new parameters from the stored cursor", () =>
    withConnectorsOver(Layer.merge(layerSubscriptionLocks, layerSubscriptionSignals))(Effect.gen(function*() {
      const runtime = yield* ConnectorRuntimeFake
      yield* runtime.define(acme, { catalogue: catalogue() })
      const source = { _tag: "Directory", path: "/src/acme" } as const
      yield* (yield* ConnectorFilesFake).offer(source, installed("acme"))
      yield* enableConnector(you, acme, (yield* importConnector(you, source)).digest)
      yield* settle
      const id = yield* activeSubscription("acme", "sub_one", "c1")
      yield* (yield* ConnectorAccess.ConnectorAccess).watch(id)
      yield* settle

      yield* update(you, { id, parameters: { name: "sub_one", branch: "dev" } })
      yield* settle

      expect(yield* runtime.openStreams(acme)).toBe(1)
      expect((yield* runtime.watches(acme)).at(-1)).toEqual({
        parameters: { name: "sub_one", branch: "dev" },
        eventTypes: [tick],
        cursor: "c1",
        wakeWindow: Duration.seconds(5),
        acceptsPending: true,
        acceptsRenamed: true,
        createdAt: DateTime.makeUnsafe(0)
      })
    })))
})

it.effect("uses the current workflow hint after retargeting an open watch and preserves its checkpoint", () =>
  withConnectorsOver(Layer.merge(layerSubscriptionLocks, layerSubscriptionSignals))(Effect.gen(function*() {
    const runtime = yield* ConnectorRuntimeFake
    const slack = name("slack")
    yield* runtime.define(slack, { catalogue: catalogue() })
    const source = { _tag: "Directory", path: "/src/slack" } as const
    yield* (yield* ConnectorFilesFake).offer(source, installed("slack"))
    yield* enableConnector(you, slack, (yield* importConnector(you, source)).digest)
    yield* settle
    const id = yield* activeSubscription("slack", "sub_one", "c1")
    yield* (yield* ConnectorAccess.ConnectorAccess).watch(id)
    yield* settle
    const [regular] = yield* runtime.watches(slack)
    expect(regular).toBeDefined()
    expect(regular).not.toHaveProperty("workflowTarget")

    const workflow: Session.WorkflowRun = { harness: "t3-workflow", sessionId: "run_1/conversation-watch/wake" }
    yield* retarget(you, { id, target: { _tag: "Session", session: workflow } }, [])
    yield* settle
    const workflowWatch = { ...regular, workflowTarget: true }
    expect(yield* runtime.watches(slack)).toEqual([regular, workflowWatch])
    expect(yield* runtime.openStreams(slack)).toBe(1)

    yield* retarget(you, { id, target: { _tag: "PullOnly" } }, [])
    yield* settle
    expect(yield* runtime.watches(slack)).toEqual([regular, workflowWatch, regular])
    expect(yield* runtime.openStreams(slack)).toBe(1)
  })))
