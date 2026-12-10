---
name: exangelos
description: Watch a GitHub pull request, a stack layer, a PR you review, a repository's release tags, branches or workflow runs, a Jira issue or a Slack or Teams conversation with an Exangelos subscription that wakes this agent session on each event. Use whenever work waits on someone else's change, on CI, or on a reply, and when an Exangelos wake arrives.
---

# Exangelos watches

The `exangelos` daemon keeps one subscription per watched subject, polls it, stores numbered events and wakes the target session with a message. A subscription keeps watching after each event: acknowledge what you handled instead of subscribing again. `exangelos <command> --help` and `exangelos connectors <name>` (parameters and event types) are the reference.

## Subscribe

Always pass `--intent`: one line, for the human, on why the watch exists. `--target <harness>:<session id>` (`t3`, `claude-code`, `codex`) picks the session to wake, and `t3-workflow:<run>/<workflow>/<channel>` a workflow run (below); it defaults to the calling session. Quote subjects and values that contain `#`, `[` or spaces. List parameters take a JSON array.

```bash
# A PR you own, driven to merge
exangelos subscribe github-pr 'owner/repo#N' \
  reviewStates='["APPROVED","CHANGES_REQUESTED"]' readyWait='["[Rr]eview"]' reportExistingThreads=true \
  --types head.changed,draft.changed,conflict.detected,checks.failed,review.thread,review.reply,review.submitted,comment.added,merge.ready \
  --intent "Drive owner/repo#N to merge"

# A stack layer: also wake when the layer below moves
exangelos subscribe github-pr 'owner/repo#N' baseHead=current \
  reviewStates='["APPROVED","CHANGES_REQUESTED"]' readyWait='["[Rr]eview"]' reportExistingThreads=true \
  --types head.changed,base.changed,draft.changed,conflict.detected,checks.failed,review.thread,review.reply,review.submitted,comment.added,merge.ready \
  --intent "Restack owner/repo#N when the layer below moves"

# Only updates, while a known blocker remains
exangelos subscribe github-pr 'owner/repo#N' \
  --types head.changed,draft.changed,review.submitted,review.reply,comment.added \
  --intent "Wait for an update on owner/repo#N"

# A PR you review
exangelos subscribe github-pr 'owner/repo#N' reviewer=LOGIN \
  --types head.changed,reviewer.submitted,review.rerequested,author.activity \
  --intent "Review owner/repo#N when its author asks"

# A release: a tag or branch appears or moves, or the publish workflow finishes
exangelos subscribe github-repo owner/repo tags='v4.45*' branches='release/4.45' workflows=release.yaml \
  --types workflow.started,tag.created,tag.moved,branch.created,branch.moved,branch.deleted,workflow.completed \
  --intent "Act on the 4.45 release before it publishes"

# A Jira issue
exangelos subscribe jira KEY fields='["resolution","fixVersions"]' \
  --types status.changed,assignee.changed,comment.added,comment.deleted,field.changed,jira.unavailable \
  --intent "Follow KEY until it is done"

# A Jira issue with GitHub signals: commits to paths, or a release containing a fix
exangelos subscribe jira KEY githubRepo=owner/repo githubPaths='["src/billing"]' since=2026-11-01T00:00:00Z \
  --types status.changed,comment.added,commit.added,pull_request.found,pull_request.state_changed,github.unavailable \
  --intent "Follow KEY and the commits that fix it"
exangelos subscribe jira KEY githubRepo=owner/repo sha=SHA \
  --types status.changed,release.found,github.unavailable \
  --intent "Tell me when the fix for KEY ships"
```

- Slack and Teams: `exangelos connectors slack` and `exangelos connectors teams` list their subjects and parameters.
- Slack thread watches use the local desktop snapshot. With `scope=replies`, `thread.reply` covers new replies and `message.edited` covers observed edits to replies. A public channel can stay quiet here even when someone has replied in Slack. If a decision depends on whether the thread was answered, verify it with an authorized direct thread read before closing the watch or reporting silence.
- github-repo patterns are globs: `*` matches any run of characters, `/` included. Its first poll is a silent baseline, so tags and branches that already exist do not wake you. `releases='*'` reports every published release. A workflow that pushes its tag and publishes right after leaves no time to act on `tag.created`; `workflow.started` on that workflow is the early signal. It shares the github-pr token setup: configure `github-repo` the same way.
- On a PR into a busy trunk, leave `base.changed` out, or every push to the trunk wakes you.
- `wakeOnCheckPass='["RE"]'` with `check.passed` wakes when a matching check succeeds. `ignoreChecks`, `ignoreAuthors`, `ignoreComments` (regexes) and `ignoreIds` (thread, comment or review URLs) quiet notifications.
- A connector that is unavailable, fails to read the subject or recovers wakes nobody by default; only selected events such as `jira.unavailable` still wake. Add `--outage-wakes` to also be woken when the connector is unavailable, the subject cannot be read, or reading recovers; `exangelos update <sub> --outage-wakes on|off` switches it later.
- `--once` or `--max-events N` ends the subscription after that many events. `--until <ISO time>` ends it earlier than the default expiry.
- `subscribe` refuses a near-duplicate of an open subscription and names it. Reuse that one, or pass `--similar-ok <ids>` when a second one is intended.
- Configure a connector once, before its first subscription, for example:
  ```bash
  exangelos connector configure github-pr --secret-command 'token=gh auth token --hostname github.com'
  exangelos connector configure jira site=https://acme.atlassian.net email=you@example.com --secret-command 'token=<command printing the API token>'
  ```
  The Jira recipes with `githubRepo` also need `--secret-command 'githubToken=gh auth token --hostname github.com'` in that configure.

## Wake

A wake lists the new events with their numbers and ends with the commands to read and acknowledge them. To block on one subscription instead of waiting for the message, run `exangelos wait <sub>`; it prints the wake text, and with `--outage-wakes` also when the watch starts failing and when it recovers. It keeps waiting across a daemon restart or upgrade (upgrade both packages with `brew upgrade exangelos exangelos-app`, or `brew upgrade exangelos` without the tray app; it leaves the old daemon running, so follow it with `brew services restart exangelos`), and past 5 minutes while a daemon process is alive but not answering. Exit codes: 0 printed a wake; 3 the subscription is gone; 4 no daemon answered for 5 minutes and no daemon process is alive; 130 something stopped it with SIGINT or SIGTERM; 1 any other failure. Codes other than 0 and 130 come with one line on stderr.

1. `exangelos events <sub>` prints payloads and links. Quote head, base and event time with every claim.
2. Handle the events.
3. `exangelos ack <sub> --through N`. Acknowledge the `head.changed` from your own pushes too.
4. To accept a trigger as it is, mute it: `exangelos update <sub> key=value …` with `ignoreIds` or `ignoreChecks`. Parameters given to `update` replace the whole parameter set, so repeat every parameter you keep.
5. `merge.ready` fires once per head. Report it and keep the subscription.

A push needs no new subscription: the subscription follows the new head.

## End, pause and renew

- Merged or closed PR, or a Jira issue that is gone: the connector ends the subscription and the wake gives the reason.
- Work done, or the human says stop: `exangelos cancel <sub>`.
- Backlog: at 20 unacknowledged events, or the oldest 24 hours old, the subscription pauses. Ack, then `exangelos resume <sub>`.
- Before expiry, run `exangelos renew <sub>` if the watch is still needed. This sets its expiry to one configured lifetime from now (7 days by default) and keeps the same watch, events and acknowledgements. Renewal requires the new expiry to be later than the current one.
- At expiry, the wake ends with `exangelos resume <sub>`: ack the backlog, then resume if the watch is still needed, or subscribe again with current parameters.
- A refused credential suspends the subscription and, with `--outage-wakes`, wakes you. Tell the human; reconfiguring the connector is their step.

## Wake a T3 Code workflow run

`--target t3-workflow:<run id>/<workflow>/<channel>` signals a durable T3 Code workflow run instead of waking a session. On each wake the daemon runs `t3 workflow show <run>`, then `t3 workflow signal --workflow <workflow> --channel <channel> --id <id> <json>`. T3 buffers the signal until a `wait` on that channel opens, so each wake reaches exactly one wait, and a retry reuses the id so T3 keeps one copy. The value is `{ source, subscription, connector, subject, reason, why, events: [{ number, type, occurredAt, summary, payload, link }], through, ack }`; `reason` is `Events`, `Paused`, `Expired`, `Ended`, `Cancelled`, `Suspended`, `Failing` or `Recovered`.

Delivery does not acknowledge. Ack in a step once the events are handled; until then, every later signal carries them again, so skip numbers at or below the last one handled. When the run has ended or is gone, the daemon ends the subscription (`ended: workflow run … is cancelled`) and keeps its events. Cancel it in `onEnd` anyway, so it stops at once.

```ts
import { execFileSync } from "node:child_process";
const { workflow, step, wait } = T3;
const exangelos = (...args: string[]) => Effect.sync(() => execFileSync("exangelos", args, { encoding: "utf8" }));
const Wake = Schema.Struct({ reason: Schema.String, through: Schema.optional(Schema.Number), events: Schema.Array(Schema.Unknown) });

workflow("pr-drive", {
  input: Schema.Struct({ pr: Schema.String }),
  onEnd: (_input, end) => exangelos("list", "--all", "--json").pipe(Effect.flatMap((out) => {
    const open = JSON.parse(out).filter((s: any) => s.wakeTarget?.sessionId?.startsWith(`${end.id}/`) && !["Ended", "Cancelled"].includes(s.state._tag));
    return Effect.forEach(open, (s: any) => exangelos("cancel", s.id), { discard: true });
  }))
}, Effect.fn(function* ({ pr }, run) {
  const channel = `exangelos-${run.id}`;
  const sub = yield* step("subscribe", { returns: Schema.String },
    exangelos("subscribe", "github-pr", pr, "--types", "checks.failed,merge.ready",
      "--intent", `pr-drive run ${run.id}`, "--target", `t3-workflow:${run.id}/pr-drive/${channel}`, "--json")
      .pipe(Effect.map((out) => JSON.parse(out).id)));
  for (let i = 1; ; i++) {
    const got = yield* wait(`wake-${i}`, { channel, returns: Wake, timeout: "7 days" });
    if (Option.isNone(got) || got.value.reason === "Ended" || got.value.reason === "Cancelled") return;
    // handle got.value.events
    const through = got.value.through;
    if (through !== undefined) yield* step(`ack-${i}`, { returns: Schema.Void }, Effect.asVoid(exangelos("ack", sub, "--through", String(through))));
  }
}));
```

## Inspect

`exangelos list` (this session's subscriptions; `--all` for every one), `exangelos show <sub>` (intent, events, wakes, changes), `exangelos logs`, `exangelos connectors`. Add `--json` for machine output. A periodic check runs `exangelos list --json` and acts only on paused, suspended or expired subscriptions.

## Moving from watch-pr.sh and watch-jira.sh

Each connector README maps every old option to its replacement: [github-pr](https://github.com/filip-gooddata/exangelos/blob/main/connectors/github-pr/README.md#moving-from-pr-watch) and [jira](https://github.com/filip-gooddata/exangelos/blob/main/connectors/jira/README.md#moving-from-watch-jirash). A legacy watch keeps running until it fires; then replace it with a subscription instead of relaunching it.
