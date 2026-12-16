import { Effect, Layer, Option, Redacted } from "effect"
import { Keychain } from "@exangelos/keychain"

export const memoryKeychain = (initial?: string, discardWrites = false, initialControl?: string) => {
  const values = new Map<string, Redacted.Redacted<string>>()
  const keyOf = ({ service, account }: Keychain.Entry) => `${service}\u0000${account}`
  const fallback = ({ service }: Keychain.Entry) => {
    const value = service === "exangelos.local-api.control" ? initialControl : initial
    return value === undefined ? undefined : Redacted.make(value)
  }
  return Layer.succeed(Keychain.Keychain, {
    store: "macOS Keychain",
    get: (entry) => Effect.sync(() => Option.fromUndefinedOr(values.get(keyOf(entry)) ?? fallback(entry))),
    set: (entry, secret) => Effect.sync(() => {
      if (!discardWrites) values.set(keyOf(entry), secret)
    }),
    delete: (entry) => Effect.sync(() => { values.delete(keyOf(entry)) })
  })
}
