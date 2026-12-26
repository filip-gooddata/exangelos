# github-pr

Watches one GitHub pull request and reports what changes on it. The main parameter is `owner/repo#number`; a pull request link works too.

## Configuration

- `token`: a GitHub token that can read the repository. It is a secret.
- `host`: a GitHub Enterprise Server host name. Leave it empty for github.com.

To take the token from a GitHub CLI login, let the CLI run `gh` and store its answer in the keychain:

```sh
exangelos connector configure github-pr \
  host=github.com \
  --secret-command 'token=gh auth token --hostname github.com'
```

`gh`'s token carries every scope `gh` was granted, which is more than this connector needs; a fine-grained token that can read the repository is narrower. The stored copy does not follow later `gh` logins: configure again after GitHub refuses it.

## Parameters

- `pullRequest`: `owner/repo#number`.
- `ignoreChecks`, `ignoreAuthors`, `ignoreComments`: regular expressions. A match quiets the notification only. `merge.ready` still waits for an ignored required check, because GitHub does.
- `ignoreIds`: node ids, URLs or URL fragments (`discussion_r123`, `issuecomment-456`) of threads, comments or reviews that never notify. Muting a thread also mutes its replies.
- `wakeOnCheckPass`: regular expressions for checks that report `check.passed`.
- `readyWait`: regular expressions for checks that `merge.ready` also waits for. A matching check must be complete; its outcome does not matter. Default: none.
- `reviewStates`: the review states `review.submitted` reports, from `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED` and `DISMISSED`. Default: all.
- `reviewer`: a login. It turns on reviewer mode (below).
- `baseHead`: a base commit SHA (7 to 40 hex digits), or `current` for the base the first poll sees.
- `reportExistingThreads`: `true` reports the threads that are unresolved at the first poll. Default: `false`.

List parameters take a JSON array. On the command line, where every value is a string, give one value as it is (`readyWait='[Rr]eview'`) or several as a JSON array in quotes (`ignoreIds='["IC_1","IC_2"]'`). A string that is a JSON array of strings is read as a list; any other string is one value. `reportExistingThreads` takes `true` or `false`.

None of these parameters change the subject, so `exangelos update` can change them on a running subscription. `update` replaces the whole parameter set, so give every parameter you want to keep:

```sh
exangelos update SUBSCRIPTION pullRequest=owner/repo#7 reviewStates='["APPROVED","CHANGES_REQUESTED"]' \
  ignoreIds='["https://github.com/owner/repo/pull/7#discussion_r123"]'
```

## Events

| Event | Dedupe key |
| --- | --- |
| `head.changed` | `head.changed/<head>` |
| `draft.changed` | `draft.changed/<head>/<from>-<to>/<time of the change>/<timeline event id>` |
| `base.changed` | `base.changed/<branch>/<base oid>` |
| `conflict.detected` | `conflict.detected/<head>/<base oid>` |
| `checks.failed` | `checks.failed/<head>/<check id>` |
| `checks.passed` | `checks.passed/<head>` |
| `check.passed` | `check.passed/<head>/<check name>` |
| `review.submitted` | `review.submitted/<review id>` |
| `review.thread` | `review.thread/<thread id>` |
| `review.reply` | `review.reply/<comment id>` |
| `comment.added` | `comment.added/<comment id>` |
| `merge.ready` | `merge.ready/<head>` |
| `reviewer.submitted` | `reviewer.submitted/<review id>` |
| `review.rerequested` | `review.rerequested/<request event id>` |
| `author.activity` | `author.activity/<comment id>` |

GitHub files a thread reply posted on its own under a `COMMENTED` review with no body. `review.submitted` does not fire for such a review; the reply is `review.reply`. A `COMMENTED` review with a body, or one that opens a thread, still reports. `reviewer.submitted` does fire for it: reviewer mode has no reply event, so that review is the only sign the reviewer answered in a thread.

The watch ends when the pull request is merged or closed, and gives that as the reason.

The first poll reports the current state: a conflict, failed checks, passed checks and readiness. It reports none of the history before it: no earlier reviews, comments, threads, replies or draft changes.

- `draft.changed` reports every change after the first poll, ready to draft included, with `from` and `to` set to `draft` or `ready`. It reads the changes from the pull request's timeline, so a change and its reversal between two polls are both reported, and so is a change seen on the poll that finds the pull request merged or closed. When the timeline lists no change but the state differs, it reports the state, keyed by the poll's time and `state`.
- `base.changed` without `baseHead` reports every move of the base branch. For a pull request into a busy trunk that is noise: leave `base.changed` out of `--types`. With `baseHead`, it reports a base that differs from the pinned one, once per base commit, and on the first poll too. With `current`, the pin is the base the first poll saw, kept in the cursor. Changing `baseHead` through `update` pins again.
- `conflict.detected` fires when `mergeable` is `CONFLICTING` or `mergeStateStatus` is `DIRTY`.
- `check.passed` fires once per matching check per head when it concludes `SUCCESS`, on the first poll too. A neutral or skipped check does not fire it, though `checks.passed` counts it as passed. Ignored checks never fire it.
- `review.reply` fires for each new comment after the first in any thread, resolved or not. Review comments count from when their review was submitted.

### Reviewer mode

`reviewer=LOGIN` turns on three events that need to know who the reviewer is:

- `reviewer.submitted`: LOGIN submitted a review in any state, `COMMENTED` included. The payload has `state`, `reviewId`, `submittedAt` and `commit`.
- `review.rerequested`: LOGIN was asked to review again after a review of theirs. It reads review-request events from the timeline, so a request made and answered between two polls is still reported. On the first poll it fires when LOGIN is a requested reviewer and has reviewed before; the first review is looked up by author, however many reviews came after it, and the timeline is read back to the outstanding request. A bot reviewer matches with or without `[bot]` after its login. GitHub times events to the second, so a review and a request in the same second count as review first: such a request is reported, even in the rare case where it came first.
- `author.activity`: the pull request's author commented, opened a review thread or replied in one, resolved threads included.

Without `reviewer` these events never fire. The parameter only adds them; it does not mute anything. Choose what reviewer mode hears with `--types`, usually `head.changed,reviewer.submitted,review.rerequested,author.activity`. The merged or closed end applies in every mode.

## Polling

The connector polls once a minute. Active subscriptions to the same pull request share its polling series when they use the same connector configuration. Each subscription keeps its own cursor, filters and reviewer settings. A subscription joining the series prompts a shared poll as soon as the quota allows. A fresh subscription takes its baseline from that poll. When a subscription takes longer to consume a batch, other subscriptions keep polling. The slower subscription resumes reading from its own cursor.

A poll starts with one GraphQL query to `https://api.github.com/graphql`, or `https://HOST/api/graphql` on Enterprise. A typical poll costs about 3 points of the 5,000 a token gets per hour. Fifty different watched pull requests use about 9,000 points an hour, which is more than one token's budget. Watch fewer, or give the connector its own token.

The GraphQL endpoint sends no ETag, so it has no conditional requests.

A reply can arrive on any thread, so every poll reads every page of review threads, 40 threads a page, and every comment of each thread: the first query returns the last 50, and a longer thread costs one more query per 100 comments. A comment written in a pending review is listed where it was written but shows only when the review is submitted, so no page of a thread can be skipped. When a review, comment or timeline list has more than one page of new activity, the connector asks for older pages as far back as the oldest cursor in the poll or an outstanding reviewer request requires. Before each page it reads the quota headers. When `x-ratelimit-remaining` is 0, it waits until `x-ratelimit-reset`. On a secondary limit (HTTP 429, or 403 naming a rate limit) it waits as long as `retry-after` asks, then asks for the same page again. When a whole poll is refused, it waits at least as long as GitHub asks, backing off from one minute and doubling up to 15 minutes.

## Cursor

The cursor is JSON with `v: 2`. It holds the head, the base branch and oid, which failures, passes, passed checks, conflict and readiness were already reported for that head, the draft state and how often it changed, the pinned base, the reviewer's latest review time, for reviews, comments, threads and timeline events (review requests and draft changes) the newest time seen plus the ids seen at that instant, and per thread the ids of the replies seen. Replies are told apart by id, not time, because a reply drafted in a pending review can show up behind newer ones. The ids make the cursor grow with the conversation, by roughly 30 bytes per reply.

A `v: 1` cursor carries over. Replies and timeline events start from the newest review, comment or thread it recorded, so replies made since its last poll are reported. The draft state, pinned base and reviewer start from the next poll, which reports no change. A cursor of an unknown version starts a new baseline. A cursor from 0.2.3 can resume in 0.2.4, and a cursor from 0.2.4 can resume in 0.2.3.

## Long-lived watches

A subscription expires after the daemon's lifetime, 7 days by default, and keeps a backlog of at most 20 events. A pull request can stay open longer. When it expires, the wake says so and ends with a ready-made command:

```text
Resume  exangelos resume SUBSCRIPTION
```

`exangelos resume` restarts the watch with a fresh expiry from the stored cursor, so nothing GitHub still lists is lost. It is refused while the backlog is over its limit, so acknowledge events first with the `Ack` command the wake also prints.

## Moving from pr-watch

| pr-watch | Exangelos |
| --- | --- |
| `MERGED`, `CLOSED` | The subscription ends with that reason |
| `HEAD_CHANGED` | `head.changed` |
| `BASE_CHANGED` | `base.changed` with `baseHead` |
| `DRAFT_CHANGED` | `draft.changed` |
| `CONFLICTING` | `conflict.detected` |
| `FAILING_CHECKS` | `checks.failed` |
| `THREADS` | `review.thread`, with `reportExistingThreads=true` for threads open at launch; `review.reply` for replies |
| `REVIEW` | `review.submitted`; `reviewStates` for pr-watch's default of approvals and change requests only |
| `COMMENT` | `comment.added` |
| `CHECK_PASSED` | `check.passed` with `wakeOnCheckPass` |
| `READY` | `merge.ready`, with `readyWait` |
| `REVIEW_SUBMITTED` | `reviewer.submitted` |
| `REREQUESTED` | `review.rerequested` |
| `AUTHOR_ACTIVITY` | `author.activity` |
| `GHFAIL` | No wake for a failed poll: the daemon logs it and retries with backoff. A refused token makes the connector unavailable, which suspends the subscription and wakes |
| `QUIET` | Nothing is sent |
| `--base-head SHA` or `current` | `baseHead=SHA` or `baseHead=current`, with `base.changed` in `--types` |
| `--updates-only` | `--types head.changed,draft.changed,review.submitted,review.reply,comment.added` |
| `--reviewer LOGIN` | `reviewer=LOGIN` and reviewer-mode `--types` |
| `--reviewer none` | `exangelos update` without `reviewer`, and owner-mode `--types` |
| `--ignore URL`, `ignore add` | `ignoreIds`, changed with `exangelos update` |
| `--ignore-check`, `--ignore-author`, `--ignore-comment` | `ignoreChecks`, `ignoreAuthors`, `ignoreComments` |
| `--ready-wait RE` (default `review`) | `readyWait` (default none, case-sensitive: write `[Rr]eview`) |
| `--wake-on-check-pass RE` | `wakeOnCheckPass` and `check.passed` in `--types` |
| `--bot RE` | No equivalent. The author is in every payload; `ignoreAuthors` mutes |
| `--head SHA` | No equivalent. The head at the first poll is the baseline, and `head.changed` reports each move after it |
| `--cutoff ISO` | No equivalent. The cursor keeps what was seen across restarts; nothing before the first poll is reported |
| `--repo-dir DIR` | Not needed. The connector reads the GitHub API with its configured token and `host` |
| `--no-notify` | No equivalent. The daemon shows its own desktop alerts; a subscription has no switch for them |
| `--wake-thread ID` | `--target HARNESS:SESSION` |
| `--wake-cmd` | No equivalent |
| `--interval`, `--max-fail` | No equivalent. Polls run once a minute |
| `stop` | `exangelos cancel SUBSCRIPTION` |
| `status` | `exangelos list` |

pr-watch exits on its first trigger and needs a relaunch. A subscription keeps watching after each event and dedupes by the keys above.

Equivalent subscriptions:

```sh
# launch owner/repo N
exangelos subscribe github-pr owner/repo#N \
  reviewStates='["APPROVED","CHANGES_REQUESTED"]' readyWait='[Rr]eview' reportExistingThreads=true \
  --types head.changed,draft.changed,conflict.detected,checks.failed,review.thread,review.reply,review.submitted,comment.added,merge.ready \
  --intent "Drive owner/repo#N to merge"

# launch owner/repo N --base-head current (a stack layer)
exangelos subscribe github-pr owner/repo#N baseHead=current \
  reviewStates='["APPROVED","CHANGES_REQUESTED"]' readyWait='[Rr]eview' reportExistingThreads=true \
  --types head.changed,base.changed,draft.changed,conflict.detected,checks.failed,review.thread,review.reply,review.submitted,comment.added,merge.ready \
  --intent "Restack owner/repo#N when the layer below moves"

# launch owner/repo N --updates-only
exangelos subscribe github-pr owner/repo#N \
  --types head.changed,draft.changed,review.submitted,review.reply,comment.added \
  --intent "Wait for an update on owner/repo#N"

# launch owner/repo N --reviewer LOGIN
exangelos subscribe github-pr owner/repo#N reviewer=LOGIN \
  --types head.changed,reviewer.submitted,review.rerequested,author.activity \
  --intent "Review owner/repo#N when its author asks"
```

## Logo

`icon.svg` is an original mark drawn for Exangelos (MIT). It is not GitHub's logo.
