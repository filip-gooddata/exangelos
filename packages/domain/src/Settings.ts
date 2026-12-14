import { Schema } from "effect"
import { Definition } from "./CommandHarness.ts"
import { defaults, Limits } from "./Limits.ts"
import { HarnessName } from "./Session.ts"

export const LogLevel = Schema.Literals(["error", "warn", "info", "debug", "trace"])
export type LogLevel = typeof LogLevel.Type

export const LocalApiPort = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))

/** A browser origin as the Origin header writes it: scheme and authority, with no path and no trailing slash. */
export const LocalApiOrigin = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9+.-]*:\/\/[^\s/?#@*]+$/))

export const defaultLocalApiOrigins: ReadonlyArray<string> = ["t3code://app", "http://localhost:5173"]

export const Settings = Schema.Struct({
  eventAlerts: Schema.Boolean,
  limits: Limits,
  officialConnectorFolder: Schema.optionalKey(Schema.String),
  harnesses: Schema.Record(HarnessName, Definition),
  logLevel: Schema.optionalKey(LogLevel),
  localApiPort: Schema.optionalKey(LocalApiPort),
  localApiOrigins: Schema.optionalKey(Schema.Array(LocalApiOrigin))
})
export type Settings = typeof Settings.Type

export const initial: Settings = { eventAlerts: false, limits: defaults, harnesses: {} }
