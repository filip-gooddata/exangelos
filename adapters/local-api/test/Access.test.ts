import { describe, expect, it } from "@effect/vitest"
import { decide, type Incoming, type Policy } from "../src/Access.ts"

const policy: Policy = { port: 8123, origins: ["t3code://app", "http://localhost:5173"], token: "t".repeat(43) }

const request = (change: Partial<Incoming> = {}): Incoming => ({
  method: "GET",
  host: "127.0.0.1:8123",
  origin: undefined,
  authorization: `Bearer ${policy.token}`,
  requestedMethod: undefined,
  privateNetwork: false,
  ...change
})

describe("local API access", () => {
  it("lets a request without an Origin through on a valid token, and sets no allow-origin header unless t3code://app is allowed", () => {
    const browserOnly: Policy = { ...policy, origins: ["http://localhost:5173"] }
    expect(decide(browserOnly, request())).toEqual({ _tag: "Proceed", headers: { vary: "Origin" }, grant: "read" })
    expect(decide(policy, request())).toEqual({
      _tag: "Proceed",
      headers: { vary: "Origin", "access-control-allow-origin": "t3code://app" },
      grant: "read"
    })
  })

  it("treats a request without an Origin as t3code://app when that origin is allowed, since the desktop app strips it", () => {
    const desktop = { vary: "Origin", "access-control-allow-origin": "t3code://app" }
    expect(decide(policy, request({ method: "OPTIONS", authorization: undefined, requestedMethod: "GET" }))).toEqual({
      _tag: "Preflight",
      headers: {
        ...desktop,
        "access-control-allow-methods": "GET",
        "access-control-allow-headers": "Authorization",
        "access-control-max-age": "600"
      }
    })
    for (const authorization of [undefined, "Bearer wrong"]) {
      expect(decide(policy, request({ authorization }))).toEqual({
        _tag: "Refuse",
        status: 401,
        code: "unauthorized",
        headers: { ...desktop, "www-authenticate": "Bearer" }
      })
    }
    expect(decide(policy, request({ method: "OPTIONS", authorization: undefined }))).toMatchObject({ status: 401, headers: desktop })
    expect(decide(policy, request({ method: "OPTIONS", authorization: undefined, requestedMethod: "POST" }))).toMatchObject({ status: 401 })
    for (const method of ["HEAD", "POST", "OPTIONS"]) {
      expect(decide(policy, request({ method }))).toEqual({
        _tag: "Refuse",
        status: 405,
        code: "method_not_allowed",
        headers: { ...desktop, allow: "GET" }
      })
    }
    expect(decide(policy, request({ host: "evil.example:8123" }))).toEqual({
      _tag: "Refuse",
      status: 403,
      code: "host_not_allowed",
      headers: { vary: "Origin" }
    })
    expect(decide(policy, request({ origin: "null" }))).toMatchObject({ status: 403, code: "origin_not_allowed", headers: { vary: "Origin" } })

    const browserOnly: Policy = { ...policy, origins: ["http://localhost:5173"] }
    expect(decide(browserOnly, request({ method: "OPTIONS", authorization: undefined, requestedMethod: "GET" }))).toEqual({
      _tag: "Refuse",
      status: 401,
      code: "unauthorized",
      headers: { vary: "Origin", "www-authenticate": "Bearer" }
    })
  })

  it("echoes only an allowed origin, never a wildcard", () => {
    expect(decide(policy, request({ origin: "t3code://app" }))).toEqual({
      _tag: "Proceed",
      headers: { vary: "Origin", "access-control-allow-origin": "t3code://app" },
      grant: "read"
    })
    for (const origin of ["https://evil.example", "http://localhost:5173/", "http://localhost:5174", "null", "*"]) {
      expect(decide(policy, request({ origin }))).toMatchObject({ _tag: "Refuse", status: 403, code: "origin_not_allowed", headers: { vary: "Origin" } })
    }
  })

  it("accepts only the loopback hosts on the listening port", () => {
    for (const host of ["127.0.0.1:8123", "localhost:8123", "LOCALHOST:8123"]) {
      expect(decide(policy, request({ host }))._tag).toBe("Proceed")
    }
    for (const host of [undefined, "127.0.0.1", "127.0.0.1:8124", "evil.example:8123", "localhost.evil.example:8123", "[::1]:8123"]) {
      expect(decide(policy, request({ host }))).toMatchObject({ _tag: "Refuse", status: 403, code: "host_not_allowed" })
    }
  })

  it("asks for the token before the method, so a caller without it learns nothing else", () => {
    for (const authorization of [undefined, "", "Bearer", "Bearer wrong", `Basic ${policy.token}`, `Bearer ${policy.token}x`]) {
      expect(decide(policy, request({ authorization, method: "POST" }))).toMatchObject({ status: 401, code: "unauthorized" })
    }
    expect(decide(policy, request({ method: "POST" }))).toMatchObject({ status: 405, code: "method_not_allowed" })
  })

  it("answers a preflight from an allowed origin without a token, and refuses any other", () => {
    expect(
      decide(policy, request({ method: "OPTIONS", origin: "http://localhost:5173", authorization: undefined, requestedMethod: "GET", privateNetwork: true }))
    ).toEqual({
      _tag: "Preflight",
      headers: {
        vary: "Origin",
        "access-control-allow-origin": "http://localhost:5173",
        "access-control-allow-methods": "GET",
        "access-control-allow-headers": "Authorization",
        "access-control-max-age": "600",
        "access-control-allow-private-network": "true"
      }
    })
    expect(decide(policy, request({ method: "OPTIONS", origin: "https://evil.example", authorization: undefined }))).toMatchObject({
      status: 403,
      headers: { vary: "Origin" }
    })
    expect(decide(policy, request({ method: "OPTIONS", authorization: undefined }))).toMatchObject({
      status: 401,
      code: "unauthorized"
    })
    expect(decide(policy, request({ method: "OPTIONS" }))).toMatchObject({ status: 405, code: "method_not_allowed" })
  })

  describe("controls", () => {
    const controlToken = "c".repeat(43)
    const controlled: Policy = { ...policy, control: { token: controlToken, origins: ["t3code://app"] } }
    const post = (change: Partial<Incoming> = {}): Incoming =>
      request({
        method: "POST",
        path: "/v1/subscriptions/sub_abc/pause",
        origin: "t3code://app",
        authorization: `Bearer ${controlToken}`,
        ...change
      })
    const desktop = { vary: "Origin", "access-control-allow-origin": "t3code://app" }

    it("lets a control through only with the control token and an allowed Origin", () => {
      expect(decide(controlled, post())).toEqual({ _tag: "Proceed", headers: desktop, grant: "control" })
      for (const path of ["/v1/subscriptions/sub_abc/resume", "/v1/subscriptions/sub_abc/cancel"]) {
        expect(decide(controlled, post({ path }))).toMatchObject({ _tag: "Proceed", grant: "control" })
      }
      expect(decide(controlled, post({ authorization: `Bearer ${policy.token}` }))).toEqual({
        _tag: "Refuse",
        status: 401,
        code: "unauthorized",
        headers: { ...desktop, "www-authenticate": "Bearer" }
      })
      expect(decide(controlled, post({ authorization: undefined }))).toMatchObject({ status: 401 })
      expect(decide(controlled, post({ origin: undefined }))).toEqual({
        _tag: "Refuse",
        status: 403,
        code: "origin_required",
        headers: { vary: "Origin" }
      })
      expect(decide(controlled, post({ origin: "http://localhost:5173" }))).toMatchObject({ status: 403, code: "origin_not_allowed" })
      expect(decide(controlled, post({ host: "evil.example:8123" }))).toMatchObject({ status: 403, code: "host_not_allowed" })
    })

    it("never lets the control token read, nor a POST elsewhere", () => {
      expect(decide(controlled, request({ authorization: `Bearer ${controlToken}` }))).toMatchObject({ status: 401 })
      expect(decide(controlled, post({ method: "GET" }))).toMatchObject({ status: 401 })
      expect(decide(controlled, post({ path: "/v1/subscriptions" }))).toMatchObject({ status: 401 })
      expect(decide(controlled, post({ path: "/v1/subscriptions", authorization: `Bearer ${policy.token}` }))).toMatchObject({
        status: 405,
        code: "method_not_allowed"
      })
      expect(decide(controlled, request())).toMatchObject({ _tag: "Proceed", grant: "read" })
    })

    it("holds a POST to an unknown action under the control policy, so the route can refuse it as a bad request", () => {
      const renew = post({ path: "/v1/subscriptions/sub_abc/renew" })
      expect(decide(controlled, renew)).toEqual({ _tag: "Proceed", headers: desktop, grant: "control" })
      expect(decide(controlled, { ...renew, authorization: `Bearer ${policy.token}` })).toMatchObject({ status: 401, code: "unauthorized" })
      expect(decide(controlled, { ...renew, origin: undefined })).toMatchObject({ status: 403, code: "origin_required" })
      expect(decide(controlled, post({ path: "/v1/subscriptions/stream" }))).toMatchObject({ status: 401 })
    })

    it("answers a POST as before while controls are off", () => {
      expect(decide(policy, post({ authorization: `Bearer ${policy.token}` }))).toMatchObject({
        status: 405,
        code: "method_not_allowed",
        headers: { allow: "GET" }
      })
      expect(decide(policy, post())).toMatchObject({ status: 401 })
    })

    it("answers a POST preflight only for an explicit allowed Origin on a control path", () => {
      const preflight = post({ method: "OPTIONS", authorization: undefined, requestedMethod: "POST" })
      expect(decide(controlled, preflight)).toEqual({
        _tag: "Preflight",
        headers: {
          ...desktop,
          "access-control-allow-methods": "POST",
          "access-control-allow-headers": "Authorization, Content-Type",
          "access-control-max-age": "600"
        }
      })
      expect(decide(controlled, { ...preflight, origin: undefined })).toMatchObject({ status: 403, code: "origin_required" })
      expect(decide(controlled, { ...preflight, origin: "https://evil.example" })).toMatchObject({ status: 403 })
      expect(decide(policy, preflight)).toMatchObject({ status: 401 })
      expect(decide(controlled, { ...preflight, path: "/v1/subscriptions/sub_abc/renew" })).toMatchObject({ status: 401 })
    })
  })
})
