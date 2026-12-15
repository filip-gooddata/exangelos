import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { BunServices } from "@effect/platform-bun"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option } from "effect"
import { memoryKeychain } from "../src/testing.ts"
import { ensure, read } from "../src/Token.ts"

const scratch = Effect.acquireRelease(
  Effect.promise(() => Fs.mkdtemp(Path.join(Os.tmpdir(), "exangelos-token-"))),
  (dir) => Effect.promise(() => Fs.rm(dir, { recursive: true, force: true }))
)

const platform = (discardWrites = false) => Layer.merge(BunServices.layer, memoryKeychain(undefined, discardWrites))

describe("local API token", () => {
  it.effect("keeps a different credential per data directory without writing token files", () =>
    Effect.gen(function*() {
      const dir = yield* scratch
      const file = Path.join(dir, "nested", "token")
      expect(Option.isNone(yield* read(file))).toBe(true)
      const first = yield* ensure(file)
      expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/)
      const alias = Path.join(dir, "alias")
      yield* Effect.promise(() => Fs.symlink(Path.dirname(file), alias))
      expect(yield* ensure(`${alias}//token`)).toBe(first)
      expect(Option.getOrUndefined(yield* read(`${alias}/token`))).toBe(first)
      expect(yield* ensure(Path.join(dir, "other", "token"))).not.toBe(first)
      expect(Option.getOrUndefined(yield* read(file))).toBe(first)
      expect(yield* Effect.promise(() => Fs.readdir(Path.dirname(file)))).toEqual(["token.lock"])
    }).pipe(Effect.scoped, Effect.provide(platform())))

  it.effect("migrates a private legacy token once and ignores stale copies after migration", () =>
    Effect.gen(function*() {
      const file = Path.join(yield* scratch, "token")
      const original = Buffer.alloc(32, 7).toString("base64url")
      yield* Effect.promise(() => Fs.writeFile(file, original, { mode: 0o600 }))
      expect(Option.isNone(yield* read(file))).toBe(true)
      expect(yield* ensure(file)).toBe(original)
      expect(yield* Effect.promise(() => Fs.readdir(Path.dirname(file)))).toEqual(["token.lock"])
      yield* Effect.promise(() => Fs.writeFile(file, Buffer.alloc(32, 8).toString("base64url"), { mode: 0o600 }))
      expect(yield* ensure(file)).toBe(original)
    }).pipe(Effect.scoped, Effect.provide(platform())))

  it.effect("retains the legacy file when the stored value cannot be verified", () =>
    Effect.gen(function*() {
      const file = Path.join(yield* scratch, "token")
      const original = Buffer.alloc(32, 9).toString("base64url")
      yield* Effect.promise(() => Fs.writeFile(file, original, { mode: 0o600 }))
      expect(Option.isNone(yield* Effect.option(ensure(file)))).toBe(true)
      expect(yield* Effect.promise(() => Fs.readFile(file, "utf8"))).toBe(original)
    }).pipe(Effect.scoped, Effect.provide(platform(true))))

  it.effect("never imports a token exposed to other users", () =>
    Effect.gen(function*() {
      const file = Path.join(yield* scratch, "token")
      const exposed = Buffer.alloc(32, 3).toString("base64url")
      yield* Effect.promise(() => Fs.writeFile(file, exposed))
      yield* Effect.promise(() => Fs.chmod(file, 0o644))
      expect(yield* ensure(file)).not.toBe(exposed)
    }).pipe(Effect.scoped, Effect.provide(platform())))

  it.live("gives every caller that starts together the one token that was stored", () =>
    Effect.gen(function*() {
      const dir = yield* scratch
      const file = Path.join(dir, "token")
      yield* Effect.promise(() => Fs.writeFile(file, "invalid"))
      const tokens = yield* Effect.all(Array.from({ length: 8 }, () => ensure(file)), { concurrency: "unbounded" })
      expect(new Set(tokens).size).toBe(1)
      expect(Option.getOrUndefined(yield* read(file))).toBe(tokens[0])
      expect((yield* Effect.promise(() => Fs.readdir(dir))).sort()).toEqual(["token.lock"])
    }).pipe(Effect.scoped, Effect.provide(platform())))

  it.effect("keeps the control token apart from the read token and never writes or migrates a file for it", () =>
    Effect.gen(function*() {
      const dir = yield* scratch
      const file = Path.join(dir, "token")
      const legacyToken = Buffer.alloc(32, 5).toString("base64url")
      yield* Effect.promise(() => Fs.writeFile(file, legacyToken, { mode: 0o600 }))
      expect(Option.isNone(yield* read(file, "control"))).toBe(true)
      const control = yield* ensure(file, "control")
      expect(control).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(control).not.toBe(legacyToken)
      expect(yield* Effect.promise(() => Fs.readFile(file, "utf8"))).toBe(legacyToken)
      const readToken = yield* ensure(file)
      expect(readToken).toBe(legacyToken)
      expect(yield* ensure(file, "control")).toBe(control)
      expect(Option.getOrUndefined(yield* read(file, "control"))).toBe(control)
      expect(Option.getOrUndefined(yield* read(file))).toBe(readToken)
    }).pipe(Effect.scoped, Effect.provide(platform())))
})
