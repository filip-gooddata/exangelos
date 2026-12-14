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
      yield* Effect.promise(() => Fs.chmod(Path.dirname(file), 0o755))
      yield* Effect.promise(() => Fs.chmod(file, 0o700))
      expect(yield* ensure(file)).toBe(first)
      expect(Option.getOrUndefined(yield* read(file))).toBe(first)
      expect((yield* Effect.promise(() => Fs.stat(file))).mode & 0o777).toBe(0o600)
      expect((yield* Effect.promise(() => Fs.stat(Path.dirname(file)))).mode & 0o777).toBe(0o700)
      expect((yield* Effect.promise(() => Fs.readdir(Path.dirname(file)))).sort()).toEqual(["token", "token.lock"])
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

  it.effect("does not take a token with loose permissions or a non-canonical encoding for its own", () =>
    Effect.gen(function*() {
      const dir = yield* scratch
      const loose = Path.join(dir, "loose")
      const stored = Buffer.alloc(32, 7).toString("base64url")
      yield* Effect.promise(() => Fs.writeFile(loose, `${stored}\n`, { mode: 0o644 }))
      yield* Effect.promise(() => Fs.chmod(loose, 0o644))
      expect(Option.isNone(yield* read(loose))).toBe(true)
      const replaced = yield* ensure(loose)
      expect(replaced).not.toBe(stored)
      expect((yield* Effect.promise(() => Fs.stat(loose))).mode & 0o777).toBe(0o600)

      const odd = Path.join(dir, "odd")
      yield* Effect.promise(() => Fs.writeFile(odd, `${stored}AB\n`, { mode: 0o600 }))
      expect(Option.isNone(yield* read(odd))).toBe(true)
      expect(yield* ensure(odd)).not.toBe(`${stored}AB`)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)))

  it.effect("tightens the directory it keeps the token in", () =>
    Effect.gen(function*() {
      const dir = yield* scratch
      yield* Effect.promise(() => Fs.chmod(dir, 0o755))
      yield* ensure(Path.join(dir, "token"))
      expect((yield* Effect.promise(() => Fs.stat(dir))).mode & 0o777).toBe(0o700)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)))

  it.effect("gives every caller that starts together the one token that was stored", () =>
    Effect.gen(function*() {
      const dir = yield* scratch
      const file = Path.join(dir, "token")
      yield* Effect.promise(() => Fs.writeFile(file, "invalid"))
      const tokens = yield* Effect.all(Array.from({ length: 8 }, () => ensure(file)), { concurrency: "unbounded" })
      expect(new Set(tokens).size).toBe(1)
      expect(Option.getOrUndefined(yield* read(file))).toBe(tokens[0])
      expect((yield* Effect.promise(() => Fs.readdir(dir))).sort()).toEqual(["token", "token.lock"])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)))
})
