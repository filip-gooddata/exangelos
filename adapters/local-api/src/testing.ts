import { Effect, Layer, Option, Redacted } from "effect"
import { Keychain } from "@exangelos/keychain"

export const memoryKeychain = (initial?: string, discardWrites = false) => {
  const values = new Map<string, Redacted.Redacted<string>>()
  return Layer.succeed(Keychain.Keychain, {
    store: "macOS Keychain",
    get: ({ account }) => Effect.sync(() =>
      Option.fromUndefinedOr(values.get(account) ?? (initial === undefined ? undefined : Redacted.make(initial)))),
    set: ({ account }, secret) => Effect.sync(() => {
      if (!discardWrites) values.set(account, secret)
    }),
    delete: ({ account }) => Effect.sync(() => { values.delete(account) })
  })
}
