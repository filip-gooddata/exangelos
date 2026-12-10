#!/usr/bin/env node
// Signs the list of official connectors with the Ed25519 key in OFFICIAL_CONNECTORS_SIGNING_KEY (a PKCS#8 PEM) and
// writes the envelope the daemon reads: { keyId, payload, signature }, where payload is the list file's exact text.
// The key id is the entry of the committed public key list that the secret is the private half of, and the script
// refuses to sign when no entry is, then checks its own output against that entry. It uses only Node's own modules,
// so the job that holds the key installs nothing.
//
// Usage: sign-official-connectors.mjs <list-file> <keys-file> <out-file>
import { createPrivateKey, createPublicKey, verify, sign } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"

const context = "exangelos official connectors v1\n"
const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex")

const fail = (message) => {
  console.error(`sign-official-connectors: ${message}`)
  process.exit(1)
}

const [listFile, keysFile, outFile] = process.argv.slice(2)
if (outFile === undefined) fail("usage: sign-official-connectors.mjs <list-file> <keys-file> <out-file>")

const pem = process.env.OFFICIAL_CONNECTORS_SIGNING_KEY
if (pem === undefined || pem.trim() === "") fail("OFFICIAL_CONNECTORS_SIGNING_KEY is not set")

const keys = JSON.parse(readFileSync(keysFile, "utf8"))
if (!Array.isArray(keys) || keys.length === 0) fail(`${keysFile} lists no public key`)

const payload = readFileSync(listFile, "utf8")
const parsed = JSON.parse(payload)
if (parsed.format !== 1 || !Array.isArray(parsed.connectors) || parsed.connectors.length === 0) fail(`${listFile} is not a list of connectors`)

const privateKey = createPrivateKey(pem)
const publicRaw = createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32)
const trusted = keys.find((key) => key.publicKey === publicRaw.toString("base64"))
if (trusted === undefined) fail(`the signing key is not the private half of any public key in ${keysFile}`)

const signature = sign(null, Buffer.from(context + payload, "utf8"), privateKey).toString("base64")
const publicKey = createPublicKey({ key: Buffer.concat([spkiPrefix, Buffer.from(trusted.publicKey, "base64")]), format: "der", type: "spki" })
if (!verify(null, Buffer.from(context + payload, "utf8"), publicKey, Buffer.from(signature, "base64"))) fail("the signature does not verify")

writeFileSync(outFile, `${JSON.stringify({ keyId: trusted.id, payload, signature })}\n`)
console.log(`Signed ${listFile} as key ${trusted.id}`)
