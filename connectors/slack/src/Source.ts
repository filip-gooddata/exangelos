import { SnapshotReader } from "@exangelos/connector-sdk"
import { fileURLToPath } from "node:url"
import { Effect, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"

const Token = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const Identifier = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
const VolumeAlias = Schema.Tuple([Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)), Schema.Int])
export const Request = Schema.Struct({
  selection: Schema.Struct({
    workspace: Identifier,
    owner: Identifier,
    thread: Schema.optional(Identifier),
    message: Schema.optionalKey(Identifier),
    parentHint: Schema.optionalKey(Identifier),
    conversations: Schema.Array(Identifier).check(Schema.isMinLength(1), Schema.isMaxLength(500))
  }),
  key: Token,
  volumeIdentity: Schema.optionalKey(Schema.Union([
    Schema.Struct({ kind: Schema.Literal("volume") }),
    Schema.Struct({ kind: Schema.Literal("legacy"), root: VolumeAlias, database: VolumeAlias })
  ])),
  expectedScope: Schema.optional(Token),
  root: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)))
})
const Resolved = Schema.Struct({
  ...Request.fields,
  expectedScope: Token,
  threadRootId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9]{1,20}\.[0-9]{1,10}$/))),
  label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
})
export const MessageContext = Schema.Struct({
  messageTs: Schema.String.check(Schema.isPattern(/^[0-9]{1,20}\.[0-9]{1,10}$/)),
  conversationLabel: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  permalink: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  fileShare: Schema.optionalKey(Schema.Literal(true)),
  preview: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(320))),
  sender: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)))
})
export const Snapshot = Schema.Struct({
  threadMismatch: Schema.optionalKey(Schema.Literal(true)),
  resolvedThread: Schema.optionalKey(Identifier),
  missing: Schema.optionalKey(Schema.Literal(true)),
  emptyBody: Schema.optionalKey(Token),
  scope: Token,
  complete: Schema.Literal(true),
  messages: Schema.Array(Schema.Struct({
    ...MessageContext.fields,
    fileUnavailable: Schema.optionalKey(Schema.Literals([true, "suppressed"])),
    legacyBody: Schema.optionalKey(Token),
    legacySpaceBody: Schema.optionalKey(Token),
    edited: Schema.optionalKey(Schema.Literal(true)),
    memberSender: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
    memberPeer: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
    id: Token, body: Token, reply: Schema.Boolean,
    reactions: Schema.Array(Token).check(Schema.isMaxLength(100)),
    reactionsComplete: Schema.Boolean
  })).check(Schema.isMaxLength(500)),
  generation: Schema.String.check(Schema.isPattern(/^(0|[1-9][0-9]{0,19})$/)),
  snapshot: Token
})
export const Notice = Schema.Struct({
  id: Token, reply: Schema.Boolean, messageTs: MessageContext.fields.messageTs,
  conversationLabel: MessageContext.fields.conversationLabel, permalink: MessageContext.fields.permalink
})

export const notifications = (request: typeof Request.Type, label: string) =>
  Stream.unwrap(Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(ChildProcess.make("python3", [
      fileURLToPath(new URL("../direct/notifications.py", import.meta.url))
    ], {
      env: { PYTHONDONTWRITEBYTECODE: "1" }, extendEnv: true,
      detached: false,
      stdin: { stream: Stream.make(new TextEncoder().encode(JSON.stringify({ request, label }) + "\n")), endOnDone: false },
      stderr: "ignore", forceKillAfter: "1 second"
    }))
    return child.stdout.pipe(Stream.decodeText(), Stream.splitLines,
      Stream.mapEffect((line) => Schema.decodeEffect(Schema.fromJsonString(Notice))(line)))
  })).pipe(Stream.catch(() => Stream.empty))

const snapshotReason = "Could not read Slack. Check that the desktop profile is accessible and try again."
const setupReasons: Readonly<Record<number, string>> = {
  1: "Could not read the selected Slack profile. Check access and try again.",
  20: "Use a D/C/G conversation ID, Slack message permalink, timestamp, or CHANNEL:TIMESTAMP. For a message use scope=conversation or scope=replies",
  21: "Could not open the selected Slack profile. Check the folder and access.",
  22: "Could not verify this Slack reference for the selected workspace. Check the workspace and use a conversation ID or a message link.",
  23: "More than one Slack selection matches. Specify the workspace and channel, or choose one desktop profile.",
  24: "The saved Slack account or profile changed. Check the selected account and subscribe again using the original ID or link.",
  25: "Another Slack setup is running. Retry Subscribe",
  26: "Configure subscriptionAccess=persisted-cache and retry with a Slack conversation ID or message reference",
  27: 'Choose what to watch. For the whole conversation retry exangelos subscribe slack "<reference>" scope=conversation --intent "<intent>" --pull-only. For its replies use scope=replies. In MCP subscribe, set parameters to {"selection":"<reference>","scope":"conversation"} or {"selection":"<reference>","scope":"replies"}'
}
export class SourceUnavailable extends Schema.TaggedError<SourceUnavailable>()("SourceUnavailable", {
  reason: Schema.String,
  category: Schema.optionalKey(Schema.Literals(["unavailable", "unreadable", "invalid-data", "scope-changed"]))
}) {}
const exitCategories: Readonly<Record<number, SourceUnavailable["category"]>> = {
  1: "invalid-data", 21: "unreadable", 24: "scope-changed"
}
const unavailable = () => new SourceUnavailable({ reason: snapshotReason, category: "unavailable" })
const invalid = () => new SourceUnavailable({ reason: snapshotReason, category: "invalid-data" })
type ReadRequest = typeof Request.Type & { readonly includePreview?: true }

export const makeReader = () => {
  const reader = SnapshotReader.make([fileURLToPath(new URL("../direct/source.py", import.meta.url))])
  const active = new Set<ReadRequest>()
  return {
    revoke: reader.revoke,
    attach: (request: ReadRequest) => reader.attach.pipe(Effect.andThen(Effect.acquireRelease(
      Effect.sync(() => { active.add(request) }), () => Effect.sync(() => { active.delete(request) })
    ))),
    read: (request: ReadRequest) => reader.withFallback(Effect.suspend(() => {
      const channels = new Set<string>()
      for (const other of active) {
        if (other.root !== request.root) continue
        for (const id of other.selection.conversations) if (/^[CDG][A-Z0-9]{6,30}$/.test(id)) channels.add(id)
      }
      return reader.read([request, channels.size <= 1000 ? [...channels] : []], readOnce(request))
    }).pipe(
      Effect.timeout("45 seconds"),
      Effect.mapError(error => error instanceof SourceUnavailable ? error : "exitCode" in error && error.exitCode !== undefined
        ? new SourceUnavailable({ reason: snapshotReason, category: exitCategories[error.exitCode] ?? "unavailable" })
        : unavailable())
    ), readOnce(request))
  }
}

export interface Source<R = never> {
  readonly setup: (values: Readonly<Record<string, string>>) => Effect.Effect<typeof Resolved.Type, SourceUnavailable, R>
  readonly read: (request: ReadRequest, reader?: ReturnType<typeof makeReader>) => Effect.Effect<typeof Snapshot.Type, SourceUnavailable, R>
}
const decodeResolved = (text: string) => Effect.gen(function*() {
  if (text.length > 65536) return yield* unavailable()
  const input = yield* Effect.try({ try: () => JSON.parse(text) as unknown, catch: unavailable })
  const request = yield* Schema.decodeUnknownEffect(Resolved)(input).pipe(Effect.mapError(unavailable))
  if (new Set(request.selection.conversations).size !== request.selection.conversations.length) return yield* unavailable()
  return request
})
const runPython = (script: "source" | "setup", request: unknown) => Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(ChildProcess.make("python3", [
      fileURLToPath(new URL(`../direct/${script}.py`, import.meta.url))
    ], {
      env: { PYTHONDONTWRITEBYTECODE: "1" }, extendEnv: true,
      stdin: { stream: Stream.make(new TextEncoder().encode(JSON.stringify(request) + "\n")), endOnDone: true },
      stderr: "ignore", forceKillAfter: "1 second"
    }))
    let bytes = 0
    const decoder = new TextDecoder("utf-8", { fatal: true })
    const [text, code] = yield* Effect.all([
      child.stdout.pipe(Stream.runFoldEffect(() => "", (text, chunk) => Effect.try({
        try: () => {
          bytes += chunk.length
          if (bytes > 5_000_000) throw unavailable()
          return text + decoder.decode(chunk, { stream: true })
        }, catch: unavailable
      }))), child.exitCode
    ], { concurrency: "unbounded" })
    if (code !== 0) return yield* new SourceUnavailable({
      category: exitCategories[code] ?? "unavailable",
      reason: script === "setup" ? setupReasons[code] ?? snapshotReason : snapshotReason })
    return text + decoder.decode()
  }).pipe(Effect.scoped, Effect.timeout("45 seconds"), Effect.mapError((error) => error instanceof SourceUnavailable ? error : unavailable()))

const readOnce = (request: ReadRequest) => runPython("source", request).pipe(
  Effect.flatMap((text) => Effect.try({ try: () => JSON.parse(text) as unknown, catch: invalid }))
)

export const localSource: Source<ChildProcessSpawner.ChildProcessSpawner> = {
  setup: (values) => runPython("setup", values).pipe(Effect.flatMap(decodeResolved)),
  read: (request, reader) => (reader ? reader.read(request) : readOnce(request)).pipe(
    Effect.flatMap((input) => Schema.decodeUnknownEffect(Snapshot)(input).pipe(Effect.mapError(invalid)))
  )
}
