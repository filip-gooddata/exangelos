import { Effect, Layer, Option, Redacted } from "effect"
import { Keychain } from "@exangelos/keychain"

/**
 * A system store in memory, keyed by service and account like the real ones. `initial` is what any read token
 * entry holds until written; `initialControl` the same for control token entries.
 */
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
