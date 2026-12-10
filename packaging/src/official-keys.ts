import { readFileSync } from "node:fs"

export interface OfficialKey {
  readonly id: string
  readonly publicKey: string
}

const isOfficialKey = (value: unknown): value is OfficialKey =>
  typeof value === "object" &&
  value !== null &&
  "id" in value &&
  typeof value.id === "string" &&
  value.id !== "" &&
  "publicKey" in value &&
  typeof value.publicKey === "string" &&
  Buffer.from(value.publicKey, "base64").length === 32

export const readOfficialKeys = (path: string): ReadonlyArray<OfficialKey> => {
  const keys: unknown = JSON.parse(readFileSync(path, "utf8"))
  if (!Array.isArray(keys) || keys.length === 0) throw new Error(`${path} must list at least one public key`)
  const invalid = keys.find((key) => !isOfficialKey(key))
  if (invalid !== undefined) throw new Error(`${path} holds an entry that is not an id with a base64 Ed25519 public key: ${JSON.stringify(invalid)}`)
  const ids = keys.map((key: OfficialKey) => key.id)
  if (new Set(ids).size !== ids.length) throw new Error(`${path} lists a key id twice`)
  return keys
}
