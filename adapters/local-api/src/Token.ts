import { Lock } from "@exangelos/daemon-client"
import { Keychain } from "@exangelos/keychain"
import { createHash, randomBytes } from "node:crypto"
import { Effect, FileSystem, Layer, Option, Path, Redacted, Schema } from "effect"

export class LocalApiTokenFailed extends Schema.TaggedError<LocalApiTokenFailed>()("LocalApiTokenFailed", {
  path: Schema.String,
  reason: Schema.String
}) {}

const tokenBytes = 32

const isToken = (text: string): boolean => {
  const bytes = Buffer.from(text, "base64url")
  return bytes.byteLength >= tokenBytes && bytes.toString("base64url") === text
}

const generate = Effect.sync(() => randomBytes(tokenBytes).toString("base64url"))

const failed = (path: string) => (error: { readonly message: string }) =>
  new LocalApiTokenFailed({ path, reason: error.message })

const legacy = (path: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const info = yield* fs.stat(path).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined
      )
    )
    if (info === undefined || (info.mode & 0o077) !== 0) return Option.none<string>()
    const text = (yield* fs.readFileString(path)).trim()
    return isToken(text) ? Option.some(text) : Option.none<string>()
  }).pipe(Effect.mapError(failed(path)))

/**
 * Which credential: the read token serves GET, the control token only pause, resume and cancel. They are
 * separate entries in the system store, so making a control token never changes or upgrades the read token.
 */
export type Kind = "read" | "control"

const services: Readonly<Record<Kind, string>> = {
  read: "exangelos.local-api.token",
  control: "exangelos.local-api.control"
}

const entry = (path: string, kind: Kind) =>
  Effect.gen(function*() {
    const directory = (yield* Path.Path).dirname(path)
    const canonical = yield* (yield* FileSystem.FileSystem).realPath(directory)
    return {
      service: services[kind],
      account: createHash("sha256").update(canonical).digest("hex")
    } satisfies Keychain.Entry
  })

export const system = (platform: string) => Layer.unwrap(
  Effect.gen(function*() {
    const provided = yield* Effect.serviceOption(Keychain.Keychain)
    if (Option.isSome(provided)) return Layer.succeed(Keychain.Keychain, provided.value)
    const store = yield* Keychain.detect(platform)
    if (Option.isNone(store)) {
      return yield* new LocalApiTokenFailed({ path: "local API", reason: "no system credential store available" })
    }
    return Keychain.layer(store.value)
  })
)

const lookup = (store: Keychain.Keychain["Service"], key: Keychain.Entry, path: string) =>
  Effect.gen(function*() {
    const saved = Option.map(yield* store.get(key), Redacted.value)
    if (Option.isSome(saved) && !isToken(saved.value)) {
      return yield* new LocalApiTokenFailed({ path, reason: "invalid credential in system store" })
    }
    return saved
  })

export const read = (path: string, kind: Kind = "read") =>
  Effect.gen(function*() {
    const key = yield* entry(path, kind).pipe(
      Effect.catchIf((error) => error.reason._tag === "NotFound", () => Effect.undefined)
    )
    if (key === undefined) return Option.none<string>()
    return yield* lookup(yield* Keychain.Keychain, key, path)
  })

/**
 * Returns the stored token of this kind, making one when there is none. Only the read token migrates a
 * private token file from before the system store; the control token never existed as a file.
 */
export const ensure = (path: string, kind: Kind = "read") =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = (yield* Path.Path).dirname(path)
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })
    yield* fs.chmod(directory, 0o700)
    if (!(yield* Lock.held(kind === "read" ? `${path}.lock` : `${path}.${kind}.lock`, 100))) {
      return yield* new LocalApiTokenFailed({ path, reason: "token lock busy" })
    }
    const store = yield* Keychain.Keychain
    const key = yield* entry(path, kind)
    const existing = yield* lookup(store, key, path)
    if (Option.isSome(existing)) {
      if (kind === "read") yield* fs.remove(path, { force: true })
      return existing.value
    }
    const old = kind === "read" ? yield* legacy(path) : Option.none<string>()
    const token = Option.isSome(old) ? old.value : yield* generate
    yield* store.set(key, Redacted.make(token))
    const saved = yield* lookup(store, key, path)
    if (Option.isNone(saved) || saved.value !== token) {
      return yield* new LocalApiTokenFailed({ path, reason: "could not verify the stored credential" })
    }
    if (kind === "read") yield* fs.remove(path, { force: true })
    return token
  }).pipe(Effect.scoped, Effect.mapError(failed(path)))
