import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer, Stream } from "effect"
import { TestClock } from "effect/testing"
import { ConnectorTest } from "@exangelos/connector-sdk"
import { GitHub, GithubPr } from "../src/index.ts"
import * as Stub from "./stubGitHub.ts"

const token = "ghp_stubbedtoken"
const pullRequest = "acme/api#7"
const time = (minute: string) => `2026-11-12T12:${minute}:00Z`
const note = (id: string, minute: string) => ({ id, login: "olga", body: id, createdAt: time(minute) })

const client = (answers: ReadonlyArray<Stub.Answer>) =>
  Effect.gen(function*() {
    const stub = yield* Stub.make(answers)
    const connector = { layer: GithubPr.connector.layer.pipe(Layer.provide(GitHub.layer), Layer.provide(stub.layer)) }
    return { client: yield* ConnectorTest.makeClient(connector), sent: stub.sent, awaitRequests: stub.awaitRequests }
  })

describe("github-pr connector", () => {
  it.effect("hands over a catalogue of its event types", () =>
    Effect.gen(function*() {
      const { client: connector } = yield* client([])
      const { catalogue } = yield* connector.Handshake()

      expect(catalogue.eventTypes.map((e) => e.type)).toEqual([
        "head.changed",
        "draft.changed",
        "base.changed",
        "conflict.detected",
        "checks.failed",
        "checks.passed",
        "check.passed",
        "review.submitted",
        "review.thread",
        "review.reply",
        "comment.added",
        "merge.ready",
        "reviewer.submitted",
        "review.rerequested",
        "author.activity"
      ])
      expect(catalogue.parameters.main).toBe("pullRequest")
      expect(catalogue.configuration.map((f) => [f._tag, f.key])).toEqual([["Secret", "token"], ["Text", "host"]])
    }).pipe(Effect.scoped))

  it.effect("names a pull request as its subject and refuses what is not one", () =>
    Effect.gen(function*() {
      const { client: connector } = yield* client([])

      expect(yield* connector.Describe({ parameters: { pullRequest: "https://github.com/acme/api/pull/7" } })).toEqual({
        _tag: "Described",
        parameters: { pullRequest: "acme/api#7" },
        subject: "acme/api#7",
        label: "Pull request acme/api#7"
      })
      expect(yield* connector.Describe({ parameters: { pullRequest: "acme/api" } })).toMatchObject({ _tag: "Invalid" })
      expect(yield* connector.Describe({ parameters: { pullRequest: "acme/api#7", ignoreAuthors: ["(bot"] } }))
        .toMatchObject({ _tag: "Invalid" })
      for (const wrong of [{ reviewStates: "PENDING" }, { baseHead: "main" }, { reviewer: "not a login" }]) {
        expect(yield* connector.Describe({ parameters: { pullRequest: "acme/api#7", ...wrong } })).toMatchObject({ _tag: "Invalid" })
      }
    }).pipe(Effect.scoped))

  it.effect("takes list and flag parameters as the strings a command line gives, and keeps the subject", () =>
    Effect.gen(function*() {
      const { client: connector } = yield* client([])

      expect(
        yield* connector.Describe({
          parameters: {
            pullRequest: "acme/api#7",
            ignoreIds: `["https://github.com/acme/api/pull/7#discussion_r1", "IC_2"]`,
            readyWait: "[Rr]eview",
            reviewStates: "approved",
            baseHead: "CURRENT",
            reportExistingThreads: "true"
          }
        })
      ).toMatchObject({
        _tag: "Described",
        subject: "acme/api#7",
        parameters: {
          ignoreIds: ["https://github.com/acme/api/pull/7#discussion_r1", "IC_2"],
          readyWait: ["[Rr]eview"],
          reviewStates: ["APPROVED"],
          baseHead: "current",
          reportExistingThreads: true
        }
      })
    }).pipe(Effect.scoped))

  it.effect("rejects a token GitHub refuses, without repeating the token", () =>
    Effect.gen(function*() {
      const { client: connector } = yield* client([Stub.badCredentials])
      const answer = yield* connector.Configure({ values: { token } })

      expect(answer).toMatchObject({ _tag: "Rejected", reason: expect.stringContaining("Bad credentials") })
      expect(JSON.stringify(answer)).not.toContain(token)
      const error = yield* connector.Watch({ parameters: { pullRequest: "acme/api#7" }, eventTypes: [] }).pipe(
        Stream.runCollect,
        Effect.flip
      )
      expect(error._tag).toBe("CredentialsRejected")
    }).pipe(Effect.scoped))

  it.effect("watches until the pull request is merged, moving the cursor with each poll", () =>
    Effect.gen(function*() {
      const failing = { checks: [{ id: "CR_1", name: "build", conclusion: "FAILURE" }] }
      const { client: connector, sent } = yield* client([
        Stub.viewer,
        Stub.pullRequest(failing),
        Stub.pullRequest({
          ...failing,
          comments: [{ id: "IC_1", login: "ana", body: "Fixing the build", createdAt: "2026-11-12T12:00:30Z" }]
        }),
        Stub.pullRequest({ ...failing, state: "MERGED" })
      ])
      expect(yield* connector.Configure({ values: { token, host: "github.acme.dev" } })).toEqual({ _tag: "Accepted" })

      const ready = yield* Deferred.make<void>()
      const fiber = yield* connector.Watch({ parameters: { pullRequest: "acme/api#7" }, eventTypes: [] }).pipe(
        Stream.tap(() => Deferred.succeed(ready, undefined)),
        Stream.runCollect,
        Effect.forkChild
      )
      yield* Deferred.await(ready)
      yield* TestClock.adjust("3 minutes")
      const items = yield* Fiber.join(fiber)

      expect(items.map((item) => item._tag === "Event" ? item.event.dedupeKey : item._tag)).toEqual([
        `checks.failed/${"a".repeat(40)}/CR_1`,
        "comment.added/IC_1",
        "End"
      ])
      const [first, second, end] = items
      expect(first?._tag === "Event" && second?._tag === "Event" && first.cursor !== second.cursor).toBe(true)
      expect(end).toEqual({ _tag: "End", reason: "The pull request was merged" })
      expect(JSON.stringify(items)).not.toContain(token)
      expect((yield* sent).map((s) => s.url)).toEqual(Array(4).fill("https://github.acme.dev/api/graphql"))
    }).pipe(Effect.scoped))

  const replyAndWrapper = (types: ReadonlyArray<keyof typeof GithubPr.events>) =>
    Effect.gen(function*() {
      const opened = { id: "C_1", login: "ana", createdAt: "2026-11-12T12:00:00Z", review: "R_1" }
      const first = {
        reviews: [{ id: "R_1", login: "ana", body: "", submittedAt: "2026-11-12T12:00:00Z" }],
        threads: [{ id: "T_1", comments: [opened] }]
      }
      const { client: connector } = yield* client([
        Stub.viewer,
        Stub.pullRequest(first),
        Stub.pullRequest({
          reviews: [
            ...first.reviews,
            { id: "R_2", login: "olga", body: "", submittedAt: "2026-11-12T12:01:00Z" },
            { id: "R_3", login: "olga", body: "", submittedAt: "2026-11-12T12:01:30Z" }
          ],
          threads: [
            {
              id: "T_1",
              comments: [
                opened,
                { id: "C_2", login: "olga", createdAt: "2026-11-12T12:01:00Z", review: "R_2" },
                { id: "C_4", login: "olga", createdAt: "2026-11-12T12:01:30Z", review: "R_3" }
              ]
            },
            { id: "T_2", comments: [{ id: "C_3", login: "olga", createdAt: "2026-11-12T12:01:30Z", review: "R_3" }] }
          ]
        }),
        Stub.pullRequest({ state: "MERGED" })
      ])
      yield* connector.Configure({ values: { token } })

      const ready = yield* Deferred.make<void>()
      const fiber = yield* connector.Watch({
        parameters: { pullRequest: "acme/api#7" },
        eventTypes: types.map((type) => GithubPr.events[type].type)
      }).pipe(
        Stream.tap(() => Deferred.succeed(ready, undefined)),
        Stream.runCollect,
        Effect.forkChild
      )
      yield* Deferred.await(ready)
      yield* TestClock.adjust("3 minutes")
      const items = yield* Fiber.join(fiber)
      return items.flatMap((item) => item._tag === "Event" ? [item.event.dedupeKey] : item._tag === "End" ? ["End"] : [])
    }).pipe(Effect.scoped)

  it.effect("wakes once for a reply, not again for the review GitHub files it under", () =>
    Effect.gen(function*() {
      expect(yield* replyAndWrapper([])).toEqual([
        "review.thread/T_2",
        "review.reply/C_2",
        "review.reply/C_4",
        "review.submitted/R_3",
        "End"
      ])
      expect(yield* replyAndWrapper(["review.submitted"])).toEqual(["review.submitted/R_3", "End"])
    }))

  it.effect("shares one series across PR spellings while keeping reviewer history, filters and end items separate", () =>
    Effect.gen(function*() {
      const recentRequest = { id: "Q_bea", login: "bea", createdAt: time("04") }
      const olderRequest = { id: "Q_ana", login: "ana", createdAt: time("03") }
      const firstReviews = { reviewerReviews0: time("02"), reviewerReviews1: time("01") }
      const { client: connector, sent } = yield* client([
        Stub.viewer,
        Stub.pullRequest({ requested: ["ana", "bea"], requests: [recentRequest], olderTimeline: "more", firstReviews }),
        Stub.timelinePage([olderRequest], "unneeded"),
        Stub.pullRequest({ state: "MERGED", comments: [note("new", "05")], firstReviews })
      ])
      yield* connector.Configure({ values: { token } })
      const ready = yield* Deferred.make<void>()
      const ana = yield* connector.Watch({ parameters: { pullRequest, reviewer: "ana" }, eventTypes: [] }).pipe(
        Stream.tap(() => Deferred.succeed(ready, undefined)), Stream.runCollect, Effect.forkChild
      )
      const bea = yield* connector.Watch({
        parameters: { pullRequest: "https://github.com/ACME/API/pull/7", reviewer: "bea", ignoreAuthors: "^olga$" },
        eventTypes: []
      }).pipe(Stream.runCollect, Effect.forkChild)

      yield* Deferred.await(ready)
      yield* TestClock.adjust("1 minute")
      const anaItems = yield* Fiber.join(ana)
      const beaItems = yield* Fiber.join(bea)
      const eventsOf = (items: typeof anaItems) => items.flatMap((item) => item._tag === "Event" ? [item.event] : [])
      expect(eventsOf(anaItems)).toMatchObject([
        { dedupeKey: "review.rerequested/Q_ana", payload: { reviewer: "ana", reviewedAt: time("02") } },
        { dedupeKey: "comment.added/new" },
        { dedupeKey: "author.activity/new" }
      ])
      expect(eventsOf(beaItems)).toMatchObject([
        { dedupeKey: "review.rerequested/Q_bea", payload: { reviewer: "bea", reviewedAt: time("01") } }
      ])
      for (const items of [anaItems, beaItems]) {
        expect(items.at(-1)).toEqual({ _tag: "End", reason: "The pull request was merged" })
      }
      const requests = yield* sent
      expect(requests.map(({ variables }) => variables)).toEqual([
        {},
        { owner: "acme", repo: "api", number: 7, reviewerReviews0: "ana", reviewerReviews1: "bea" },
        { owner: "acme", repo: "api", number: 7, timeline: "more" },
        { owner: "acme", repo: "api", number: 7, reviewerReviews0: "ana", reviewerReviews1: "bea" }
      ])
      expect(requests[1]?.query).toContain("reviewerReviews0: reviews(author: $reviewerReviews0")
      expect(requests[1]?.query).toContain("reviewerReviews1: reviews(author: $reviewerReviews1")
    }).pipe(Effect.scoped))

  it.effect("adds a late older 0.2.3 cursor to the next poll without changing a fresh watch's baseline", () =>
    Effect.gen(function*() {
      const known = note("known", "02")
      const mark = note("seen", "00")
      const older = [mark, note("gap", "01"), note("same-second", "02")]
      const latest = note("latest", "04")
      // The persisted v2 shape written by 0.2.3.
      const old = {
        v: 2,
        head: "a".repeat(40),
        base: { name: "main", oid: "b".repeat(40) },
        conflictReported: false,
        failedReported: [],
        passedReported: false,
        readyReported: false,
        reviews: { at: null, ids: [] },
        comments: { at: mark.createdAt, ids: [mark.id] },
        threads: { at: null, ids: [] },
        replies: { since: null, threads: {} },
        timeline: { at: null, ids: [] },
        draft: false,
        checkPassed: [],
        pin: null,
        reviewer: null
      }
      const { client: connector, sent } = yield* client([
        Stub.viewer,
        Stub.pullRequest({ comments: [known] }),
        Stub.pullRequest({ comments: [known, latest], olderComments: "older" }),
        Stub.commentsPage(older, "before-seen"),
        Stub.pullRequest({ state: "CLOSED", comments: [latest, note("last", "05")] })
      ])
      yield* connector.Configure({ values: { token } })
      const ready = yield* Deferred.make<void>()
      const freshReady = yield* Deferred.make<void>()
      const watch = (seen: Deferred.Deferred<void>, cursor?: string) =>
        connector.Watch({ parameters: { pullRequest }, eventTypes: [], ...(cursor === undefined ? {} : { cursor }) })
          .pipe(Stream.tap(() => Deferred.succeed(seen, undefined)), Stream.runCollect, Effect.forkChild)
      const original = yield* watch(ready)
      yield* Deferred.await(ready)
      yield* TestClock.adjust("10 seconds")
      const resumed = yield* watch(ready, JSON.stringify(old))
      const fresh = yield* watch(freshReady)
      yield* Deferred.await(freshReady)
      expect((yield* sent).map(({ variables }) => variables.comments)).toEqual([
        undefined, undefined, undefined, "older"
      ])
      yield* TestClock.adjust("1 minute")
      const originalItems = yield* Fiber.join(original)
      const keys = (items: typeof originalItems) =>
        items.flatMap((item) => item._tag === "Event" ? [item.event.dedupeKey] : [])
      expect(keys(originalItems)).toEqual(["comment.added/latest", "comment.added/last"])
      expect(keys(yield* Fiber.join(resumed))).toEqual([
        "comment.added/gap", "comment.added/same-second", "comment.added/known", "comment.added/latest", "comment.added/last"
      ])
      const freshItems = yield* Fiber.join(fresh)
      expect(keys(freshItems)).toEqual(["comment.added/last"])
      const baseline = freshItems[0]
      expect(baseline?._tag).toBe("Cursor")
      if (baseline?._tag !== "Cursor") return
      expect(JSON.parse(baseline.cursor)).toEqual({ ...old, comments: { at: latest.createdAt, ids: [latest.id] } })
      expect((yield* sent).map(({ variables }) => variables.comments)).toEqual([
        undefined, undefined, undefined, "older", undefined
      ])
    }).pipe(Effect.scoped))

  it.effect("detaches paused, cancelled and expired streams while the remaining watch continues", () =>
    Effect.gen(function*() {
      const { client: connector, sent } = yield* client([
        Stub.viewer,
        Stub.pullRequest({ firstReviews: { reviewerReviews1: null, reviewerReviews2: null } }),
        Stub.pullRequest({ state: "MERGED", comments: [note("update", "05")] })
      ])
      yield* connector.Configure({ values: { token } })
      const watch = (reviewer?: string) =>
        connector.Watch({ parameters: { pullRequest, ...(reviewer === undefined ? {} : { reviewer }) }, eventTypes: [] })
      const continuing = yield* watch().pipe(Stream.runCollect, Effect.forkChild)
      const paused = yield* watch("ana").pipe(Stream.take(1), Stream.runCollect, Effect.forkChild)
      const cancelledReady = yield* Deferred.make<void>()
      const cancelled = yield* watch("bea").pipe(
        Stream.tap(() => Deferred.succeed(cancelledReady, undefined)),
        Stream.runDrain,
        Effect.forkChild
      )
      const expires = yield* watch("cal").pipe(Stream.runDrain, Effect.timeoutOption("30 seconds"), Effect.forkChild)
      yield* Deferred.await(cancelledReady)
      expect(yield* Fiber.join(paused)).toMatchObject([{ _tag: "Cursor" }])
      yield* Fiber.interrupt(cancelled)
      yield* TestClock.adjust("30 seconds")
      expect(yield* Fiber.join(expires)).toMatchObject({ _tag: "None" })
      yield* TestClock.adjust("30 seconds")
      expect(yield* Fiber.join(continuing)).toMatchObject([
        { _tag: "Cursor" }, { _tag: "Event", event: { dedupeKey: "comment.added/update" } }, { _tag: "End" }
      ])
      expect((yield* sent).map(({ variables }) => variables)).toEqual([
        {},
        { owner: "acme", repo: "api", number: 7, reviewerReviews0: "ana", reviewerReviews1: "bea", reviewerReviews2: "cal" },
        { owner: "acme", repo: "api", number: 7 }
      ])
      yield* TestClock.adjust("2 minutes")
      expect(yield* sent).toHaveLength(3)
    }).pipe(Effect.scoped))

  it.effect("shares quota waits and reports a disappeared PR to both watches", () =>
    Effect.gen(function*() {
      const { client: connector, sent, awaitRequests } = yield* client([
        Stub.viewer,
        Stub.secondaryLimit,
        Stub.pullRequest({ headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "120" } }),
        Stub.ok({ repository: { pullRequest: null } })
      ])
      yield* connector.Configure({ values: { token } })
      const ready = yield* Deferred.make<void>()
      const watch = () => connector.Watch({ parameters: { pullRequest }, eventTypes: [] }).pipe(
        Stream.tap(() => Deferred.succeed(ready, undefined)), Stream.runDrain, Effect.flip, Effect.forkChild
      )
      const first = yield* watch()
      const second = yield* watch()
      yield* awaitRequests(2)
      yield* TestClock.adjust("29 seconds")
      expect(yield* sent).toHaveLength(2)
      yield* TestClock.adjust("1 second")
      yield* Deferred.await(ready)
      expect(yield* sent).toHaveLength(3)
      yield* TestClock.adjust("89 seconds")
      expect(yield* sent).toHaveLength(3)
      yield* TestClock.adjust("1 second")
      for (const watcher of [first, second]) {
        expect(yield* Fiber.join(watcher)).toMatchObject({ _tag: "SourceFailed", reason: expect.stringContaining(pullRequest) })
      }
      expect(yield* sent).toHaveLength(4)
    }).pipe(Effect.scoped))

  it.effect("keeps other PRs, configuration generations and hosts in separate series", () =>
    Effect.gen(function*() {
      const { client: connector, sent } = yield* client([
        Stub.viewer, Stub.pullRequest(), Stub.pullRequest(),
        Stub.viewer, Stub.pullRequest(),
        Stub.viewer, Stub.pullRequest(),
        Stub.viewer, Stub.pullRequest()
      ])
      const watch = (subject: string) => {
        const ready = Deferred.make<void>()
        return Effect.gen(function*() {
          const seen = yield* ready
          yield* connector.Watch({ parameters: { pullRequest: subject }, eventTypes: [] }).pipe(
            Stream.tap(() => Deferred.succeed(seen, undefined)),
            Stream.runDrain,
            Effect.forkScoped
          )
          yield* Deferred.await(seen)
        })
      }
      yield* connector.Configure({ values: { token } })
      yield* watch(pullRequest)
      yield* watch("acme/api#8")
      yield* connector.Configure({ values: { token } })
      yield* watch(pullRequest)
      yield* connector.Configure({ values: { token: "replacement" } })
      yield* watch(pullRequest)
      yield* connector.Configure({ values: { token: "replacement", host: "github.enterprise.test" } })
      yield* watch(pullRequest)
      expect((yield* sent).filter(({ variables }) => variables.number !== undefined).map(({ authorization, url, variables }) =>
        [authorization, url, variables.number]
      )).toEqual([
        [`Bearer ${token}`, "https://api.github.com/graphql", 7],
        [`Bearer ${token}`, "https://api.github.com/graphql", 8],
        [`Bearer ${token}`, "https://api.github.com/graphql", 7],
        ["Bearer replacement", "https://api.github.com/graphql", 7],
        ["Bearer replacement", "https://github.enterprise.test/api/graphql", 7]
      ])
    }).pipe(Effect.scoped))
})
