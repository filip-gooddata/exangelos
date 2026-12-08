import { Cause, Duration, Effect, Layer, Option, Record } from "effect"
import { ChildProcessSpawner } from "effect/process"
import { SettingsStore, WakeTarget } from "@exangelos/application"
import { CommandHarness, Session } from "@exangelos/domain"
import type { Wake } from "@exangelos/domain"
import { WakeText } from "@exangelos/contracts"
import type { Invocation, Outcome, Verdict } from "./Attempt.ts"
import { quietReason, run } from "./Attempt.ts"
import * as ClaudeCode from "./ClaudeCode.ts"
import * as Codex from "./Codex.ts"
import * as Command from "./Command.ts"
import * as Executable from "./Executable.ts"
import * as T3 from "./T3.ts"
import * as T3Workflow from "./T3Workflow.ts"

export interface Options {
  /** How long one attempt may run before it counts as failed, for every harness. Default per harness. */
  readonly limit?: Duration.Input
  /** Where the harness CLIs are looked up, read at each wake. Default the daemon's environment and file system. */
  readonly lookup?: () => Executable.Lookup
}

const defaultLimit = Duration.seconds(30)

const refuse = (reason: string, logged: string = reason): Effect.Effect<never, WakeTarget.DeliveryFailed> =>
  Effect.logWarning("wake refused", Cause.fail(new WakeTarget.DeliveryFailed({ reason: logged }))).pipe(
    Effect.annotateLogs("error", logged),
    Effect.andThen(Effect.fail(new WakeTarget.DeliveryFailed({ reason })))
  )

interface Runner {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]
  readonly lookup: () => Executable.Lookup
  readonly limit: Duration.Duration | undefined
}

const runner = (options: Options): Effect.Effect<Runner, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function*() {
    return {
      spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
      lookup: options.lookup ?? Executable.system,
      limit: options.limit === undefined ? undefined : Duration.fromInputUnsafe(options.limit)
    }
  })

const outcomeOf = (
  { limit, lookup, spawner }: Runner,
  planned: Invocation,
  harnessLimit: Duration.Duration
): Effect.Effect<Outcome> =>
  Effect.suspend(() => {
    const located = Executable.locate(planned, lookup())
    return "_tag" in located ? Effect.succeed(located) : run(spawner, located, limit ?? harnessLimit)
  })

/** Turns an outcome into a delivery or a failure. The log gets `logged`, which never carries tool output. */
const conclude = (
  outcome: Outcome,
  verdict: Verdict,
  label: string,
  logged: string = quietReason(label, outcome)
): Effect.Effect<void, WakeTarget.DeliveryFailed> =>
  Effect.gen(function*() {
    const annotations = { command: label, result: outcome._tag }
    if (verdict._tag === "Failed") {
      yield* Effect.logWarning("wake command failed", Cause.fail(new WakeTarget.DeliveryFailed({ reason: logged }))).pipe(
        Effect.annotateLogs({ ...annotations, error: logged })
      )
      return yield* new WakeTarget.DeliveryFailed({ reason: verdict.reason })
    }
    if (verdict.note !== undefined) yield* Effect.logWarning("wake delivered with a note").pipe(Effect.annotateLogs(annotations))
  })

const attempt = (
  runner: Runner,
  planned: Invocation,
  interpret: (outcome: Outcome) => Verdict,
  label: string,
  harnessLimit: Duration.Duration = defaultLimit
): Effect.Effect<void, WakeTarget.DeliveryFailed> =>
  Effect.flatMap(outcomeOf(runner, planned, harnessLimit), (outcome) => conclude(outcome, interpret(outcome), label))

/**
 * Sends to the thread as stored. When t3 has no such thread and the id is bare, sends again to the
 * agent thread `mcp:<id>`, because a session inside an agent thread sees its id without the prefix.
 */
const t3 = (runner: Runner, sessionId: string, text: string): Effect.Effect<void, WakeTarget.DeliveryFailed> =>
  Effect.gen(function*() {
    const send = (id: string) => outcomeOf(runner, T3.invocation(id, text), T3.limit)
    const first = yield* send(sessionId)
    if (!T3.isMissing(first)) return yield* conclude(first, T3.interpret(first), "t3")
    const tried = [sessionId]
    let last = first
    for (const id of Option.toArray(T3.agentThread(sessionId))) {
      last = yield* send(id)
      if (!T3.isMissing(last)) return yield* conclude(last, T3.interpret(last), "t3")
      tried.push(id)
    }
    const reason = T3.missingReason(tried)
    return yield* conclude(last, { _tag: "Failed", reason }, "t3", reason)
  })

/** Checks that the run can still take a signal, then signals its channel. */
const workflow = (
  runner: Runner,
  target: Session.WorkflowRun,
  content: Wake.WakeContent,
  delivery: WakeTarget.Delivery | undefined
): Effect.Effect<void, WakeTarget.DeliveryFailed | WakeTarget.TargetGone> =>
  Effect.gen(function*() {
    const address = Session.workflowAddress(target)
    const shown = yield* outcomeOf(runner, T3Workflow.showInvocation(address.run), T3Workflow.limit)
    const state = T3Workflow.runState(address.run, shown)
    if (state._tag === "Gone") return yield* new WakeTarget.TargetGone({ reason: state.reason })
    if (state._tag === "Unknown") return yield* conclude(shown, state.verdict, "t3-workflow")
    const id = T3Workflow.signalId(content, delivery?.wake)
    const value = T3Workflow.signalValue(content, delivery?.events)
    return yield* attempt(runner, T3Workflow.signalInvocation(address, id, value), T3Workflow.interpret, "t3-workflow", T3Workflow.limit)
  })

const named = (
  runner: Runner,
  settings: SettingsStore.SettingsStore["Service"],
  target: Session.Target,
  content: Parameters<WakeTarget.WakeTarget["Service"]["deliver"]>[1]
): Effect.Effect<void, WakeTarget.DeliveryFailed> =>
  Effect.gen(function*() {
    const current = yield* settings.read.pipe(
      Effect.catch((error) =>
        refuse(`the settings could not be read: ${error.reason}`, "the settings could not be read"))
    )
    if (!Record.has(current.harnesses, target.harness)) {
      return yield* refuse(`no harness named "${target.harness}" in the settings`)
    }
    const command = CommandHarness.substitute(current.harnesses[target.harness]!.command, {
      session: target.sessionId,
      subscription: content.subscription
    })
    return yield* attempt(
      runner,
      Command.invocation(command, target, content.subscription, WakeText.render(content)),
      (outcome) => Command.interpret(command[0], outcome),
      "command"
    )
  })

export const layer = (
  options: Options = {}
): Layer.Layer<WakeTarget.WakeTarget, never, ChildProcessSpawner.ChildProcessSpawner | SettingsStore.SettingsStore> =>
  Layer.effect(WakeTarget.WakeTarget, Effect.gen(function*() {
    const run = yield* runner(options)
    const settings = yield* SettingsStore.SettingsStore
    return {
      deliver: (target, content, delivery) => {
        if (Session.isWorkflowRun(target)) return workflow(run, target, content, delivery)
        if (!Session.isBuiltInTarget(target)) return named(run, settings, target, content)
        const session = target
        switch (session.harness) {
          case "t3":
            return t3(run, session.sessionId, WakeText.render(content))
          case "codex":
            return attempt(run, Codex.invocation(session.sessionId, WakeText.render(content)), Codex.interpret, "codex")
          case "claude-code":
            return refuse(ClaudeCode.noRoute(content.subscription))
        }
      }
    }
  }))

/** Delivers every wake through the owner's command instead of the harnesses. */
export const layerCommand = (
  command: Command.WakeCommand,
  options: Options = {}
): Layer.Layer<WakeTarget.WakeTarget, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Layer.effect(WakeTarget.WakeTarget, Effect.gen(function*() {
    const run = yield* runner(options)
    return {
      deliver: (session, content) =>
        attempt(
          run,
          Command.invocation(command, session, content.subscription, WakeText.render(content)),
          (outcome) => Command.interpret(command[0], outcome),
          "command"
        )
    }
  }))
