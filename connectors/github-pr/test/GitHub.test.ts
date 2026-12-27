import { describe, expect, it } from "@effect/vitest"
import { Duration, Effect, Fiber, Layer, Redacted } from "effect"
import { TestClock } from "effect/testing"
import * as GitHub from "../src/GitHub.ts"
import * as Stub from "./stubGitHub.ts"

const ref = { owner: "acme", repo: "api", number: 7 }
const connection = (host = "github.com"): GitHub.Connection => ({ host, token: Redacted.make("ghp_stubbed") })

const fetchOne = (
  connection: GitHub.Connection,
  since?: GitHub.Since,
  reviewer: GitHub.ReviewerQuery | null = null
) => {
  const query = { since, reviewer }
  return GitHub.GitHub.use((github) => github.pullRequest(connection, ref, [query])).pipe(
    Effect.map(({ snapshots }) => ({ snapshot: snapshots.get(query)! }))
  )
}

const fetch = (answers: ReadonlyArray<Stub.Answer>, host?: string) =>
  Effect.gen(function*() {
    const stub = yield* Stub.make(answers)
    const result = yield* fetchOne(connection(host)).pipe(
      Effect.result,
      Effect.provide(Layer.provide(GitHub.layer, stub.layer))
    )
    return { result, sent: yield* stub.sent }
  })

describe("GitHub", () => {
  it.effect("reads a pull request with one query to the Enterprise host it is given", () =>
    Effect.gen(function*() {
      const { result, sent } = yield* fetch(
        [Stub.pullRequest({ checks: [{ id: "CR_1", name: "build", conclusion: "FAILURE" }] })],
        "github.acme.dev"
      )

      expect(result._tag).toBe("Success")
      if (result._tag !== "Success") return
      expect(result.success.snapshot).toMatchObject({
        head: "a".repeat(40),
        requiredChecks: ["build"],
        checks: [{ name: "build", outcome: "failed", required: true }]
      })
      expect(sent.map((s) => [s.url, s.authorization, s.variables])).toEqual([
        ["https://github.acme.dev/api/graphql", "Bearer ghp_stubbed", { owner: "acme", repo: "api", number: 7 }]
      ])
    }))

  it.effect("tells a refused token from a missing repository, without the token in the reason", () =>
    Effect.gen(function*() {
      const refused = yield* fetch([{ status: 401, body: { message: "Bad credentials for ghp_stubbed" } }])
      const missing = yield* fetch([Stub.notFound("acme", "api")])

      expect(refused.result).toMatchObject({ _tag: "Failure", failure: { _tag: "Unauthorized" } })
      expect(missing.result).toMatchObject({ _tag: "Failure", failure: { _tag: "NotFound" } })
      expect(JSON.stringify([refused.result, missing.result])).not.toContain("ghp_stubbed")
    }))

  it.effect("reads how long a secondary rate limit asks it to wait", () =>
    Effect.gen(function*() {
      const { result } = yield* fetch([Stub.secondaryLimit])

      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "RateLimited" } })
      if (result._tag === "Failure" && result.failure._tag === "RateLimited") {
        expect(Duration.toSeconds(result.failure.retryAfter)).toBe(30)
      }
    }))

  it.effect("waits for the exhausted GraphQL counter to reset or a minute without headers", () =>
    Effect.gen(function*() {
      const body = { errors: [{ type: "RATE_LIMIT", code: "graphql_rate_limit", message: "API rate limit already exceeded" }] }
      const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "180" }
      const limited = yield* fetch([{ status: 200, body, headers }])
      const fallback = yield* fetch([{ status: 200, body }])

      expect(limited.result).toMatchObject({ failure: { _tag: "RateLimited", retryAfter: Duration.seconds(180) } })
      expect(fallback.result).toMatchObject({ failure: { _tag: "RateLimited", retryAfter: Duration.minutes(1) } })
    }))

  it.effect("reads back past ten pages, waiting out an exhausted quota and a secondary limit between them", () =>
    Effect.gen(function*() {
      const at = (n: number) => ({ id: `IC_${n}`, login: "ana", body: `note ${n}`, createdAt: `2026-11-12T01:${String(n).padStart(2, "0")}:00Z` })
      const older = (n: number) => n > 1 ? `before-${n}` : null
      const stub = yield* Stub.make([
        Stub.pullRequest({ comments: [at(12)], olderComments: "before-12", headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "60" } }),
        Stub.secondaryLimit,
        ...[11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => Stub.commentsPage([at(n)], older(n)))
      ])
      const since: GitHub.Since = {
        reviews: null,
        comments: "2026-11-12T00:00:00Z",
        threads: null,
        timeline: null
      }
      const fiber = yield* fetchOne(connection(), since).pipe(
        Effect.provide(Layer.provide(GitHub.layer, stub.layer)),
        Effect.forkChild
      )

      yield* TestClock.adjust("59 seconds")
      expect(yield* stub.sent).toHaveLength(1)
      yield* TestClock.adjust("1 second")
      expect(yield* stub.sent).toHaveLength(2)
      yield* TestClock.adjust("30 seconds")
      const { snapshot } = yield* Fiber.join(fiber)

      expect(snapshot.comments.map((c) => c.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((n) => `IC_${n}`))
      expect((yield* stub.sent).map((s) => s.variables.comments)).toEqual([
        undefined,
        "before-12",
        "before-12",
        ...[11, 10, 9, 8, 7, 6, 5, 4, 3, 2].map((n) => `before-${n}`)
      ])
    }))

  it.effect("reads every page of a thread's replies", () =>
    Effect.gen(function*() {
      const c = (id: string, minute: number) => ({ id, login: "ana", createdAt: `2026-11-12T10:${String(minute).padStart(2, "0")}:00Z` })
      const stub = yield* Stub.make([
        Stub.pullRequest({ threads: [{ id: "T_1", comments: [c("R_9", 9)], olderReplies: "before-9" }] }),
        Stub.threadReplies([c("R_5", 5), c("R_8", 8)], "before-5"),
        Stub.threadReplies([c("R_1", 1), c("R_4", 4)], null)
      ])
      const since: GitHub.Since = {
        reviews: null,
        comments: null,
        threads: null,
        timeline: null
      }
      const { snapshot } = yield* fetchOne(connection(), since).pipe(
        Effect.provide(Layer.provide(GitHub.layer, stub.layer))
      )

      expect(snapshot.threads[0]?.replies.map((r) => r.id)).toEqual(["R_1", "R_4", "R_5", "R_8"])
      expect((yield* stub.sent).map((s) => s.variables.before)).toEqual([undefined, "before-9", "before-5"])
    }))

  it.effect("reads every page of threads on the first poll, so threads open at launch can be reported", () =>
    Effect.gen(function*() {
      const c = (id: string) => ({ id, login: "ana", createdAt: "2026-11-12T10:00:00Z" })
      const threads = Array.from({ length: 41 }, (_, i) => ({ id: `T_${i}`, comments: [c(`C_${i}`)] }))
      const first = Stub.pullRequest({ threads: threads.slice(1), olderThreads: "before-T_1" })
      const older = Stub.threadsPage(threads.slice(0, 1), null)
      const changed = Stub.pullRequest({
        threads: [...threads.slice(1, 40), { id: "T_40", comments: [c("C_40"), c("reply")] }],
        olderThreads: "before-T_1"
      })
      const stub = yield* Stub.make([first, older, changed, older])
      const poll = (since: GitHub.Since | undefined) =>
        fetchOne(connection(), since).pipe(
          Effect.provide(Layer.provide(GitHub.layer, stub.layer))
        )

      const initial = yield* poll(undefined)
      expect(initial.snapshot.threads.map((t) => t.id)).toEqual(threads.map((t) => t.id))
      // A reply on an already read page appears on the next poll.
      const next = yield* poll({ reviews: null, comments: null, threads: null, timeline: null })
      expect(next.snapshot.threads.map((t) => t.id)).toEqual(threads.map((t) => t.id))
      expect(next.snapshot.threads[40]?.replies.map((r) => r.id)).toEqual(["reply"])
      const sent = yield* stub.sent
      expect(sent.map((s) => s.variables.threads)).toEqual([undefined, "before-T_1", undefined, "before-T_1"])
      for (const request of sent) expect(request.query).toContain("reviewThreads(last: 40, before: $threads)")
    }))

  it.effect("reads older reply pages even when they start before the last reply seen, for replies published late", () =>
    Effect.gen(function*() {
      const c = (id: string) => ({ id, login: "ana", createdAt: "2026-11-12T10:05:00Z" })
      const stub = yield* Stub.make([
        Stub.pullRequest({ threads: [{ id: "T_1", comments: [c("R_1"), c("R_2")], olderReplies: "before-R_1" }] }),
        Stub.threadReplies([{ id: "R_0", login: "bo", createdAt: "2026-11-12T10:00:00Z" }], null)
      ])
      const since: GitHub.Since = {
        reviews: null,
        comments: null,
        threads: null,
        timeline: null
      }
      yield* fetchOne(connection(), since).pipe(
        Effect.provide(Layer.provide(GitHub.layer, stub.layer))
      )

      expect(yield* stub.sent).toHaveLength(2)
    }))

  it.effect("reads the timeline back to the request outstanding for a reviewer it starts watching for", () =>
    Effect.gen(function*() {
      const stub = yield* Stub.make([
        Stub.pullRequest({
          requested: ["vera"],
          requests: [{ id: "Q_2", login: "bo", createdAt: "2026-11-12T10:00:00Z" }],
          olderTimeline: "before-Q_2"
        }),
        Stub.timelinePage([{ id: "Q_1", login: "vera", createdAt: "2026-11-11T10:00:00Z" }], "before-Q_1")
      ])
      const { snapshot } = yield* fetchOne(connection(), undefined, { login: "vera", findRequest: true }).pipe(
        Effect.provide(Layer.provide(GitHub.layer, stub.layer))
      )

      expect(snapshot.reviewRequests.map((r) => r.id)).toEqual(["Q_1", "Q_2"])
      expect((yield* stub.sent).map((s) => s.variables.timeline)).toEqual([undefined, "before-Q_2"])
    }))
})
