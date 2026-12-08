import { DateTime, Duration, Option, Schema } from "effect"
import { Wake } from "@exangelos/domain"
import type { Event, Session } from "@exangelos/domain"
import type { Invocation, Outcome, Verdict } from "./Attempt.ts"
import { delivered, exitReason, failed, timedOutReason } from "./Attempt.ts"

/** How long one `t3 workflow` command may run. It talks to the local server, like `t3 thread send`. */
export const limit = Duration.minutes(2)

/** `t3 workflow show --json -- <run>`: the run's state, read before every signal. */
export const showInvocation = (run: string): Invocation => ({
  program: "t3",
  args: ["--log-level", "fatal", "workflow", "show", "--json", "--", run]
})

/**
 * `t3 workflow signal --workflow <name> --channel <channel> --id <id> -- <json>`. A channel lets the run
 * open a new wait for each wake under its own name. T3 buffers a signal until a wait on the channel
 * opens, and a signal sent again under the same id is the same signal (t3 0.1.15 `signal --help`).
 */
export const signalInvocation = (address: Session.WorkflowAddress, id: string, value: string): Invocation => ({
  program: "t3",
  args: [
    "--log-level",
    "fatal",
    "workflow",
    "signal",
    "--workflow",
    address.workflow,
    "--channel",
    address.channel,
    "--id",
    id,
    "--",
    value
  ]
})

const ended = new Set(["completed", "stopped", "skipped", "cancelled"])

const parsed = (text: string): Option.Option<unknown> => {
  try {
    return Option.some(JSON.parse(text))
  } catch {
    return Option.none()
  }
}

const document = (stdout: string): Option.Option<unknown> => {
  const whole = parsed(stdout)
  if (Option.isSome(whole)) return whole
  const start = stdout.search(/^\{/m)
  return start < 0 ? Option.none() : parsed(stdout.slice(start))
}

const Status = Schema.Struct({ status: Schema.String })
const Shown = Schema.Union([Status, Schema.Struct({ run: Status })])
const decodeShown = Schema.decodeUnknownOption(Shown)

const missing = /^Workflow run \S+ was not found\./m

export type RunState =
  | { readonly _tag: "Live" }
  | { readonly _tag: "Gone"; readonly reason: string }
  | { readonly _tag: "Unknown"; readonly verdict: Verdict }

/**
 * What `show` says about the run. t3 0.1.15 answers an unknown run with exit 1 and "Workflow run <id>
 * was not found." (hand check, 2026-12-08). A run in an ended state takes no more waits, and a signal
 * to it would only sit in T3's buffer. Output without a readable status counts as live, so a change
 * in t3's JSON never stops delivery.
 */
export const runState = (run: string, outcome: Outcome): RunState => {
  switch (outcome._tag) {
    case "NotStarted":
      return { _tag: "Unknown", verdict: failed(`t3 could not start: ${outcome.reason}`) }
    case "TimedOut":
      return { _tag: "Unknown", verdict: failed(timedOutReason("t3", outcome)) }
    case "Exited": {
      if (outcome.exitCode !== 0) {
        return missing.test(`${outcome.stderr}\n${outcome.stdout}`)
          ? { _tag: "Gone", reason: `workflow run ${run} was not found` }
          : { _tag: "Unknown", verdict: failed(exitReason("t3", outcome)) }
      }
      const shown = document(outcome.stdout).pipe(Option.flatMap(decodeShown))
      if (Option.isNone(shown)) return { _tag: "Live" }
      const status = "run" in shown.value ? shown.value.run.status : shown.value.status
      return ended.has(status) ? { _tag: "Gone", reason: `workflow run ${run} is ${status}` } : { _tag: "Live" }
    }
  }
}

export const interpret = (outcome: Outcome): Verdict => {
  switch (outcome._tag) {
    case "NotStarted":
      return failed(`t3 could not start: ${outcome.reason}`)
    case "TimedOut":
      return failed(`${timedOutReason("t3", outcome)}; the signal is sent again under the same id`)
    case "Exited":
      return outcome.exitCode === 0 ? delivered() : failed(exitReason("t3", outcome))
  }
}

/**
 * The signal's id: the subscription, the wake, why it was sent and the range of events it carries. A
 * retry of the same wake sends the same id, so T3 keeps one signal; a wake that gained events or a
 * later wake gets a new one.
 */
export const signalId = (content: Wake.WakeContent, wake: string | undefined): string => {
  const first = content.pending[0]?.number
  const last = content.pending.at(-1)?.number
  const range = first === undefined || last === undefined ? "none" : `${first}-${last}`
  return ["exangelos", content.subscription, wake ?? "wake", content.why._tag.toLowerCase(), range].join(":")
}

const encodeWhy = Schema.encodeSync(Schema.toCodecJson(Wake.Why))

const eventValue = (event: Event.Event) => ({
  number: event.number,
  type: event.type,
  occurredAt: DateTime.formatIso(event.occurredAt),
  summary: event.summary,
  payload: event.payload,
  ...(event.link === undefined ? {} : { link: event.link })
})

/**
 * The value a wait receives. `events` holds the full pending events when the daemon passed them, else
 * the wake's lines without payloads. `ack` is the command that acknowledges them.
 */
export const signalValue = (
  content: Wake.WakeContent,
  events: ReadonlyArray<Event.Event> | undefined
): string => {
  const through = content.pending.at(-1)?.number
  const listed = events !== undefined && events.length > 0
    ? events.map(eventValue)
    : content.pending.map((line) => ({ number: line.number, type: line.type, summary: line.summary }))
  return JSON.stringify({
    source: "exangelos",
    subscription: content.subscription,
    connector: content.connector,
    subject: content.subject,
    reason: content.why._tag,
    why: encodeWhy(content.why),
    events: listed,
    ...(through === undefined ? {} : { through, ack: `exangelos ack ${content.subscription} --through ${through}` })
  })
}
