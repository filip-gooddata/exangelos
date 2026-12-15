import { Effect, Layer, Option } from "effect"
import { layer as githubLayer } from "../src/GitHub.ts"
import { layer } from "../src/JiraClient.ts"
import { HttpClient, HttpClientError, HttpClientResponse, UrlParams } from "effect/http"
import type { HttpClientRequest } from "effect/http"

export interface StubAnswer {
  readonly status: number
  readonly body?: unknown
  readonly rawBody?: string | ReadableStream<Uint8Array>
  readonly headers?: Record<string, string>
}

export interface StubCall {
  readonly path: string
  readonly param: (name: string) => string | undefined
  readonly request: HttpClientRequest.HttpClientRequest
}

/**
 * An HttpClient layer that answers each request from `answer` and never reaches the network.
 * `unreachable` fails the request as if the host never answered.
 */
export const stubJira = (answer: (call: StubCall) => StubAnswer | "unreachable") =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      const path = request.url.replace(/^https:\/\/[^/]+/, "").split("?")[0] ?? ""
      const param = (name: string) => Option.getOrUndefined(UrlParams.getFirst(request.urlParams, name))
      const reply = answer({ path, param, request })
      if (reply === "unreachable") {
        return Effect.fail(
          new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request }) })
        )
      }
      const init = reply.headers === undefined ? { status: reply.status } : { status: reply.status, headers: reply.headers }
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response(reply.rawBody ?? JSON.stringify(reply.body ?? {}), init))
      )
    })
  )

export const person = (name: string) => ({ accountId: `id-${name}`, displayName: name })

export const history = (id: number, created: string, items: ReadonlyArray<Record<string, unknown>>) => ({
  id: String(id),
  created,
  author: person("Mia"),
  items
})

export const comment = (id: number, created: string, text: string) => ({
  id: String(id),
  created,
  author: person("Ana"),
  body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] }
})

/** Serves an oldest-first list `pageSize` items at a time, honouring startAt, as Jira does. */
export const page = <A>(all: ReadonlyArray<A>, startAt: number, pageSize: number) =>
  ({ startAt, total: all.length, items: all.slice(startAt, startAt + pageSize) })

/** The real JiraClient and GitHub client over the stub. Jira and GitHub paths do not overlap. */
export const jiraWith = (answer: (call: StubCall) => StubAnswer | "unreachable") =>
  Layer.provide(Layer.merge(layer, githubLayer), stubJira(answer))
