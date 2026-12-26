import { Clock, Deferred, Duration, Effect, Exit, Latch, Option, Scope, Semaphore, Stream } from "effect"
import * as Cursor from "./Cursor.ts"
import { type Emitted, type EndReason, type Filters, type Memory, step } from "./Diff.ts"
import {
  type Connection,
  type Fetched,
  GitHub,
  type NotFound,
  type PullRequestQuery,
  type Quota,
  type Unauthorized,
  type Unavailable
} from "./GitHub.ts"
import * as Login from "./Login.ts"
import * as PullRequestRef from "./PullRequestRef.ts"
import type { Snapshot } from "./Snapshot.ts"

const interval = Duration.minutes(1)
const attempts = 4

const transientBackoff = (failures: number) => Duration.seconds(15 * 2 ** failures)

const limitBackoff = (refusals: number, asked: Duration.Duration) =>
  refusals === 0 ? asked : Duration.max(asked, Duration.min(Duration.minutes(2 ** refusals), Duration.minutes(15)))

export interface Polled {
  readonly events: ReadonlyArray<Emitted>
  readonly cursor: string
  readonly end: EndReason | null
}

type PollError = Unauthorized | NotFound | Unavailable
type Sample = { readonly snapshot: Snapshot; readonly now: number }
type Reply = Deferred.Deferred<Sample, PollError>
type Pull = { readonly query: PullRequestQuery; readonly initial: boolean }

interface Series {
  readonly scope: Scope.Closeable
  readonly wake: Latch.Latch
  readonly initial: Latch.Latch
  readonly pending: Map<Reply, Pull>
  members: number
}

const queryFor = (memory: Memory | undefined, login: string | null): PullRequestQuery => ({
  since: memory === undefined ? undefined : {
    reviews: memory.reviews.at,
    comments: memory.comments.at,
    threads: memory.threads.at,
    timeline: memory.timeline.at
  },
  reviewer: login === null ? null : {
    login,
    findRequest: memory?.reviewer == null || !Login.same(memory.reviewer.login, login)
  }
})

const waitForNext = (series: Series, quota: Option.Option<Quota>, now: number) => {
  const cooldown = Option.isSome(quota) && quota.value.remaining === 0 ? Math.max(quota.value.resetAt - now, 0) : 0
  const remaining = Math.max(Duration.toMillis(interval) - cooldown, 0)
  return Effect.sleep(Duration.millis(cooldown)).pipe(
    Effect.andThen(Effect.raceFirst(Effect.sleep(Duration.millis(remaining)), series.initial.await))
  )
}

export const make = Effect.gen(function*() {
  const github = yield* GitHub
  // Each successful Configure supplies a new connection object, even for the same host and token.
  const connections = new WeakMap<Connection, Map<string, Series>>()
  const registry = yield* Semaphore.make(1)

  const run = (series: Series, connection: Connection, ref: PullRequestRef.PullRequestRef) =>
    Effect.gen(function*() {
      const fetch = (
        queries: ReadonlyArray<PullRequestQuery>,
        failures: number,
        refusals: number
      ): Effect.Effect<Fetched, PollError> =>
        github.pullRequest(connection, ref, queries).pipe(
          Effect.catchTags({
            RateLimited: ({ retryAfter }) =>
              Effect.sleep(limitBackoff(refusals, retryAfter)).pipe(
                Effect.andThen(() => fetch(queries, failures, refusals + 1))
              ),
            Unavailable: (error) =>
              failures + 1 >= attempts
                ? Effect.fail(error)
                : Effect.sleep(transientBackoff(failures)).pipe(
                  Effect.andThen(() => fetch(queries, failures + 1, refusals))
                )
          })
        )

      while (true) {
        yield* series.wake.await
        // Let concurrently started pulls register before taking this round's requests.
        yield* Effect.yieldNow
        const batch = [...series.pending]
        series.pending.clear()
        series.wake.closeUnsafe()
        series.initial.closeUnsafe()
        if (batch.length === 0) continue

        const result = yield* Effect.exit(fetch(batch.map(([, pull]) => pull.query), 0, 0))
        const now = yield* Clock.currentTimeMillis
        if (Exit.isFailure(result)) {
          for (const [reply] of batch) yield* Deferred.failCause(reply, result.cause)
          continue
        }
        for (const [reply, { query }] of batch) {
          yield* Deferred.succeed(reply, { snapshot: result.value.snapshots.get(query)!, now })
        }
        // A newly attached watch starts with a live poll, including when it joins between regular rounds.
        yield* waitForNext(series, result.value.quota, now)
      }
    })

  const watch = (
    connection: Connection,
    ref: PullRequestRef.PullRequestRef,
    filters: Filters,
    cursor: string | undefined
  ): Stream.Stream<Polled, PollError> =>
    Stream.unwrap(Effect.gen(function*() {
      const key = PullRequestRef.format(ref).toLowerCase()
      const series = yield* Effect.acquireRelease(
        registry.withPermit(Effect.gen(function*() {
          let byPullRequest = connections.get(connection)
          if (byPullRequest === undefined) {
            byPullRequest = new Map()
            connections.set(connection, byPullRequest)
          }
          let existing = byPullRequest.get(key)
          if (existing === undefined) {
            existing = {
              scope: yield* Scope.make(),
              wake: yield* Latch.make(),
              initial: yield* Latch.make(),
              pending: new Map(),
              members: 0
            }
            byPullRequest.set(key, existing)
            yield* Effect.forkIn(run(existing, connection, ref), existing.scope, { uninterruptible: false })
          }
          existing.members++
          return existing
        })),
        (series) => registry.withPermit(Effect.gen(function*() {
          series.members--
          if (series.members !== 0) return
          yield* Scope.close(series.scope, Exit.void)
          connections.get(connection)?.delete(key)
        }))
      )

      return Stream.paginate({ memory: Cursor.decode(cursor), initial: true }, ({ initial, memory }) =>
        Effect.gen(function*() {
          const reply = yield* Deferred.make<Sample, PollError>()
          // A watch asks for one snapshot at a time. While it is still consuming a batch it keeps its cursor,
          // and its next request can page back to that cursor without holding up other watches.
          const { now, snapshot } = yield* Effect.acquireUseRelease(
            Effect.sync(() => {
              series.pending.set(reply, { query: queryFor(memory, filters.reviewer), initial })
              series.wake.openUnsafe()
              if (initial) series.initial.openUnsafe()
            }),
            () => Deferred.await(reply),
            () => Effect.sync(() => {
              if (series.pending.delete(reply) && initial &&
                !Array.from(series.pending.values()).some((pull) => pull.initial)) {
                series.initial.closeUnsafe()
              }
            })
          )
          const result = step(memory, snapshot, filters, new Date(now).toISOString())
          const polled: Polled = { events: result.events, cursor: Cursor.encode(result.memory), end: result.end }
          return [[polled], result.end === null ? Option.some({ memory: result.memory, initial: false }) : Option.none()] as const
        }))
    }))

  return { watch }
})
