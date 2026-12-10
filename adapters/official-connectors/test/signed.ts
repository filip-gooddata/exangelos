import * as Crypto from "node:crypto"
import * as Catalog from "../src/Catalog.ts"

const pair = Crypto.generateKeyPairSync("ed25519")
const raw = pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32)
export const trusted: Catalog.TrustedKey = { id: "test-1", publicKey: raw.toString("base64") }

export const envelope = (text: string, keyId = trusted.id, key: Crypto.KeyObject = pair.privateKey) =>
  JSON.stringify({
    keyId,
    payload: text,
    signature: Crypto.sign(null, Buffer.from(Catalog.signedContext + text, "utf8"), key).toString("base64")
  })
