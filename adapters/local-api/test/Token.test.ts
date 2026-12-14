import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { BunServices } from "@effect/platform-bun"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { ensure, read } from "../src/Token.ts"

const scratch = Effect.acquireRelease(
  Effect.promise(() => Fs.mkdtemp(Path.join(Os.tmpdir(), "exangelos-token-"))),
  (dir) => Effect.promise(() => Fs.rm(dir, { recursive: true, force: true }))
)

describe("local API token", () => {
  it.effect("makes a private token once and returns the same one afterwards", () =>
    Effect.gen(function*() {
      const dir = yield* scratch
      const file = Path.join(dir, "nested", "token")
      expect(Option.isNone(yield* read(file))).toBe(true)
      const first = yield* ensure(file)
      expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(yield* ensure(file)).toBe(first)
      expect(Option.getOrUndefined(yield* read(file))).toBe(first)
      expect((yield* Effect.promise(() => Fs.stat(file))).mode & 0o777).toBe(0o600)
      expect((yield* Effect.promise(() => Fs.stat(Path.dirname(file)))).mode & 0o777).toBe(0o700)
      expect(yield* Effect.promise(() => Fs.readdir(Path.dirname(file)))).toEqual(["token"])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)))

  it.effect("replaces a file that holds no token", () =>
    Effect.gen(function*() {
      const dir = yield* scratch
      const file = Path.join(dir, "token")
      yield* Effect.promise(() => Fs.writeFile(file, "short\n"))
      const token = yield* ensure(file)
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(Option.getOrUndefined(yield* read(file))).toBe(token)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)))
})
