import * as Crypto from "node:crypto"
import { Effect, Option, Schema } from "effect"
import { Ids, Version } from "@exangelos/domain"

export const archivePattern = /^[A-Za-z0-9][A-Za-z0-9._-]*\.tar\.gz$/

export const Entry = Schema.Struct({
  name: Ids.ConnectorName,
  version: Schema.NonEmptyString.pipe(Schema.check(Schema.makeFilter((version) => Version.isSemver(version)))),
  digest: Schema.NonEmptyString,
  protocol: Schema.Int,
  file: Schema.NonEmptyString.pipe(Schema.check(Schema.makeFilter((file) => archivePattern.test(file))))
})
export type Entry = typeof Entry.Type

export const Payload = Schema.Struct({
  format: Schema.Literal(1),
  release: Schema.NonEmptyString,
  base: Schema.NonEmptyString,
  connectors: Schema.Array(Entry)
})
export type Payload = typeof Payload.Type

export const Envelope = Schema.Struct({
  keyId: Schema.NonEmptyString,
  payload: Schema.String,
  signature: Schema.String
})

export const TrustedKey = Schema.Struct({ id: Schema.NonEmptyString, publicKey: Schema.NonEmptyString })
export type TrustedKey = typeof TrustedKey.Type

export const signedContext = "exangelos official connectors v1\n"
export const maxBytes = 256 * 1024

const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex")

const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(Envelope))
const decodePayload = Schema.decodeUnknownOption(Schema.fromJsonString(Payload))

const publicKeyOf = (key: TrustedKey): Option.Option<Crypto.KeyObject> => {
  const raw = Buffer.from(key.publicKey, "base64")
  if (raw.length !== 32) return Option.none()
  try {
    return Option.some(Crypto.createPublicKey({ key: Buffer.concat([spkiPrefix, raw]), format: "der", type: "spki" }))
  } catch {
    return Option.none()
  }
}

const hasHttpsBase = (payload: Payload) => URL.canParse(payload.base) && new URL(payload.base).protocol === "https:"

const hasUniqueNames = (payload: Payload) =>
  new Set(payload.connectors.map((entry) => entry.name)).size === payload.connectors.length

export const open = (text: string, keys: ReadonlyArray<TrustedKey>): Effect.Effect<Payload, string> =>
  Effect.gen(function*() {
    if (Buffer.byteLength(text) > maxBytes) return yield* Effect.fail("the signed list is larger than expected")
    const envelope = yield* Option.match(decodeEnvelope(text), {
      onNone: () => Effect.fail("the signed list is not readable"),
      onSome: Effect.succeed
    })
    const key = keys.find((candidate) => candidate.id === envelope.keyId)
    if (key === undefined) return yield* Effect.fail(`the signed list names key ${envelope.keyId}, which this build does not trust`)
    const publicKey = yield* Option.match(publicKeyOf(key), {
      onNone: () => Effect.fail(`the trusted key ${key.id} is not a valid Ed25519 public key`),
      onSome: Effect.succeed
    })
    const signature = Buffer.from(envelope.signature, "base64")
    const message = Buffer.from(signedContext + envelope.payload, "utf8")
    const genuine = signature.length === 64 && Crypto.verify(null, message, publicKey, signature)
    if (!genuine) return yield* Effect.fail("the signature of the signed list does not verify")
    const payload = yield* Option.match(decodePayload(envelope.payload), {
      onNone: () => Effect.fail("the signed list holds no valid list of connectors"),
      onSome: Effect.succeed
    })
    if (!hasHttpsBase(payload)) return yield* Effect.fail("the signed list names a download address that is not https")
    if (!hasUniqueNames(payload)) return yield* Effect.fail("the signed list names a connector twice")
    return payload
  })

export const openUnsigned = (text: string): Effect.Effect<Payload, string> =>
  Effect.gen(function*() {
    if (Buffer.byteLength(text) > maxBytes) return yield* Effect.fail("the list is larger than expected")
    const envelope = decodeEnvelope(text)
    const body = Option.isSome(envelope) ? envelope.value.payload : text
    return yield* Option.match(decodePayload(body), {
      onNone: () => Effect.fail("the list holds no valid list of connectors"),
      onSome: Effect.succeed
    })
  })
