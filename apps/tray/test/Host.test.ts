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
