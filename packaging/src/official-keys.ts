import { readFileSync } from "node:fs"
import { Data, Effect } from "effect"

export interface OfficialKey {
  readonly id: string
  readonly publicKey: string
}

export class OfficialKeysInvalid extends Data.TaggedError("OfficialKeysInvalid")<{ readonly message: string }> {}

const isOfficialKey = (value: unknown): value is OfficialKey =>
  typeof value === "object" &&
  value !== null &&
  "id" in value &&
  typeof value.id === "string" &&
  value.id !== "" &&
  "publicKey" in value &&
  typeof value.publicKey === "string" &&
  Buffer.from(value.publicKey, "base64").length === 32 &&
  Buffer.from(value.publicKey, "base64").toString("base64") === value.publicKey

export const readOfficialKeys = (path: string): Effect.Effect<ReadonlyArray<OfficialKey>, OfficialKeysInvalid> =>
  Effect.gen(function*() {
    const keys: unknown = yield* Effect.try({
      try: () => JSON.parse(readFileSync(path, "utf8")),
      catch: (error) => new OfficialKeysInvalid({ message: `${path} cannot be read as a list of public keys: ${String(error)}` })
    })
    if (!Array.isArray(keys) || keys.length === 0) {
      return yield* new OfficialKeysInvalid({ message: `${path} must list at least one public key` })
    }
    const invalid = keys.find((key) => !isOfficialKey(key))
    if (invalid !== undefined) {
      return yield* new OfficialKeysInvalid({
        message: `${path} holds an entry that is not an id with a base64 Ed25519 public key: ${JSON.stringify(invalid)}`
      })
    }
    const ids = keys.map((key: OfficialKey) => key.id)
    if (new Set(ids).size !== ids.length) return yield* new OfficialKeysInvalid({ message: `${path} lists a key id twice` })
    return keys
  })
