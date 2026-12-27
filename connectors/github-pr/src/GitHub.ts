import { Clock, Context, Duration, Effect, Layer, Option, Schema } from "effect"
import { HttpClient } from "effect/http"
import * as Logins from "./Login.ts"
import type { PullRequestRef } from "./PullRequestRef.ts"
import * as Query from "./Query.ts"
import type { Check, CheckOutcome, Snapshot } from "./Snapshot.ts"
import * as Transport from "./Transport.ts"
import { type Connection, type GitHubError, NotFound, type Quota } from "./Transport.ts"

export {
  type Connection,
  endpoint,
  type GitHubError,
  NotFound,
  type Quota,
  RateLimited,
  Unauthorized,
  Unavailable
} from "./Transport.ts"

export interface Since {
  readonly reviews: string | null
  readonly comments: string | null
  readonly threads: string | null
  readonly timeline: string | null
}

/**
 * The reviewer of reviewer mode. `findRequest` asks for the timeline to be read back until the request that is
 * outstanding for them, when the connector has not watched for this reviewer before.
 */
export interface ReviewerQuery {
  readonly login: string
  readonly findRequest: boolean
}

export interface PullRequestQuery {
  readonly since: Since | undefined
  readonly reviewer: ReviewerQuery | null
}

const Login = Schema.NullOr(Schema.Struct({ login: Schema.String }))
const Backward = Schema.Struct({ hasPreviousPage: Schema.Boolean, startCursor: Schema.NullOr(Schema.String) })

const ReviewNode = Schema.Struct({
  id: Schema.String,
  state: Schema.String,
  body: Schema.String,
  submittedAt: Schema.NullOr(Schema.String),
  url: Schema.String,
  author: Login,
  commit: Schema.NullOr(Schema.Struct({ oid: Schema.String }))
})
const CommentNode = Schema.Struct({
  id: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  url: Schema.String,
  author: Login
})
const ThreadCommentNode = Schema.Struct({
  id: Schema.String,
  body: Schema.String,
  createdAt: Schema.String,
  publishedAt: Schema.NullOr(Schema.String),
  state: Schema.String,
  url: Schema.String,
  author: Login,
  pullRequestReview: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: Schema.String })))
})
const ThreadNode = Schema.Struct({
  id: Schema.String,
  isResolved: Schema.Boolean,
  path: Schema.String,
  opener: Schema.Struct({ nodes: Schema.Array(ThreadCommentNode) }),
  replies: Schema.Struct({ pageInfo: Backward, nodes: Schema.Array(ThreadCommentNode) })
})
const Reviewer = Schema.NullOr(Schema.Struct({ __typename: Schema.String, login: Schema.optionalKey(Schema.String) }))
const TimelineNode = Schema.Struct({
  __typename: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
  createdAt: Schema.optionalKey(Schema.String),
  requestedReviewer: Schema.optionalKey(Reviewer)
})
const ContextNode = Schema.Union([
  Schema.Struct({
    __typename: Schema.Literal("CheckRun"),
    id: Schema.String,
    name: Schema.String,
    status: Schema.String,
    conclusion: Schema.NullOr(Schema.String),
    completedAt: Schema.NullOr(Schema.String),
    detailsUrl: Schema.NullOr(Schema.String),
    isRequired: Schema.Boolean
  }),
  Schema.Struct({
    __typename: Schema.Literal("StatusContext"),
    id: Schema.String,
    context: Schema.String,
    state: Schema.String,
    createdAt: Schema.String,
    targetUrl: Schema.NullOr(Schema.String),
    isRequired: Schema.Boolean
  })
])

const backward = <S extends Schema.Top>(node: S) => Schema.Struct({ pageInfo: Backward, nodes: Schema.Array(node) })
const Contexts = Schema.Struct({
  pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean, endCursor: Schema.NullOr(Schema.String) }),
  nodes: Schema.Array(ContextNode)
})
const Commits = Schema.Struct({
  nodes: Schema.Array(Schema.Struct({
    commit: Schema.Struct({ statusCheckRollup: Schema.NullOr(Schema.Struct({ contexts: Contexts })) })
  }))
})

const Connections = {
  reviews: Schema.optionalKey(backward(ReviewNode)),
  comments: Schema.optionalKey(backward(CommentNode)),
  reviewThreads: Schema.optionalKey(backward(ThreadNode)),
  timelineItems: Schema.optionalKey(backward(TimelineNode)),
  commits: Schema.optionalKey(Commits)
}

const PullRequestNode = Schema.StructWithRest(Schema.Struct({
  url: Schema.String,
  title: Schema.String,
  state: Schema.Literals(["OPEN", "CLOSED", "MERGED"]),
  isDraft: Schema.Boolean,
  mergedAt: Schema.NullOr(Schema.String),
  closedAt: Schema.NullOr(Schema.String),
  author: Login,
  headRefOid: Schema.String,
  baseRefName: Schema.String,
  baseRefOid: Schema.String,
  mergeable: Schema.Literals(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
  mergeStateStatus: Schema.String,
  reviewDecision: Schema.NullOr(Schema.Literals(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"])),
  baseRef: Schema.NullOr(Schema.Struct({
    refUpdateRule: Schema.NullOr(Schema.Struct({ requiredStatusCheckContexts: Schema.NullOr(Schema.Array(Schema.String)) })),
    branchProtectionRule: Schema.NullOr(
      Schema.Struct({ requiredStatusCheckContexts: Schema.NullOr(Schema.Array(Schema.String)) })
    )
  })),
  reviewRequests: Schema.Struct({ nodes: Schema.Array(Schema.Struct({ requestedReviewer: Reviewer })) }),
  ...Connections
}), [Schema.Record(
  Schema.TemplateLiteral(["reviewerReviews", Schema.String]),
  Schema.Struct({ nodes: Schema.Array(Schema.Struct({ submittedAt: Schema.NullOr(Schema.String) })) })
)])

const PullRequestData = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(PullRequestNode) }))
})
const ConnectionsNode = Schema.Struct(Connections)
const PagesData = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(ConnectionsNode) }))
})
const ThreadRepliesData = Schema.Struct({
  node: Schema.NullOr(Schema.Struct({ comments: Schema.optionalKey(backward(ThreadCommentNode)) }))
})
const Viewer = Schema.Struct({ viewer: Schema.Struct({ login: Schema.String }) })

const outcome = (node: typeof ContextNode.Type): CheckOutcome => {
  if (node.__typename === "CheckRun") {
    if (node.status !== "COMPLETED") return "pending"
    if (node.conclusion === "SUCCESS" || node.conclusion === "NEUTRAL" || node.conclusion === "SKIPPED") return "passed"
    return node.conclusion === "CANCELLED" ? "cancelled" : "failed"
  }
  if (node.state === "SUCCESS") return "passed"
  return node.state === "FAILURE" || node.state === "ERROR" ? "failed" : "pending"
}

const toCheck = (node: typeof ContextNode.Type): Check =>
  node.__typename === "CheckRun"
    ? {
      id: node.id,
      kind: "run",
      name: node.name,
      outcome: outcome(node),
      succeeded: node.conclusion === "SUCCESS",
      required: node.isRequired,
      url: node.detailsUrl,
      completedAt: node.completedAt
    }
    : {
      id: node.id,
      kind: "status",
      name: node.context,
      outcome: outcome(node),
      succeeded: node.state === "SUCCESS",
      required: node.isRequired,
      url: node.targetUrl,
      completedAt: outcome(node) === "pending" ? null : node.createdAt
    }

const author = (login: typeof Login.Type) => login?.login ?? "ghost"

type ThreadComment = typeof ThreadCommentNode.Type

/** When a review comment became visible: a comment written in a pending review shows when the review is submitted. */
const shownAt = (c: ThreadComment) => c.publishedAt ?? c.createdAt

type Nodes = {
  reviews: Array<typeof ReviewNode.Type>
  comments: Array<typeof CommentNode.Type>
  threads: Array<typeof ThreadNode.Type>
  timeline: Array<typeof TimelineNode.Type>
  checks: Array<typeof ContextNode.Type>
}

export interface Fetched {
  readonly snapshots: ReadonlyMap<PullRequestQuery, Snapshot>
  readonly quota: Option.Option<Quota>
}

export class GitHub extends Context.Service<GitHub, {
  /** Checks the token by asking who it belongs to. */
  readonly viewer: (connection: Connection) => Effect.Effect<string, GitHubError>
  readonly pullRequest: (
    connection: Connection,
    ref: PullRequestRef,
    queries: ReadonlyArray<PullRequestQuery>
  ) => Effect.Effect<Fetched, GitHubError>
}>()("@exangelos/connector-github-pr/GitHub") {}

export const layer = Layer.effect(
  GitHub,
  Effect.gen(function*() {
    const client = yield* HttpClient.HttpClient

    const post = Transport.make(client, "exangelos-github-pr").graphql

    const viewer = (connection: Connection) =>
      post(connection, Viewer, Query.viewer, {}).pipe(Effect.map(({ data }) => data.viewer.login))

    const retrying = <A>(request: Effect.Effect<A, GitHubError>) =>
      request.pipe(
        Effect.catchTag("RateLimited", ({ retryAfter }) => Effect.sleep(retryAfter).pipe(Effect.andThen(request))),
        Effect.catchTag("RateLimited", ({ retryAfter }) => Effect.sleep(retryAfter).pipe(Effect.andThen(request)))
      )

    const pullRequest = (
      connection: Connection,
      ref: PullRequestRef,
      queries: ReadonlyArray<PullRequestQuery>
    ) =>
      Effect.gen(function*() {
        const variables = { owner: ref.owner, repo: ref.repo, number: ref.number }
        const notFound = new NotFound({ reason: `No pull request ${ref.owner}/${ref.repo}#${ref.number}` })
        const aliases = new Map<string, ReturnType<typeof Query.reviewerAlias>>()
        const reviewerVariables: Record<string, string> = {}
        for (const { reviewer } of queries) {
          if (reviewer === null || aliases.has(reviewer.login.toLowerCase())) continue
          const alias = Query.reviewerAlias(aliases.size)
          aliases.set(reviewer.login.toLowerCase(), alias)
          reviewerVariables[alias] = reviewer.login
        }
        const first = yield* post(connection, PullRequestData, Query.pullRequest([...aliases.values()]), {
          ...variables,
          ...reviewerVariables
        })
        const pr = first.data.repository?.pullRequest
        if (pr == null) return yield* notFound
        for (const alias of aliases.values()) {
          if (pr[alias] === undefined) {
            return yield* new Transport.Unavailable({ reason: "GitHub sent no review history for a requested reviewer" })
          }
        }

        const requestedReviewers = pr.reviewRequests.nodes.flatMap((n) =>
          n.requestedReviewer?.login === undefined ? [] : [n.requestedReviewer.login]
        )
        type History = "reviews" | "comments" | "timeline"
        const views = queries.map((query) => {
          const reviewer = query.reviewer
          return {
            query,
            lengths: { reviews: 0, comments: 0, timeline: 0 },
            outstanding: reviewer?.findRequest === true && requestedReviewers.some((login) => Logins.same(login, reviewer.login))
              ? reviewer.login
              : null
          }
        })
        // Fetch each page once. Keep the boundaries each watch would have reached on its own.
        const moreFor = {
          reviews: new Set(views),
          comments: new Set(views),
          timeline: new Set(views)
        }

        const nodes: Nodes = { reviews: [], comments: [], threads: [], timeline: [], checks: [] }
        let quota = first.quota
        const waitForQuota = Effect.gen(function*() {
          if (Option.isSome(quota) && quota.value.remaining === 0) {
            const now = yield* Clock.currentTimeMillis
            yield* Effect.sleep(Duration.millis(Math.max(quota.value.resetAt - now, 0)))
          }
        })
        // Older pages hold only items created before this page's, so ones at the mark's instant were seen already.
        const reached = (mark: string | null, oldest: string | null) => mark !== null && oldest !== null && oldest <= mark
        const older = <K extends History>(
          key: K,
          page: { readonly pageInfo: typeof Backward.Type; readonly nodes: Readonly<Nodes[K]> } | undefined,
          at: (node: Nodes[K][number]) => string | null,
          pending: Partial<Record<Query.Connection, string>>,
          requestFound?: (login: string) => boolean
        ) => {
          if (page === undefined) return
          const into: Array<Nodes[K][number]> = nodes[key]
          into.unshift(...page.nodes)
          const oldest = page.nodes[0] === undefined ? null : at(page.nodes[0])
          for (const view of moreFor[key]) {
            view.lengths[key] = into.length
            if (requestFound !== undefined && view.outstanding !== null && requestFound(view.outstanding)) {
              view.outstanding = null
            }
            const mark = view.query.since
            const wanted = (mark !== undefined && !reached(mark[key], oldest)) ||
              (key === "timeline" && view.outstanding !== null)
            if (!wanted) moreFor[key].delete(view)
          }
          if (page.pageInfo.hasPreviousPage && page.pageInfo.startCursor && moreFor[key].size > 0) {
            pending[key] = page.pageInfo.startCursor
          }
        }

        const collect = (connections: typeof ConnectionsNode.Type) => {
          const pending: Partial<Record<Query.Connection, string>> = {}
          older("reviews", connections.reviews, (n) => n.submittedAt, pending)
          older("comments", connections.comments, (n) => n.createdAt, pending)
          older("timeline", connections.timelineItems, (n) => n.createdAt ?? null, pending, (login) =>
            connections.timelineItems?.nodes.some((n) =>
              n.__typename === "ReviewRequestedEvent" && Logins.same(n.requestedReviewer?.login ?? null, login)
            ) ?? false)
          // A reply can arrive on any thread, however old, so every page of threads is read.
          const threads = connections.reviewThreads
          if (threads !== undefined) {
            nodes.threads.unshift(...threads.nodes)
            if (threads.pageInfo.hasPreviousPage && threads.pageInfo.startCursor) pending.threads = threads.pageInfo.startCursor
          }
          const contexts = connections.commits?.nodes[0]?.commit.statusCheckRollup?.contexts
          if (contexts !== undefined) {
            nodes.checks.push(...contexts.nodes)
            if (contexts.pageInfo.hasNextPage && contexts.pageInfo.endCursor) pending.checks = contexts.pageInfo.endCursor
          }
          return pending
        }

        let next = collect(pr)
        while (Object.keys(next).length > 0) {
          yield* waitForQuota
          const connections = Object.keys(next) as Array<Query.Connection>
          const more = yield* retrying(
            post(connection, PagesData, Query.morePages(connections), { ...variables, ...next })
          )
          quota = Option.orElse(more.quota, () => quota)
          const again = more.data.repository?.pullRequest
          if (again == null) return yield* notFound
          next = collect(again)
        }

        // Every reply of every thread is read: a comment written in a pending review is listed in the order it was
        // written but shows only when the review is submitted, so no page can be skipped as already seen.
        const replies = new Map<string, Array<ThreadComment>>()
        for (const thread of nodes.threads) {
          const into = [...thread.replies.nodes]
          let page = thread.replies.pageInfo
          while (page.hasPreviousPage && page.startCursor) {
            yield* waitForQuota
            const more = yield* retrying(
              post(connection, ThreadRepliesData, Query.threadReplies, { id: thread.id, before: page.startCursor })
            )
            quota = Option.orElse(more.quota, () => quota)
            const comments = more.data.node?.comments
            if (comments === undefined) break
            into.unshift(...comments.nodes)
            page = comments.pageInfo
          }
          replies.set(thread.id, into)
        }

        const rules = [
          ...(pr.baseRef?.refUpdateRule?.requiredStatusCheckContexts ?? []),
          ...(pr.baseRef?.branchProtectionRule?.requiredStatusCheckContexts ?? [])
        ]
        const toComment = (n: ThreadComment) => ({
          id: n.id,
          author: author(n.author),
          body: n.body,
          createdAt: shownAt(n),
          url: n.url,
          review: n.pullRequestReview?.id ?? null
        })
        const common = {
          url: pr.url,
          title: pr.title,
          state: pr.state,
          isDraft: pr.isDraft,
          mergedAt: pr.mergedAt,
          closedAt: pr.closedAt,
          author: author(pr.author),
          head: pr.headRefOid,
          base: { name: pr.baseRefName, oid: pr.baseRefOid },
          mergeable: pr.mergeable,
          mergeStateStatus: pr.mergeStateStatus,
          reviewDecision: pr.reviewDecision,
          checks: nodes.checks.map(toCheck),
          requiredChecks: [...new Set(rules)],
          requestedReviewers,
          threads: nodes.threads.flatMap((n) => {
            const opening = n.opener.nodes[0]
            if (opening === undefined || opening.state === "PENDING") return []
            const seen = new Set<string>([opening.id])
            const later = (replies.get(n.id) ?? []).filter((c) => {
              if (seen.has(c.id) || c.state === "PENDING") return false
              seen.add(c.id)
              return true
            })
            return [{
              id: n.id,
              isResolved: n.isResolved,
              path: n.path,
              openerId: opening.id,
              openerReview: opening.pullRequestReview?.id ?? null,
              author: author(opening.author),
              body: opening.body,
              createdAt: shownAt(opening),
              url: opening.url,
              replies: later.map(toComment)
            }]
          })
        }
        const snapshotFor = ({ query, lengths }: typeof views[number]): Snapshot => {
          const alias = query.reviewer === null ? undefined : aliases.get(query.reviewer.login.toLowerCase())
          const timeline = nodes.timeline.slice(nodes.timeline.length - lengths.timeline)
          return {
            ...common,
            reviews: nodes.reviews.slice(nodes.reviews.length - lengths.reviews).flatMap((n) =>
              n.submittedAt === null || n.state === "PENDING" ? [] : [{
                id: n.id,
                author: author(n.author),
                state: n.state,
                body: n.body,
                submittedAt: n.submittedAt,
                url: n.url,
                commit: n.commit?.oid ?? null
              }]
            ),
            comments: nodes.comments.slice(nodes.comments.length - lengths.comments).map((n) => ({
              id: n.id,
              author: author(n.author),
              body: n.body,
              createdAt: n.createdAt,
              url: n.url
            })),
            reviewRequests: timeline.flatMap((n) =>
              n.__typename !== "ReviewRequestedEvent" || n.id === undefined || n.createdAt === undefined ? [] : [{
                id: n.id,
                reviewer: n.requestedReviewer?.login ?? null,
                createdAt: n.createdAt
              }]
            ),
            draftEvents: timeline.flatMap((n) =>
              (n.__typename !== "ConvertToDraftEvent" && n.__typename !== "ReadyForReviewEvent") || n.id === undefined ||
                n.createdAt === undefined
                ? []
                : [{ id: n.id, toDraft: n.__typename === "ConvertToDraftEvent", createdAt: n.createdAt }]
            ),
            reviewerFirstReviewAt: alias === undefined ? null : pr[alias]?.nodes[0]?.submittedAt ?? null
          }
        }
        return { snapshots: new Map(views.map((view) => [view.query, snapshotFor(view)])), quota }
      })

    return GitHub.of({ viewer, pullRequest })
  })
)
