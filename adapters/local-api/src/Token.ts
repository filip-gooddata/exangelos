import { Lock } from "@exangelos/daemon-client"
import { Keychain } from "@exangelos/keychain"
import { createHash, randomBytes } from "node:crypto"
import { Effect, FileSystem, Option, Path, Redacted, Schema } from "effect"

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

const entry = (path: string): Keychain.Entry => ({
  service: "exangelos.local-api.token",
  account: createHash("sha256").update(path).digest("hex")
})

const systemStore = Effect.gen(function*() {
  const provided = yield* Effect.serviceOption(Keychain.Keychain)
  if (Option.isSome(provided)) return provided.value
  const store = yield* Keychain.detect(process.platform)
  if (Option.isNone(store)) {
    return yield* new LocalApiTokenFailed({ path: "local API", reason: "no system credential store available" })
  }
  return yield* Effect.provide(Keychain.Keychain, Keychain.layer(store.value))
})

const lookup = (store: Keychain.Keychain["Service"], path: string) =>
  Effect.gen(function*() {
    const saved = Option.map(yield* store.get(entry(path)), Redacted.value)
    if (Option.isSome(saved) && !isToken(saved.value)) {
      return yield* new LocalApiTokenFailed({ path, reason: "invalid credential in system store" })
    }
    return saved
  })

export const read = (path: string) => Effect.flatMap(systemStore, (store) => lookup(store, path))

export const ensure = (path: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const directory = (yield* Path.Path).dirname(path)
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })
    yield* fs.chmod(directory, 0o700)
    if (!(yield* Lock.held(`${path}.lock`, 100))) {
      return yield* new LocalApiTokenFailed({ path, reason: "token lock busy" })
    }
    const store = yield* systemStore
    const existing = yield* lookup(store, path)
    if (Option.isSome(existing)) {
      yield* fs.remove(path, { force: true })
      return existing.value
    }
    const old = yield* legacy(path)
    const token = Option.isSome(old) ? old.value : yield* generate
    yield* store.set(entry(path), Redacted.make(token))
    const saved = yield* lookup(store, path)
    if (Option.isNone(saved) || saved.value !== token) {
      return yield* new LocalApiTokenFailed({ path, reason: "could not verify the stored credential" })
    }
    yield* fs.remove(path, { force: true })
    return token
  }).pipe(Effect.scoped, Effect.mapError(failed(path)))
