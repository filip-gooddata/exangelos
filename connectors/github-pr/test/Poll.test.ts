import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer, Redacted, Stream } from "effect"
import { TestClock } from "effect/testing"
import { noFilters } from "../src/Diff.ts"
import * as GitHub from "../src/GitHub.ts"
import * as Poll from "../src/Poll.ts"
import * as Stub from "./stubGitHub.ts"

describe("shared PR polling", () => {
  it.effect("rebuilds the retry after one reviewer leaves and another joins during backoff", () =>
    Effect.gen(function*() {
      const stub = yield* Stub.make([
        Stub.secondaryLimit,
        Stub.pullRequest({ headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "120" } })
      ])
      const poll = yield* Poll.make.pipe(Effect.provide(Layer.provide(GitHub.layer, stub.layer)))
      const connection = { host: "github.com", token: Redacted.make("test-token") }
      const watch = (reviewer: string) =>
        poll.watch(connection, { owner: "acme", repo: "api", number: 7 }, { ...noFilters, reviewer }, undefined)
          .pipe(Stream.runHead, Effect.forkChild)
      const ana = yield* watch("ana")
      yield* stub.awaitRequests(1)
      yield* TestClock.adjust("1 second")
      const bea = yield* watch("bea")
      yield* TestClock.adjust("1 second")
      yield* Fiber.interrupt(ana)
      yield* TestClock.adjust("26 seconds")
      expect(yield* stub.sent).toHaveLength(1)
      yield* TestClock.adjust("4 seconds")
      expect((yield* stub.sent).map((s) => s.variables.reviewerReviews0)).toEqual(["ana", "bea"])
      expect(yield* Fiber.join(bea)).toMatchObject({ _tag: "Some" })
    }))

  it.effect("lets a fast watch run ahead and pages from the slow watch's own mark when it pulls again", () =>
    Effect.gen(function*() {
      const note = (id: string, minute: number) => ({
        id, login: "ana", body: id, createdAt: `2026-11-12T12:0${minute}:00Z`
      })
      const before = note("before", 0)
      const middle = note("middle", 1)
      const last = note("last", 2)
      const stub = yield* Stub.make([
        Stub.pullRequest({ comments: [before] }),
        Stub.pullRequest({ comments: [before, middle] }),
        Stub.pullRequest({ state: "MERGED", comments: [last], olderComments: "before-last" }),
        Stub.commentsPage([middle], "before-middle"),
        Stub.commentsPage([before], null)
      ])
      const poll = yield* Poll.make.pipe(Effect.provide(Layer.provide(GitHub.layer, stub.layer)))
      const connection = { host: "github.com", token: Redacted.make("test-token") }
      const watch = () => poll.watch(connection, { owner: "acme", repo: "api", number: 7 }, noFilters, undefined)
      const slowReady = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const fast = yield* watch().pipe(Stream.runCollect, Effect.forkChild)
      const slow = yield* watch().pipe(
        Stream.tap(({ events, end }) =>
          events.length === 0 && end === null
            ? Deferred.succeed(slowReady, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void),
        Stream.runCollect,
        Effect.forkChild
      )

      yield* Deferred.await(slowReady)
      yield* TestClock.adjust("70 seconds")
      expect((yield* stub.sent).map(({ variables }) => variables.comments)).toEqual([undefined, undefined])
      yield* Deferred.succeed(release, undefined)
      yield* TestClock.adjust("50 seconds")
      const fastBatches = yield* Fiber.join(fast)
      const slowBatches = yield* Fiber.join(slow)
      const keys = (batches: typeof fastBatches) => batches.map(({ events }) => events.map(({ dedupeKey }) => dedupeKey))
      expect(keys(fastBatches)).toEqual([[], ["comment.added/middle"], ["comment.added/last"]])
      expect(keys(slowBatches)).toEqual([[], ["comment.added/middle", "comment.added/last"]])
      expect(slowBatches.at(-1)?.end).toBe("merged")
      expect((yield* stub.sent).map(({ variables }) => variables.comments)).toEqual([
        undefined, undefined, undefined, "before-last", "before-middle"
      ])
    }))
})
