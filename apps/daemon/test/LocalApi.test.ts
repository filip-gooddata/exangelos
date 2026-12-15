import * as Fs from "node:fs/promises"
import * as Net from "node:net"
import * as Path from "node:path"
import { BunServices } from "@effect/platform-bun"
import { describe, expect, it } from "@effect/vitest"
import { Duration, Effect, Layer, Option, Schema } from "effect"
import { Ids, type Session, Subscription } from "@exangelos/domain"
import { memoryKeychain } from "@exangelos/local-api/testing"
import { Token } from "@exangelos/local-api"
import { credentials, eventually, home, installTemplate, start } from "./support.ts"

const template = Ids.ConnectorName.make("template")
const ours: Session.Session = { harness: "t3", sessionId: "local-api-ours" }
const theirs: Session.Session = { harness: "t3", sessionId: "local-api-theirs" }

const encodeListed = Schema.encodeSync(Schema.toCodecJson(Schema.Array(Subscription.Listed)))

const freePort = Effect.promise(async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") })
  const port = server.port
  await server.stop(true)
  return port!
})

const configure = (dir: string, settings: Record<string, unknown>) =>
  Effect.promise(() => Fs.writeFile(Path.join(dir, "settings.json"), JSON.stringify(settings)))

const tokenOf = (dir: string) =>
  Effect.flatMap(Token.read(Path.join(dir, "local-api-token")), (token) =>
    Option.isSome(token) ? Effect.succeed(token.value) : Effect.fail("no token yet" as const)).pipe(
    Effect.provide(Layer.merge(credentials, BunServices.layer))
  )

const url = (port: number, path: string) => `http://127.0.0.1:${port}${path}`
const listing = (session: Session.Session) => `/v1/subscriptions?harness=${session.harness}&session=${session.sessionId}`
const streaming = (session: Session.Session) => `/v1/subscriptions/stream?harness=${session.harness}&session=${session.sessionId}`
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

const subscribe = (client: { readonly Subscribe: (payload: any) => Effect.Effect<Subscription.Subscription, any> }, session: Session.Session) =>
  client.Subscribe({
    connector: template,
    parameters: { ticks: 1 },
    intent: "Count a tick",
    target: { _tag: "Session", session },
    similarOk: []
  })

const sseFrames = (response: Response) => {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  const next = async (): Promise<string | undefined> => {
    while (true) {
      const end = buffer.indexOf("\n\n")
      if (end >= 0) {
        const frame = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        return frame
      }
      const chunk = await reader.read()
      if (chunk.done) return undefined
      buffer += decoder.decode(chunk.value, { stream: true })
    }
  }
  return { next, cancel: () => reader.cancel() }
}

const rawRequest = (port: number, lines: ReadonlyArray<string>) =>
  Effect.promise(() =>
    new Promise<string>((resolve, reject) => {
      const socket = Net.connect(port, "127.0.0.1", () => socket.write(`${lines.join("\r\n")}\r\n\r\n`))
      let text = ""
      socket.on("data", (chunk) => (text += chunk.toString()))
      socket.on("end", () => resolve(text))
      socket.on("error", reject)
    })
  )

describe("Local API", () => {
  it.live("is off unless a port is configured", () =>
    Effect.gen(function*() {
      const dir = yield* home
      const port = yield* freePort
      yield* start(dir)
      const refused = yield* Effect.promise(() => fetch(url(port, "/v1/subscriptions")).then(() => false, () => true))
      expect(refused).toBe(true)
      expect(yield* Effect.promise(() => Fs.readdir(dir))).not.toContain("local-api-token")
    }).pipe(Effect.scoped), 60_000)

  it.live("lists one session's subscriptions in the CLI encoding, and only to a request with the token", () =>
    Effect.gen(function*() {
      const dir = yield* home
      const port = yield* freePort
      yield* configure(dir, { localApiPort: port })
      const running = yield* start(dir)
      const token = yield* tokenOf(dir)
      yield* installTemplate(running.client, dir)
      const mine = yield* subscribe(yield* running.as(ours), ours)
      yield* subscribe(yield* running.as(theirs), theirs)
      const reader = yield* running.as(ours)
      yield* eventually(running.client.Events({ id: mine.id }).pipe(Effect.filterOrFail((events) => events.length === 1)))

      const body = yield* eventually(
        Effect.gen(function*() {
          const response = yield* Effect.promise(() => fetch(url(port, listing(ours)), { headers: bearer(token) }))
          expect(response.status).toBe(200)
          expect(response.headers.get("content-type")).toContain("application/json")
          const received = yield* Effect.promise(() => response.json() as Promise<{ subscriptions: Array<{ id: string }> }>)
          const expected = { subscriptions: encodeListed(yield* reader.List({ all: false })) }
          return JSON.stringify(received) === JSON.stringify(expected) ? received : yield* Effect.fail("lists differ" as const)
        })
      )
      expect(body.subscriptions.map((subscription) => subscription.id)).toEqual([mine.id])

      const missing = yield* Effect.promise(() => fetch(url(port, listing(ours))))
      expect(missing.status).toBe(401)
      expect(missing.headers.get("www-authenticate")).toBe("Bearer")
      const wrong = yield* Effect.promise(() => fetch(url(port, listing(ours)), { headers: bearer(`${token}x`) }))
      expect(wrong.status).toBe(401)
      const query = yield* Effect.promise(() => fetch(url(port, `${listing(ours)}&token=${token}`)))
      expect(query.status).toBe(401)

      const incomplete = yield* Effect.promise(() => fetch(url(port, "/v1/subscriptions?harness=t3"), { headers: bearer(token) }))
      expect(incomplete.status).toBe(400)
      expect(yield* Effect.promise(() => incomplete.json())).toMatchObject({ error: "invalid_request" })
      const unknown = yield* Effect.promise(() => fetch(url(port, "/v1/subscriptions?harness=vim&session=a"), { headers: bearer(token) }))
      expect(unknown.status).toBe(400)
      const elsewhere = yield* Effect.promise(() => fetch(url(port, "/v1/other"), { headers: bearer(token) }))
      expect(elsewhere.status).toBe(404)
      const posted = yield* Effect.promise(() => fetch(url(port, listing(ours)), { method: "POST", headers: bearer(token) }))
      expect(posted.status).toBe(405)
    }).pipe(Effect.scoped), 90_000)

  it.live("refuses a foreign Origin or Host, and sends CORS headers only to an allowed origin", () =>
    Effect.gen(function*() {
      const dir = yield* home
      const port = yield* freePort
      yield* configure(dir, { localApiPort: port })
      yield* start(dir)
      const token = yield* tokenOf(dir)
      const get = (headers: Record<string, string>, method = "GET") =>
        Effect.promise(() => fetch(url(port, listing(ours)), { method, headers }))

      const foreign = yield* get({ ...bearer(token), origin: "https://evil.example" })
      expect(foreign.status).toBe(403)
      expect(foreign.headers.get("access-control-allow-origin")).toBeNull()

      const allowed = yield* get({ ...bearer(token), origin: "t3code://app" })
      expect(allowed.status).toBe(200)
      expect(allowed.headers.get("access-control-allow-origin")).toBe("t3code://app")
      expect(allowed.headers.get("vary")).toBe("Origin")

      const preflight = yield* get({ origin: "http://localhost:5173", "access-control-request-method": "GET", "access-control-request-headers": "authorization" }, "OPTIONS")
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get("access-control-allow-origin")).toBe("http://localhost:5173")
      expect(preflight.headers.get("access-control-allow-methods")).toBe("GET")
      expect(preflight.headers.get("access-control-allow-headers")).toBe("Authorization")
      const refused = yield* get({ origin: "https://evil.example", "access-control-request-method": "GET" }, "OPTIONS")
      expect(refused.status).toBe(403)
      expect(refused.headers.get("access-control-allow-origin")).toBeNull()

      expect((yield* get({ origin: "t3code://app" }, "OPTIONS")).status).toBe(401)
      expect((yield* get({}, "OPTIONS")).status).toBe(401)
      expect((yield* get(bearer(token), "OPTIONS")).status).toBe(405)

      const localhost = yield* Effect.promise(() =>
        fetch(`http://localhost:${port}${listing(ours)}`, { headers: bearer(token) }).then((response) => response.status, () => 0)
      )
      expect([200, 0]).toContain(localhost)
      const rebound = yield* rawRequest(port, [
        `GET ${listing(ours)} HTTP/1.1`,
        "Host: rebind.example",
        `Authorization: Bearer ${token}`,
        "Connection: close"
      ])
      expect(rebound).toContain("403")
      expect(rebound).toContain("host_not_allowed")
    }).pipe(Effect.scoped), 60_000)

  it.live("answers the desktop app as t3code://app when it sends no Origin, and only while that origin is allowed", () =>
    Effect.gen(function*() {
      const dir = yield* home
      const port = yield* freePort
      yield* configure(dir, { localApiPort: port })
      const running = yield* start(dir)
      const token = yield* tokenOf(dir)
      yield* installTemplate(running.client, dir)
      yield* subscribe(yield* running.as(ours), ours)
      const allowOrigin = (response: string) => /^access-control-allow-origin: (.*)$/im.exec(response)?.[1]?.trim()
      const raw = (method: string, path: string, headers: ReadonlyArray<string>) =>
        rawRequest(port, [`${method} ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, ...headers, "Connection: close"])

      const preflight = yield* raw("OPTIONS", streaming(ours), [
        "Access-Control-Request-Method: GET",
        "Access-Control-Request-Headers: authorization"
      ])
      expect(preflight).toMatch(/^HTTP\/1\.1 204/)
      expect(allowOrigin(preflight)).toBe("t3code://app")
      expect(preflight).toMatch(/^access-control-allow-methods: GET\r$/im)
      expect(preflight).toMatch(/^access-control-allow-headers: Authorization\r$/im)
      expect(preflight).not.toContain("*")

      const listed = yield* raw("GET", listing(ours), [`Authorization: Bearer ${token}`])
      expect(listed).toMatch(/^HTTP\/1\.1 200/)
      expect(allowOrigin(listed)).toBe("t3code://app")

      const stream = yield* Effect.promise(() => fetch(url(port, streaming(ours)), { headers: bearer(token) }))
      expect(stream.status).toBe(200)
      expect(stream.headers.get("content-type")).toContain("text/event-stream")
      expect(stream.headers.get("access-control-allow-origin")).toBe("t3code://app")
      const frames = sseFrames(stream)
      expect(yield* Effect.promise(() => frames.next())).toContain("event: subscriptions")
      yield* Effect.promise(() => frames.cancel())

      const missing = yield* raw("GET", listing(ours), [])
      expect(missing).toMatch(/^HTTP\/1\.1 401/)
      expect(allowOrigin(missing)).toBe("t3code://app")
      const wrong = yield* raw("GET", listing(ours), [`Authorization: Bearer ${token}x`])
      expect(wrong).toMatch(/^HTTP\/1\.1 401/)
      expect(allowOrigin(wrong)).toBe("t3code://app")

      const head = yield* raw("HEAD", listing(ours), [`Authorization: Bearer ${token}`])
      expect(head).toMatch(/^HTTP\/1\.1 405/)
      const notPreflight = yield* raw("OPTIONS", listing(ours), ["Access-Control-Request-Method: POST"])
      expect(notPreflight).toMatch(/^HTTP\/1\.1 401/)
      const literalNull = yield* raw("GET", listing(ours), [`Authorization: Bearer ${token}`, "Origin: null"])
      expect(literalNull).toMatch(/^HTTP\/1\.1 403/)
      expect(allowOrigin(literalNull)).toBeUndefined()
      const rebound = yield* rawRequest(port, [
        `OPTIONS ${listing(ours)} HTTP/1.1`,
        "Host: rebind.example",
        "Access-Control-Request-Method: GET",
        "Connection: close"
      ])
      expect(rebound).toMatch(/^HTTP\/1\.1 403/)
      expect(allowOrigin(rebound)).toBeUndefined()

      yield* running.stop
      yield* configure(dir, { localApiPort: port, localApiOrigins: ["http://localhost:5173"] })
      yield* start(dir)
      const browserOnly = yield* eventually(
        raw("GET", listing(ours), [`Authorization: Bearer ${token}`]).pipe(
          Effect.filterOrFail((response) => /^HTTP\/1\.1 200/.test(response))
        )
      )
      expect(allowOrigin(browserOnly)).toBeUndefined()
      const refusedPreflight = yield* raw("OPTIONS", listing(ours), ["Access-Control-Request-Method: GET"])
      expect(refusedPreflight).toMatch(/^HTTP\/1\.1 401/)
      expect(allowOrigin(refusedPreflight)).toBeUndefined()
    }).pipe(Effect.scoped), 90_000)

  it.live("takes its allowed origins from the setting, replacing the defaults", () =>
    Effect.gen(function*() {
      const dir = yield* home
      const port = yield* freePort
      yield* configure(dir, { localApiPort: port, localApiOrigins: ["http://localhost:3000"] })
      yield* start(dir)
      const preflight = (origin: string) =>
        Effect.promise(() => fetch(url(port, listing(ours)), { method: "OPTIONS", headers: { origin, "access-control-request-method": "GET" } }))
      expect((yield* preflight("http://localhost:3000")).status).toBe(204)
      expect((yield* preflight("t3code://app")).status).toBe(403)
      expect((yield* preflight("http://localhost:5173")).status).toBe(403)
    }).pipe(Effect.scoped), 60_000)

  it.live("streams the session's list at once and again after a change, then ends when the daemon stops", () =>
    Effect.gen(function*() {
      const dir = yield* home
      const port = yield* freePort
      yield* configure(dir, { localApiPort: port })
      const running = yield* start(dir)
      const token = yield* tokenOf(dir)
      yield* installTemplate(running.client, dir)
      const owner = yield* running.as(ours)
      const mine = yield* subscribe(owner, ours)
      const [event] = yield* eventually(
        running.client.Events({ id: mine.id }).pipe(Effect.filterOrFail((events) => events.length === 1))
      )

      const response = yield* Effect.promise(() => fetch(url(port, streaming(ours)), { headers: bearer(token) }))
      expect(response.status).toBe(200)
      expect(response.headers.get("content-type")).toContain("text/event-stream")
      const frames = sseFrames(response)
      const parse = (frame: string | undefined) => {
        const [event, data] = (frame ?? "").split("\n")
        expect(event).toBe("event: subscriptions")
        return JSON.parse(data!.slice("data: ".length)) as { subscriptions: Array<{ id: string; ackedThrough: number }> }
      }
      const first = parse(yield* Effect.promise(() => frames.next()))
      expect(first.subscriptions.map((subscription) => subscription.id)).toEqual([mine.id])
      expect(first.subscriptions[0]!.ackedThrough).toBe(0)

      yield* owner.Ack({ id: mine.id, through: event!.number })
      const second = parse(yield* Effect.promise(() => frames.next()))
      expect(second.subscriptions[0]!.ackedThrough).toBe(event!.number)

      const ended = Effect.promise(() => frames.next())
      yield* running.stop
      expect(yield* ended.pipe(Effect.timeout(Duration.seconds(10)))).toBeUndefined()
    }).pipe(Effect.scoped), 90_000)

  it.live("keeps the same token across a restart", () =>
    Effect.gen(function*() {
      const dir = yield* home
      const port = yield* freePort
      yield* configure(dir, { localApiPort: port })
      const first = yield* start(dir)
      const token = yield* tokenOf(dir)
      yield* first.stop
      yield* start(dir)
      expect(yield* tokenOf(dir)).toBe(token)
      const response = yield* eventually(
        Effect.promise(() => fetch(url(port, listing(ours)), { headers: bearer(token) }))
      )
      expect(response.status).toBe(200)
    }).pipe(Effect.scoped), 60_000)

  it.live("keeps the socket and legacy token when credential storage fails", () =>
    Effect.gen(function*() {
      const dir = yield* home
      const port = yield* freePort
      const file = Path.join(dir, "local-api-token")
      const original = Buffer.alloc(32, 4).toString("base64url")
      yield* Effect.promise(() => Fs.writeFile(file, original, { mode: 0o600 }))
      yield* configure(dir, { localApiPort: port })
      const running = yield* start(dir, { credentials: memoryKeychain(undefined, true) })
      expect((yield* running.client.GetSettings()).localApiPort).toBe(port)
      expect(yield* Effect.promise(() => Fs.readFile(file, "utf8"))).toBe(original)
      expect(yield* Effect.promise(() => fetch(url(port, listing(ours))).then(() => false, () => true))).toBe(true)
    }).pipe(Effect.scoped), 60_000)

  it.live("still serves the socket when the port is already taken", () =>
    Effect.gen(function*() {
      const dir = yield* home
      const taken = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("occupied") })
      yield* Effect.addFinalizer(() => Effect.promise(() => taken.stop(true)))
      yield* configure(dir, { localApiPort: taken.port! })
      const running = yield* start(dir)
      expect((yield* running.client.GetSettings()).localApiPort).toBe(taken.port)
      yield* running.stop
      yield* start(dir)
    }).pipe(Effect.scoped), 60_000)
})
