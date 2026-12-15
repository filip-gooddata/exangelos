import { Schema } from "effect"
import { Definition } from "./CommandHarness.ts"
import { defaults, Limits } from "./Limits.ts"
import { HarnessName } from "./Session.ts"

export const LogLevel = Schema.Literals(["error", "warn", "info", "debug", "trace"])
export type LogLevel = typeof LogLevel.Type

export const LocalApiPort = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))

const originScheme = "[a-z][a-z0-9+.-]*"
const originHost = "(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\\[[0-9a-f:.]+\\])"
const originPort = "(?:[1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])"

export const LocalApiOrigin = Schema.String.check(
  Schema.isPattern(new RegExp(`^${originScheme}://${originHost}(?::${originPort})?$`)),
  Schema.makeFilter((value: string) => {
    const authority = value.slice(value.indexOf("://") + 3)
    try {
      const parsed = Schema.decodeUnknownSync(Schema.URLFromString)(`http://${authority}`)
      return parsed.hostname === authority.replace(/:[0-9]+$/, "") || "Expected a canonical host"
    } catch {
      return "Invalid origin authority"
    }
  })
)

export const defaultLocalApiOrigins: ReadonlyArray<string> = ["t3code://app", "http://localhost:5173"]

/** The origins that may pause, resume or cancel through the local API: the desktop app's bridge unless set. */
export const defaultLocalApiControlOrigins: ReadonlyArray<string> = ["t3code://app"]

export const Settings = Schema.Struct({
  eventAlerts: Schema.Boolean,
  limits: Limits,
  officialConnectorFolder: Schema.optionalKey(Schema.String),
  harnesses: Schema.Record(HarnessName, Definition),
  logLevel: Schema.optionalKey(LogLevel),
  localApiPort: Schema.optionalKey(LocalApiPort),
  localApiOrigins: Schema.optionalKey(Schema.Array(LocalApiOrigin)),
  /** Whether the local API takes pause, resume and cancel with its own control token. Absent means no. */
  localApiControl: Schema.optionalKey(Schema.Boolean),
  localApiControlOrigins: Schema.optionalKey(Schema.Array(LocalApiOrigin))
})
export type Settings = typeof Settings.Type

export const initial: Settings = { eventAlerts: false, limits: defaults, harnesses: {} }
