import { describe, expect, it } from "@effect/vitest"
import { Option } from "effect"
import { Version } from "../src/index.ts"

describe("Version", () => {
  it("orders semantic versions numerically, with a pre-release below its release", () => {
    expect(Version.compare("0.7.10", "0.7.9")).toEqual(Option.some(1))
    expect(Version.compare("1.0.0", "1.0.0+build")).toEqual(Option.some(0))
    expect(Version.compare("1.0.0-rc.1", "1.0.0")).toEqual(Option.some(-1))
    expect(Version.compare("1.0.0-rc.2", "1.0.0-rc.10")).toEqual(Option.some(-1))
    expect(Version.compare("1.0.0-alpha", "1.0.0-1")).toEqual(Option.some(1))
  })

  it("orders nothing that is not a semantic version", () => {
    expect(Version.compare("0.7", "0.7.1")).toEqual(Option.none())
    expect(Version.isNewer("latest", "0.7.1")).toBe(false)
    expect(Version.isNewer("0.7.2", "0.7.1")).toBe(true)
    expect(Version.isNewer("0.7.1", "0.7.1")).toBe(false)
    expect(Version.isSemver("01.2.3")).toBe(false)
  })
})
