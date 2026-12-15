import { createHash, timingSafeEqual } from "node:crypto"

export interface Policy {
  readonly port: number
  readonly origins: ReadonlyArray<string>
  readonly token: string
  /** Present only while controls are on: the separate token and the origins that may pause, resume or cancel. */
  readonly control?: {
    readonly token: string
    readonly origins: ReadonlyArray<string>
  } | undefined
}

export interface Incoming {
  readonly method: string
  readonly path?: string | undefined
  readonly host: string | undefined
  readonly origin: string | undefined
  readonly authorization: string | undefined
  readonly requestedMethod: string | undefined
  readonly privateNetwork: boolean
}

export type Refusal = "host_not_allowed" | "origin_required" | "origin_not_allowed" | "unauthorized" | "method_not_allowed"

/** What a proceeding request may do: read with the read token, or control with the control token. */
export type Grant = "read" | "control"

export type Decision =
  | { readonly _tag: "Preflight"; readonly headers: Readonly<Record<string, string>> }
  | { readonly _tag: "Proceed"; readonly headers: Readonly<Record<string, string>>; readonly grant?: Grant }
  | {
    readonly _tag: "Refuse"
    readonly status: 401 | 403 | 405
    readonly code: Refusal
    readonly headers: Readonly<Record<string, string>>
  }

const digest = (value: string) => createHash("sha256").update(value).digest()

export const sameToken = (given: string, expected: string): boolean => timingSafeEqual(digest(given), digest(expected))

export const hostAllowed = (host: string | undefined, port: number): boolean =>
  host !== undefined && (host === `127.0.0.1:${port}` || host.toLowerCase() === `localhost:${port}`)

const bearer = /^Bearer ([^\s]+)$/i

export const bearerToken = (authorization: string | undefined): string | undefined =>
  authorization === undefined ? undefined : bearer.exec(authorization)?.[1]

const refuse = (
  status: 401 | 403 | 405,
  code: Refusal,
  headers: Readonly<Record<string, string>>
): Decision => ({ _tag: "Refuse", status, code, headers })

export const desktopOrigin = "t3code://app"

/** The paths of the control routes: POST /v1/subscriptions/<id>/pause, resume or cancel. */
export const controlPath = /^\/v1\/subscriptions\/[^/]+\/(?:pause|resume|cancel)$/

const isControl = (policy: Policy, request: Incoming): boolean =>
  policy.control !== undefined && request.path !== undefined && controlPath.test(request.path) &&
  (request.method === "POST" || (request.method === "OPTIONS" && request.requestedMethod === "POST"))

/**
 * A control needs its own token and an Origin the control origins list. A missing Origin is refused rather
 * than taken as the desktop app's, so a write never rests on an absent header.
 */
const decideControl = (control: NonNullable<Policy["control"]>, request: Incoming): Decision => {
  if (request.origin === undefined) return refuse(403, "origin_required", { vary: "Origin" })
  if (!control.origins.includes(request.origin)) return refuse(403, "origin_not_allowed", { vary: "Origin" })
  const cors = { vary: "Origin", "access-control-allow-origin": request.origin }
  if (request.method === "OPTIONS") {
    return {
      _tag: "Preflight",
      headers: {
        ...cors,
        "access-control-allow-methods": "POST",
        "access-control-allow-headers": "Authorization, Content-Type",
        "access-control-max-age": "600",
        ...(request.privateNetwork ? { "access-control-allow-private-network": "true" } : {})
      }
    }
  }
  const given = bearerToken(request.authorization)
  if (given === undefined || !sameToken(given, control.token)) {
    return refuse(401, "unauthorized", { ...cors, "www-authenticate": "Bearer" })
  }
  return { _tag: "Proceed", headers: cors, grant: "control" }
}

export const decide = (policy: Policy, request: Incoming): Decision => {
  if (!hostAllowed(request.host, policy.port)) return refuse(403, "host_not_allowed", { vary: "Origin" })
  if (policy.control !== undefined && isControl(policy, request)) return decideControl(policy.control, request)
  if (request.origin !== undefined && !policy.origins.includes(request.origin)) {
    return refuse(403, "origin_not_allowed", { vary: "Origin" })
  }
  const origin = request.origin ?? (policy.origins.includes(desktopOrigin) ? desktopOrigin : undefined)
  const cors: Readonly<Record<string, string>> = origin === undefined
    ? { vary: "Origin" }
    : { vary: "Origin", "access-control-allow-origin": origin }
  if (request.method === "OPTIONS" && origin !== undefined && request.requestedMethod === "GET") {
    return {
      _tag: "Preflight",
      headers: {
        ...cors,
        "access-control-allow-methods": "GET",
        "access-control-allow-headers": "Authorization",
        "access-control-max-age": "600",
        ...(request.privateNetwork ? { "access-control-allow-private-network": "true" } : {})
      }
    }
  }
  const given = bearerToken(request.authorization)
  if (given === undefined || !sameToken(given, policy.token)) {
    return refuse(401, "unauthorized", { ...cors, "www-authenticate": "Bearer" })
  }
  if (request.method !== "GET") return refuse(405, "method_not_allowed", { ...cors, allow: "GET" })
  return { _tag: "Proceed", headers: cors, grant: "read" }
}
