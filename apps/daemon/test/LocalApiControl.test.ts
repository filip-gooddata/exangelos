import * as Fs from "node:fs/promises"
import * as Path from "node:path"
import { BunServices } from "@effect/platform-bun"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option } from "effect"
import { Ids, type Session, type Subscription } from "@exangelos/domain"
import { Token } from "@exangelos/local-api"
import { credentials, eventually, home, installTemplate, start } from "./support.ts"

const template = Ids.ConnectorName.make("template")
const thread: Session.Session = { harness: "t3", sessionId: "control-thread" }
const workflow: Session.Target = { harness: "t3-workflow", sessionId: "run_1/pr-drive/wake-run_1" }
const sibling: Session.Target = { harness: "t3-workflow", sessionId: "run_1/pr-drive/other-channel" }
const desktop = "t3code://app"

const freePort = Effect.promise(async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") })
  const port = server.port
  await server.stop(true)
  return port!
})

const configure = (dir: string, settings: Record<string, unknown>) =>
  Effect.promise(() => Fs.writeFile(Path.join(dir, "settings.json"), JSON.stringify(settings)))

const tokenOf = (dir: string, kind: Token.Kind = "read") =>
  Effect.flatMap(Token.read(Path.join(dir, "local-api-token"), kind), (token) =>
    Option.isSome(token) ? Effect.succeed(token.value) : Effect.fail("no token yet" as const)).pipe(
    Effect.provide(Layer.merge(credentials, BunServices.layer))
  )

const url = (port: number, path: string) => `http://127.0.0.1:${port}${path}`
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
const targetParam = (target: Session.Target) => `target=${encodeURIComponent(`${target.harness}:${target.sessionId}`)}`

interface Row {
  readonly id: string
  readonly wakeTarget?: Session.Target
  readonly state: { readonly _tag: string }
  readonly health: { readonly status: string; readonly by?: string }
  readonly revision: string
  readonly actions: ReadonlyArray<string>
}

const made: Array<string> = []

/** Subscribes to the same eventless subject each time, saying the earlier ones are fine. */
const subscribeTo = (
  client: { readonly Subscribe: (payload: any) => Effect.Effect<Subscription.Subscription, any> },
  target: Session.Target | undefined,
  ticks: number
) =>
  client.Subscribe({
    connector: template,
    parameters: { ticks },
    intent: "Wait for a tick",
    target: target === undefined ? { _tag: "PullOnly" } : { _tag: "Session", session: target },
    similarOk: [...made]
  }).pipe(Effect.tap((subscription) => Effect.sync(() => made.push(subscription.id))))

const getJson = (port: number, path: string, token: string) =>
  Effect.promise(async () => {
    const response = await fetch(url(port, path), { headers: bearer(token) })
    return { status: response.status, body: await response.json() as any }
  })

const rowsFor = (port: number, token: string, targets: ReadonlyArray<Session.Target>) =>
  Effect.map(getJson(port, `/v1/subscriptions?${targets.map(targetParam).join("&")}`, token), ({ body }) =>
    body.subscriptions as ReadonlyArray<Row>)

const post = (
  port: number,
  path: string,
  options: {
    readonly token: string
    readonly origin?: string | undefined
    readonly contentType?: string
    readonly body: unknown
  }
) =>
  Effect.promise(async () => {
    const response = await fetch(url(port, path), {
      method: "POST",
      headers: {
        ...bearer(options.token),
        ...(options.origin === undefined ? {} : { origin: options.origin }),
        "content-type": options.contentType ?? "application/json"
      },
      body: typeof options.body === "string" ? options.body : JSON.stringify(options.body)
    })
    const text = await response.text()
    return { status: response.status, body: text === "" ? undefined : JSON.parse(text) as any }
  })

const expectation = (row: Row) => ({ expectedRevision: row.revision, expectedTarget: row.wakeTarget ?? null })

describe("Local API scoped reads and health", () => {
  it.live("serves exact workflow targets next to the v1 session form, with health, revision and actions", () =>
    Effect.gen(function*() {
      const dir = yield* home
      const port = yield* freePort
      yield* configure(dir, { localApiPort: port })
      const running = yield* start(dir)
      const token = yield* tokenOf(dir)
      yield* installTemplate(running.client, dir)
      const own = yield* subscribeTo(yield* running.as(thread), thread, 0)
      const watched = yield* subscribeTo(running.client, workflow, 0)
      const other = yield* subscribeTo(running.client, sibling, 0)
      yield* subscribeTo(running.client, undefined, 0)

      const health = yield* getJson(port, "/v1/health", token)
      expect(health.status).toBe(200)
      expect(health.body).toMatchObject({
        api: 2,
        capabilities: ["subscriptions.read", "subscriptions.targets", "subscriptions.health"],
        connectors: [{ name: "template", available: true }]
      })
      expect(typeof health.body.daemon.version).toBe("string")

      const single = yield* eventually(Effect.gen(function*() {
        const rows = yield* rowsFor(port, token, [workflow])
        return rows[0]?.health.status === "watching" ? rows : yield* Effect.fail("not watching yet" as const)
      }))
      expect(single.map((row) => row.id)).toEqual([watched.id])
      expect(single[0]).toMatchObject({ wakeTarget: workflow, actions: ["pause", "cancel"] })
      expect(single[0]!.revision).toMatch(/^r1-[0-9a-f]{16}$/)

      const both = yield* rowsFor(port, token, [workflow, thread, workflow])
      expect(both.map((row) => row.id).sort()).toEqual([own.id, watched.id].sort())
      expect((yield* rowsFor(port, token, [sibling])).map((row) => row.id)).toEqual([other.id])

      const legacy = yield* getJson(port, `/v1/subscriptions?harness=t3&session=${thread.sessionId}`, token)
      expect(legacy.body.subscriptions.map((row: Row) => row.id)).toEqual([own.id])

      const tooMany = Array.from({ length: 33 }, (_, index) => `target=t3:thread-${index}`).join("&")
      for (
        const query of [
          "target=nothing",
          "target=t3-workflow:run_1/pr-drive",
          `target=t3:x&harness=t3&session=x`,
          "harness=t3-workflow&session=run_1/pr-drive/wake-run_1",
          tooMany
        ]
      ) {
        const refused = yield* getJson(port, `/v1/subscriptions?${query}`, token)
        expect(refused.status, query).toBe(400)
        expect(refused.body.error).toBe("invalid_request")
      }

      const noControl = yield* post(port, `/v1/subscriptions/${watched.id}/pause`, {
        token,
        origin: desktop,
        body: expectation(single[0]!)
      })
      expect(noControl.status).toBe(405)
      expect((yield* getJson(port, `/v1/subscriptions/${watched.id}/pause`, token)).status).toBe(404)
      expect((yield* rowsFor(port, token, [workflow]))[0]!.state._tag).toBe("Active")
    }).pipe(Effect.scoped), 90_000)

  it.live("streams snapshots for exact targets", () =>
    Effect.gen(function*() {
      const dir = yield* home
      const port = yield* freePort
      yield* configure(dir, { localApiPort: port })
      const running = yield* start(dir)
      const token = yield* tokenOf(dir)
      yield* installTemplate(running.client, dir)
      const watched = yield* subscribeTo(running.client, workflow, 0)
      const first = yield* Effect.promise(async () => {
        const controller = new AbortController()
        const response = await fetch(url(port, `/v1/subscriptions/stream?${targetParam(workflow)}`), {
          headers: bearer(token),
          signal: controller.signal
        })
        const reader = response.body!.getReader()
        let text = ""
        while (!text.includes("\n\n")) {
          const chunk = await reader.read()
          if (chunk.done) break
          text += new TextDecoder().decode(chunk.value)
        }
        controller.abort()
        return { status: response.status, text }
      })
      expect(first.status).toBe(200)
      const data = JSON.parse(first.text.split("\n")[1]!.slice("data: ".length))
      expect(data.subscriptions.map((row: Row) => row.id)).toEqual([watched.id])
    }).pipe(Effect.scoped), 90_000)
})

describe("Local API controls", () => {
  it.live("pauses, resumes and cancels as you with the control token, checking revision and target", () =>
    Effect.gen(function*() {
      const dir = yield* home
      const port = yield* freePort
      yield* configure(dir, { localApiPort: port, localApiControl: true })
      const running = yield* start(dir)
      const token = yield* tokenOf(dir)
      const control = yield* tokenOf(dir, "control")
      expect(control).not.toBe(token)
      yield* installTemplate(running.client, dir)
      const watched = yield* subscribeTo(running.client, workflow, 0)
      const other = yield* subscribeTo(running.client, sibling, 0)

      const health = yield* getJson(port, "/v1/health", token)
      expect(health.body.capabilities).toContain("subscriptions.control")

      const read = (yield* rowsFor(port, token, [workflow]))[0]!
      const path = (action: string) => `/v1/subscriptions/${watched.id}/${action}`
      const asDesktop = (action: string, body: unknown, change: Partial<Parameters<typeof post>[2]> = {}) =>
        post(port, path(action), { token: control, origin: desktop, body, ...change })

      for (
        const [change, status, error] of [
          [{ token }, 401, "unauthorized"],
          [{ origin: undefined }, 403, "origin_required"],
          [{ origin: "http://localhost:5173" }, 403, "origin_not_allowed"],
          [{ contentType: "text/plain" }, 415, "unsupported_media_type"],
          [{ body: "x".repeat(5000) }, 413, "payload_too_large"],
          [{ body: { expectedRevision: read.revision } }, 400, "invalid_request"],
          [{ body: "{" }, 400, "invalid_request"]
        ] as const
      ) {
        const refused = yield* asDesktop("pause", expectation(read), change)
        expect(refused.status, error).toBe(status)
        expect(refused.body.error).toBe(error)
      }
      const unknown = yield* post(port, "/v1/subscriptions/sub_missing/pause", { token: control, origin: desktop, body: expectation(read) })
      expect(unknown.status).toBe(404)
      for (const id of ["%E0%A4%A", "not-an-id", "sub_ABC"]) {
        const malformed = yield* post(port, `/v1/subscriptions/${id}/pause`, { token: control, origin: desktop, body: expectation(read) })
        expect(malformed.status, id).toBe(400)
      }
      expect((yield* getJson(port, `/v1/subscriptions?${targetParam(workflow)}`, control)).status).toBe(401)
      expect((yield* rowsFor(port, token, [workflow]))[0]!.revision).toBe(read.revision)

      const wrongTarget = yield* asDesktop("pause", { ...expectation(read), expectedTarget: sibling })
      expect(wrongTarget.status).toBe(409)
      expect(wrongTarget.body).toMatchObject({ error: "target_mismatch", subscription: { id: watched.id, state: { _tag: "Active" } } })

      const paused = yield* asDesktop("pause", expectation(read))
      expect(paused.status).toBe(200)
      expect(paused.body).toMatchObject({
        applied: true,
        subscription: {
          id: watched.id,
          state: { _tag: "Paused", reason: { _tag: "Actor", actor: { _tag: "You" } } },
          health: { status: "paused", by: "human" },
          actions: ["resume", "cancel"]
        }
      })
      expect(paused.body.subscription.revision).not.toBe(read.revision)

      const again = yield* asDesktop("pause", expectation(read))
      expect(again.body).toMatchObject({ applied: false, subscription: { revision: paused.body.subscription.revision } })

      const stale = yield* asDesktop("resume", expectation(read))
      expect(stale.status).toBe(409)
      expect(stale.body).toMatchObject({ error: "revision_mismatch", subscription: { revision: paused.body.subscription.revision } })

      const resumed = yield* asDesktop("resume", expectation(paused.body.subscription))
      expect(resumed.body).toMatchObject({ applied: true, subscription: { state: { _tag: "Active" }, actions: ["pause", "cancel"] } })

      const cancelled = yield* asDesktop("cancel", expectation(resumed.body.subscription))
      expect(cancelled.body).toMatchObject({
        applied: true,
        subscription: { state: { _tag: "Cancelled", actor: { _tag: "You" } }, health: { status: "cancelled", by: "human" }, actions: [] }
      })
      const terminal = yield* asDesktop("resume", expectation(cancelled.body.subscription))
      expect(terminal.status).toBe(409)
      expect(terminal.body).toMatchObject({ error: "not_allowed", state: "Cancelled" })

      const shown = yield* running.client.Show({ id: watched.id })
      expect(shown.changes.filter((change) => change.kind !== "create").map(({ kind, actor, detail }) => ({ kind, actor, detail })))
        .toEqual([
          { kind: "pause", actor: { _tag: "You" }, detail: "local-api" },
          { kind: "resume", actor: { _tag: "You" }, detail: "local-api" },
          { kind: "cancel", actor: { _tag: "You" }, detail: "local-api" }
        ])
      expect((yield* rowsFor(port, token, [sibling])).map((row) => [row.id, row.state._tag])).toEqual([[other.id, "Active"]])
    }).pipe(Effect.scoped), 90_000)

  it.live("answers a control preflight only for the allowed origin", () =>
    Effect.gen(function*() {
      const dir = yield* home
      const port = yield* freePort
      yield* configure(dir, { localApiPort: port, localApiControl: true })
      yield* start(dir)
      yield* tokenOf(dir, "control")
      const preflight = (origin: string | undefined) =>
        Effect.promise(async () => {
          const response = await fetch(url(port, "/v1/subscriptions/sub_abc/cancel"), {
            method: "OPTIONS",
            headers: {
              "access-control-request-method": "POST",
              ...(origin === undefined ? {} : { origin })
            }
          })
          return { status: response.status, methods: response.headers.get("access-control-allow-methods") }
        })
      expect(yield* preflight(desktop)).toEqual({ status: 204, methods: "POST" })
      expect((yield* preflight(undefined)).status).toBe(403)
      expect((yield* preflight("http://localhost:5173")).status).toBe(403)
    }).pipe(Effect.scoped), 60_000)
})
