import { randomBytes } from "node:crypto"
import { Effect, FileSystem, Option, Path, Random, Schema } from "effect"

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

export const read = (path: string) =>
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

const create = (path: string, token: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const directory = paths.dirname(path)
    const temp = `${path}.${yield* Random.nextInt}.tmp`
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })
    yield* fs.chmod(directory, 0o700)
    yield* fs.writeFileString(temp, "", { flag: "wx", mode: 0o600 })
    return yield* Effect.gen(function*() {
      yield* fs.chmod(temp, 0o600)
      yield* fs.writeFileString(temp, `${token}\n`, { flag: "w" })
      const linked = yield* fs.link(temp, path).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.succeed(false)
        )
      )
      if (linked) return true
      if (Option.isSome(yield* read(path))) return false
      yield* fs.rename(temp, path)
      return true
    }).pipe(Effect.ensuring(fs.remove(temp, { force: true }).pipe(Effect.ignore)))
  }).pipe(Effect.mapError(failed(path)))

export const ensure = (path: string) =>
  Effect.gen(function*() {
    const existing = yield* read(path)
    if (Option.isSome(existing)) return existing.value
    const token = yield* generate
    if (yield* create(path, token)) return token
    const winner = yield* read(path)
    if (Option.isSome(winner)) return winner.value
    return yield* new LocalApiTokenFailed({ path, reason: "the token file changed while it was being made" })
  })
