export const observationBudget = 2 * 60 * 60 * 1000
const maximumWaitingMillis = observationBudget - 1

export const observedMillis = (elapsed: number, previous: number | undefined, now: number, poll: number) => {
  const gap = previous === undefined ? 0 : now - previous
  const maximum = Math.min(poll + 5000, 60000)
  return elapsed + (gap > 0 && gap <= maximum ? Math.min(gap, poll) : 0)
}

export const waitingCursor = (scope: string, elapsed: number, ledger: string) =>
  `waiting:${scope}:${elapsed}:${ledger}`

export const resumeWaiting = (scope: string, cursor: string | undefined) => {
  const match = cursor?.match(/^waiting:([a-f0-9]{64}):(0|[1-9][0-9]{0,6}):(4:[a-f0-9]{32}:[a-f0-9]{32})$/)
  return match && match[1] === scope && Number(match[2]) < observationBudget
    ? { elapsed: Number(match[2]), ledger: match[3]! }
    : undefined
}

export const missingSubject = (
  app: "Slack" | "Teams",
  subject: "thread" | "conversation",
  elapsed: number,
  workflowThread: boolean
) => {
  if (workflowThread) {
    const status = elapsed >= maximumWaitingMillis
      ? "This thread is still missing from the local cache after two hours of observation."
      : "Waiting for this thread to appear in the local cache."
    return {
      _tag: "Pending",
      elapsed: Math.min(elapsed, maximumWaitingMillis),
      reason: `${status} Replies may be missed while it is invisible. Open the thread in ${app} to check for replies.`
    } as const
  }
  if (elapsed >= observationBudget) {
    return { _tag: "End", reason: `Couldn't find this ${subject}. Please check the ${subject} ID or link.` } as const
  }
  return { _tag: "Pending", elapsed, reason: `Waiting for this ${subject} to appear.` } as const
}
