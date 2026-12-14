import { describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, Layer, Option } from "effect"
import { TestClock } from "effect/testing"
import { ConnectorAccess, layerConnectors, SubscriptionRepository } from "@exangelos/application"
import {
  layerAlertSink,
  layerConnectorFiles,
  layerConnectorRuntime,
  layerRepositories,
  layerSecretStore,
  layerServiceManager,
  layerSettingsStore,
  layerSubscriptionIntake,
  ConnectorFilesFake,
  ConnectorRuntimeFake
} from "@exangelos/application/testing"
import { activeSubscription, catalogue, connectorOf, installed, name, settle, storeConnector } from "./harness.ts"

const github = name("github-pr")
const built = { name: github, version: "1.0.0", digest: "sha256-1.0.0" }
const listed = (version: string) => ({ name: github, version, digest: `sha256-${version}` })
const files = (version: string) => ({ ...installed("github-pr", `sha256-${version}`), version })

const ports = Layer.mergeAll(
  layerRepositories,
  layerConnectorRuntime,
  layerConnectorFiles([built]),
  layerSecretStore,
  layerSettingsStore(),
  layerAlertSink,
  layerSubscriptionIntake,
  layerServiceManager({ method: "launch-agent", installed: true, running: true })
)

const daemonRun = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.flatMap(Layer.build(layerConnectors), (context) => Effect.provide(effect, context)))

const seed = Effect.gen(function*() {
  yield* (yield* ConnectorRuntimeFake).define(github, { catalogue: catalogue() })
  yield* (yield* ConnectorFilesFake).put(files("1.0.0"))
  yield* storeConnector({
    name: github,
    version: "1.0.0",
    origin: { _tag: "Official", version: "1.0.0" },
    digest: "sha256-1.0.0",
    trust: "enabled",
    configuration: { _tag: "Set" },
    process: "stopped"
  })
  yield* activeSubscription("github-pr", "sub_one", "cursor-3")
})

const publish = (version: string) =>
  Effect.gen(function*() {
    const fake = yield* ConnectorFilesFake
    yield* fake.publish(files(version))
    yield* fake.setOffer([listed(version)])
  })

const update = (wanted: Option.Option<typeof github> = Option.none()) =>
  Effect.flatMap(ConnectorAccess.ConnectorAccess, (access) => access.update(wanted))

describe("updating an official connector from the signed list", () => {
  it.effect("installs a newer listed version, reports it and keeps the subscription cursor", () =>
    Effect.provide(
      Effect.gen(function*() {
        yield* seed
        yield* daemonRun(Effect.gen(function*() {
          yield* settle
          yield* publish("1.1.0")

          expect(yield* update()).toEqual({ updated: [{ name: github, from: "1.0.0", to: "1.1.0" }], failed: [] })
          expect(yield* connectorOf("github-pr")).toMatchObject({
            version: "1.1.0",
            digest: "sha256-1.1.0",
            origin: { _tag: "Official", version: "1.1.0" },
            trust: "enabled",
            process: "running"
          })
          const subscriptions = yield* Effect.flatMap(SubscriptionRepository.SubscriptionRepository, (r) => r.list({ connector: github }))
          expect(subscriptions.map((subscription) => subscription.cursor)).toEqual(["cursor-3"])

          expect(yield* update()).toEqual({ updated: [], failed: [] })
        }))
      }),
      ports
    ))

  it.effect("never goes back to an older listed version", () =>
    Effect.provide(
      Effect.gen(function*() {
        yield* seed
        yield* daemonRun(Effect.gen(function*() {
          yield* settle
          yield* publish("1.1.0")
          yield* update()
          yield* publish("1.0.5")

          expect(yield* update()).toEqual({ updated: [], failed: [] })
          expect(yield* connectorOf("github-pr")).toMatchObject({ version: "1.1.0" })
          expect(yield* (yield* ConnectorFilesFake).replacements).toBe(1)
        }))
      }),
      ports
    ))

  it.effect("keeps the installed copy and says why when the listed archive does not match its digest", () =>
    Effect.provide(
      Effect.gen(function*() {
        yield* seed
        yield* daemonRun(Effect.gen(function*() {
          yield* settle
          const fake = yield* ConnectorFilesFake
          yield* fake.publish({ ...files("1.1.0"), digest: "sha256-tampered" })
          yield* fake.setOffer([listed("1.1.0")])

          const report = yield* update()
          expect(report.updated).toEqual([])
          expect(report.failed).toHaveLength(1)
          expect(report.failed[0]).toMatchObject({ name: github })
          expect(report.failed[0]?.reason).toContain("digest")
          expect(yield* connectorOf("github-pr")).toMatchObject({ version: "1.0.0", digest: "sha256-1.0.0", process: "running" })
        }))
      }),
      ports
    ))

  it.effect("says why the signed list could not be read, and refuses a connector that is not installed", () =>
    Effect.provide(
      Effect.gen(function*() {
        yield* seed
        yield* daemonRun(Effect.gen(function*() {
          yield* settle
          yield* (yield* ConnectorFilesFake).setOffer([built], "the signature of the signed list does not verify")

          expect(yield* update()).toEqual({ updated: [], failed: [], unreachable: "the signature of the signed list does not verify" })
          expect(yield* Effect.flip(update(Option.some(name("jira"))))).toMatchObject({ _tag: "ConnectorNotFound" })
        }))
      }),
      ports
    ))

  it.effect("reads the signed list again every hour and uses the one it has in between", () =>
    Effect.provide(
      Effect.gen(function*() {
        yield* seed
        yield* daemonRun(Effect.gen(function*() {
          yield* settle
          const fake = yield* ConnectorFilesFake
          yield* publish("1.2.0")
          expect(yield* fake.freshReads).toBe(1)

          for (let minutes = 10; minutes < 60; minutes += 10) {
            yield* TestClock.adjust("10 minutes")
            yield* settle
          }
          expect(yield* fake.freshReads).toBe(1)

          yield* TestClock.adjust("10 minutes")
          yield* settle

          expect(yield* fake.freshReads).toBe(2)
          expect(yield* connectorOf("github-pr")).toMatchObject({ version: "1.2.0", trust: "enabled" })
        }))
      }),
      ports
    ))

  it.effect("tries a refused version again after ten minutes without being asked", () =>
    Effect.provide(
      Effect.gen(function*() {
        yield* seed
        const fake = yield* ConnectorFilesFake
        yield* fake.publish({ ...files("1.1.0"), digest: "sha256-tampered" })
        yield* fake.setOffer([listed("1.1.0")])

        yield* daemonRun(Effect.gen(function*() {
          yield* settle
          expect(yield* fake.replacements).toBe(1)
          yield* fake.publish(files("1.1.0"))

          yield* TestClock.adjust("9 minutes")
          yield* settle
          expect(yield* fake.replacements).toBe(1)
          expect(yield* connectorOf("github-pr")).toMatchObject({ version: "1.0.0" })

          yield* TestClock.adjust("1 minute")
          yield* settle
          expect(yield* fake.replacements).toBe(2)
          expect(yield* connectorOf("github-pr")).toMatchObject({ version: "1.1.0", process: "running" })
        }))
      }),
      ports
    ))

  it.effect("keeps the connector running while the new copy is fetched and checked", () =>
    Effect.provide(
      Effect.gen(function*() {
        yield* seed
        yield* daemonRun(Effect.gen(function*() {
          yield* settle
          yield* publish("1.1.0")
          const release = yield* (yield* ConnectorFilesFake).holdReplace("before")

          const updating = yield* Effect.forkChild(update())
          yield* settle
          expect(yield* connectorOf("github-pr")).toMatchObject({ version: "1.0.0", process: "running" })

          yield* release
          yield* Fiber.join(updating)
          expect(yield* connectorOf("github-pr")).toMatchObject({ version: "1.1.0", process: "running" })
        }))
      }),
      ports
    ))

  it.effect("watches again from the saved cursor with the same request after an update", () =>
    Effect.provide(
      Effect.gen(function*() {
        yield* seed
        yield* daemonRun(Effect.gen(function*() {
          yield* settle
          const runtime = yield* ConnectorRuntimeFake
          const before = yield* runtime.watches(github)
          yield* publish("1.1.0")
          yield* update()
          yield* settle

          const after = (yield* runtime.watches(github)).slice(before.length)
          expect(after).toHaveLength(1)
          expect(after[0]).toMatchObject({ cursor: "cursor-3" })
        }))
      }),
      ports
    ))
})
