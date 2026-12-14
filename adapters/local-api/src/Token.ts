import { randomBytes } from "node:crypto"
import { Effect, FileSystem, Option, Path, Random, Schema } from "effect"

export class LocalApiTokenFailed extends Schema.TaggedError<LocalApiTokenFailed>()("LocalApiTokenFailed", {
  path: Schema.String,
  reason: Schema.String
}) {}

const shape = /^[A-Za-z0-9_-]{43,}$/

const generate = Effect.sync(() => randomBytes(32).toString("base64url"))

/** The token the file holds, or none when the file is missing or holds something that is not a token. */
export const read = (path: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(path).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined
      ),
      Effect.mapError((error) => new LocalApiTokenFailed({ path, reason: error.message }))
    )
    return Option.filter(Option.fromNullishOr(text?.trim()), (token) => shape.test(token))
  })

const save = (path: string, token: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const paths = yield* Path.Path
    const temp = `${path}.${yield* Random.nextInt}.tmp`
    yield* fs.makeDirectory(paths.dirname(path), { recursive: true, mode: 0o700 })
    yield* fs.writeFileString(temp, "", { flag: "wx", mode: 0o600 })
    yield* Effect.gen(function*() {
      yield* fs.chmod(temp, 0o600)
      yield* fs.writeFileString(temp, `${token}\n`, { flag: "w" })
      yield* fs.rename(temp, path)
    }).pipe(Effect.onError(() => fs.remove(temp).pipe(Effect.ignore)))
  }).pipe(Effect.mapError((error) => new LocalApiTokenFailed({ path, reason: error.message })))

/** The stored token, made once at mode 0600 the first time it is asked for and kept across restarts. */
export const ensure = (path: string) =>
  Effect.gen(function*() {
    const existing = yield* read(path)
    if (Option.isSome(existing)) return existing.value
    const token = yield* generate
    yield* save(path, token)
    return token
  })
