import { createHash, timingSafeEqual } from "node:crypto"

export interface Policy {
  readonly port: number
  readonly origins: ReadonlyArray<string>
  readonly token: string
}

/** The request headers that decide access, as the request carried them. */
export interface Incoming {
  readonly method: string
  readonly host: string | undefined
  readonly origin: string | undefined
  readonly authorization: string | undefined
  readonly privateNetwork: boolean
}

export type Refusal = "host_not_allowed" | "origin_not_allowed" | "unauthorized" | "method_not_allowed"

export type Decision =
  | { readonly _tag: "Preflight"; readonly headers: Readonly<Record<string, string>> }
  | { readonly _tag: "Proceed"; readonly headers: Readonly<Record<string, string>> }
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

/**
 * Decides one request from its headers alone. Order matters: a wrong Host or Origin is refused without
 * any CORS header, a preflight from an allowed origin is answered before a token is asked for, and the
 * token is checked before the method or the path so that a caller without it learns nothing about either.
 */
export const decide = (policy: Policy, request: Incoming): Decision => {
  if (!hostAllowed(request.host, policy.port)) return refuse(403, "host_not_allowed", { vary: "Origin" })
  const origin = request.origin
  if (origin !== undefined && !policy.origins.includes(origin)) {
    return refuse(403, "origin_not_allowed", { vary: "Origin" })
  }
  const cors: Readonly<Record<string, string>> = origin === undefined
    ? { vary: "Origin" }
    : { vary: "Origin", "access-control-allow-origin": origin }
  if (request.method === "OPTIONS") {
    return origin === undefined
      ? refuse(405, "method_not_allowed", { ...cors, allow: "GET, OPTIONS" })
      : {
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
  if (request.method !== "GET") return refuse(405, "method_not_allowed", { ...cors, allow: "GET, OPTIONS" })
  return { _tag: "Proceed", headers: cors }
}
