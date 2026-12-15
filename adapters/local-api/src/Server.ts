import { BunHttpServer } from "@effect/platform-bun"
import { Clock, Deferred, Effect, Option } from "effect"
import { Headers, HttpServerRequest, HttpServerResponse } from "effect/http"
import * as Access from "./Access.ts"

export const loopback = "127.0.0.1"

const messages: Readonly<Record<Access.Refusal, string>> = {
  host_not_allowed: "The Host header is not the loopback address this API listens on.",
  origin_required: "A control request must send an Origin header.",
  origin_not_allowed: "This origin is not allowed.",
  unauthorized: "Send the token as an Authorization: Bearer header.",
  method_not_allowed: "Only GET is served."
}

const baseHeaders = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const

export const errorResponse = (
  status: number,
  code: string,
  message: string,
  headers: Readonly<Record<string, string>> = {}
) => HttpServerResponse.jsonUnsafe({ error: code, message }, { status, headers: { ...baseHeaders, ...headers } })

const header = (request: HttpServerRequest.HttpServerRequest, name: string) =>
  Option.getOrUndefined(Headers.get(request.headers, name))

const pathOf = (target: string): string | undefined => {
  try {
    return new URL(target, `http://${loopback}`).pathname
  } catch {
    return undefined
  }
}

const incoming = (request: HttpServerRequest.HttpServerRequest): Access.Incoming => ({
  method: request.method,
  path: pathOf(request.url),
  host: header(request, "host"),
  origin: header(request, "origin"),
  authorization: header(request, "authorization"),
  requestedMethod: header(request, "access-control-request-method"),
  privateNetwork: header(request, "access-control-request-private-network") === "true"
})

const parse = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.try({ try: () => new URL(request.url, `http://${loopback}`), catch: () => undefined }).pipe(
    Effect.orElseSucceed(() => undefined)
  )

/** The request as routes see it once access allowed it. */
export interface Allowed {
  readonly method: string
  readonly grant: Access.Grant
  readonly contentType: string | undefined
  /** The body as text, or none when it is longer than the limit. */
  readonly text: (limit: number) => Effect.Effect<Option.Option<string>>
}

export type Routes<R> = (
  url: URL,
  stopping: Effect.Effect<void>,
  request: Allowed
) => Effect.Effect<HttpServerResponse.HttpServerResponse, never, R>

const allowed = (request: HttpServerRequest.HttpServerRequest, grant: Access.Grant): Allowed => ({
  method: request.method,
  grant,
  contentType: header(request, "content-type"),
  text: (limit) =>
    Effect.gen(function*() {
      const declared = Number(header(request, "content-length") ?? "0")
      if (!Number.isFinite(declared) || declared > limit) return Option.none<string>()
      const text = yield* request.text.pipe(Effect.orElseSucceed(() => ""))
      return Buffer.byteLength(text) > limit ? Option.none<string>() : Option.some(text)
    })
})

const respond = <R>(policy: Access.Policy, routes: Routes<R>, stopping: Effect.Effect<void>) =>
  Effect.gen(function*() {
    const request = yield* HttpServerRequest.HttpServerRequest
    const decision = Access.decide(policy, incoming(request))
    switch (decision._tag) {
      case "Refuse":
        return errorResponse(decision.status, decision.code, messages[decision.code], decision.headers)
      case "Preflight":
        return HttpServerResponse.empty({ status: 204, headers: { ...baseHeaders, ...decision.headers } })
      case "Proceed": {
        const url = yield* parse(request)
        if (url === undefined) return errorResponse(400, "invalid_request", "The request target is not valid.", decision.headers)
        const response = yield* routes(url, stopping, allowed(request, decision.grant ?? "read"))
        return HttpServerResponse.setHeaders(response, { ...baseHeaders, ...decision.headers })
      }
    }
  })

const handle = <R>(policy: Access.Policy, routes: Routes<R>, stopping: Effect.Effect<void>) =>
  Effect.gen(function*() {
    const request = yield* HttpServerRequest.HttpServerRequest
    const startedAt = yield* Clock.currentTimeMillis
    const response = yield* respond(policy, routes, stopping)
    const endedAt = yield* Clock.currentTimeMillis
    const note = { method: request.method, status: response.status, durationMs: endedAt - startedAt }
    yield* (response.status === 401 || response.status === 403 ? Effect.logWarning : Effect.logDebug)(
      "local API request"
    ).pipe(Effect.annotateLogs(note))
    return response
  })

export const serve = <R>(policy: Access.Policy, routes: Routes<R>) =>
  Effect.gen(function*() {
    const server = yield* BunHttpServer.make({ port: policy.port, hostname: loopback, idleTimeout: 60 })
    const stopped = yield* Deferred.make<void>()
    yield* server.serve(handle(policy, routes, Deferred.await(stopped)))
    yield* Effect.addFinalizer(() => Deferred.succeed(stopped, undefined))
  })
