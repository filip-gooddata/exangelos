import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { Host } from "../src/index.ts"

describe("panel height bridge", () => {
  it.effect("sends the measured height to the native host", () =>
    Effect.gen(function*() {
      const calls: Array<readonly [string, Record<string, unknown> | undefined]> = []
      const host = Host.make((command, args) => {
        calls.push([command, args])
        return Promise.resolve()
      })
      yield* host.setPanelHeight(263)
      expect(calls).toEqual([["panel_set_height", { height: 263 }]])
    })
  )
})

describe("host info bridge", () => {
  it.effect("reads the app's own version from the native host", () =>
    Effect.gen(function*() {
      const host = Host.make(() => Promise.resolve({ smoke: false, platform: "macos", version: "0.1.63" }))
      expect(yield* host.info).toEqual({ smoke: false, platform: "macos", version: "0.1.63" })
    })
  )

  it.effect("fails when the native host does not report a version", () =>
    Effect.gen(function*() {
      const host = Host.make(() => Promise.resolve({ smoke: false, platform: "macos" }))
      const failure = yield* Effect.flip(host.info)
      expect(failure.command).toBe("host_info")
    })
  )
})
