import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { DaemonContract } from "@exangelos/contracts"
import { Ids } from "@exangelos/domain"
import * as Text from "../src/render/Text.ts"
import { callOf, run } from "./harness.ts"

const slack = Ids.ConnectorName.make("slack")
const teams = Ids.ConnectorName.make("teams")

describe("update report text", () => {
  it("prints each change, failure and unreachable list, and nothing standing when all is current", () => {
    expect(Text.updateReport({ updated: [], failed: [] })).toBe("Official connectors are up to date.")
    expect(
      Text.updateReport({
        updated: [{ name: slack, from: "1.0.0", to: "1.1.0" }],
        failed: [{ name: teams, reason: "its files do not match the list" }],
        unreachable: "the list is not signed"
      })
    ).toBe([
      "slack 1.0.0 -> 1.1.0",
      "teams was not updated: its files do not match the list",
      "The list of official connectors could not be read: the list is not signed"
    ].join("\n"))
  })
})

describe("connector update", () => {
  it("asks for every connector and succeeds when all are current", async () => {
    const result = await run(["connector", "update"])
    expect(result.exit._tag).toBe("Success")
    expect(callOf(result, "UpdateConnectors")?.payload).toEqual({})
    expect(result.stdout).toBe("Official connectors are up to date.")
  })

  it("names one connector, and exits non-zero while still printing the report when one failed", async () => {
    const result = await run(["connector", "update", "slack", "--json"], {
      handlers: {
        UpdateConnectors: () => Effect.succeed({ updated: [], failed: [{ name: slack, reason: "offline" }] })
      }
    })
    expect(result.exit._tag).toBe("Failure")
    expect(callOf(result, "UpdateConnectors")?.payload).toEqual({ name: "slack" })
    expect(JSON.parse(result.stdout)).toEqual({ updated: [], failed: [{ name: "slack", reason: "offline" }] })
  })

  it("reports a connector that is not installed", async () => {
    const result = await run(["connector", "update", "slack"], {
      handlers: { UpdateConnectors: () => Effect.fail(new DaemonContract.ConnectorNotFound({ connector: "slack" })) }
    })
    expect(result.exit._tag).toBe("Failure")
    expect(result.stderr).toContain("No connector named slack is installed.")
  })
})
