// The daemon built from this tree, started on the on-disk state a released daemon left behind.
//
// Opt-in: skipped unless EXANGELOS_E2E_PREVIOUS_BINARY names a released exangelos binary (a darwin or linux build
// extracted from a release archive). Run it with
//
//   EXANGELOS_E2E_PREVIOUS_BINARY=/path/to/exangelos pnpm --filter @exangelos/cli e2e -- upgrade
//
// The previous daemon fetches its connectors from its own release on github.com, so that half needs the network.
// This tree's daemon talks only to a local HTTPS release server, as binary.test.ts does. Everything runs under a
// throwaway EXANGELOS_HOME and a fake service manager; no real home, service or connector is touched.
import { generateKeyPairSync } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const repo = join(import.meta.dirname, "../../..")
const previous = process.env.EXANGELOS_E2E_PREVIOUS_BINARY === undefined ? undefined : resolve(process.env.EXANGELOS_E2E_PREVIOUS_BINARY)

let root: string
let home: string
let exangelos: string
let release: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined
let daemon: Bun.Subprocess | undefined
let payload: { connectors: Array<{ name: string; version: string; digest: string; file: string }> } & Record<string, unknown>
let privateKey: string
let keys: string

const hostVariable = /^(T3CODE_|CLAUDE_CODE_|CLAUDECODE|CODEX_|XDG_)/

// The previous daemon must reach github.com; this tree's daemon reaches only the local release server.
const env = (local: boolean) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !hostVariable.test(name))),
  EXANGELOS_HOME: home,
  HOME: join(root, "user"),
  PATH: `${join(root, "fake-bin")}:${process.env.PATH}`,
  ...(local
    ? { NODE_EXTRA_CA_CERTS: join(root, "tls", "cert.pem"), HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1" }
    : {})
})

const run = (binary: string, local: boolean, ...args: Array<string>) => {
  const result = Bun.spawnSync([binary, ...args], { cwd: root, env: env(local), stdout: "pipe", stderr: "pipe", timeout: 15_000 })
  return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

const json = (binary: string, local: boolean, ...args: Array<string>) => {
  const result = run(binary, local, "--json", ...args)
  if (result.status !== 0) throw new Error(`${args.join(" ")} failed: ${result.stdout}${result.stderr}`)
  return JSON.parse(result.stdout)
}

const eventually = async <A>(check: () => A | Promise<A>, limit = 30_000): Promise<A> => {
  const deadline = Date.now() + limit
  for (;;) {
    try {
      return await check()
    } catch (error) {
      if (Date.now() > deadline) throw error
      await Bun.sleep(250)
    }
  }
}

const startDaemon = async (binary: string, local: boolean) => {
  daemon = Bun.spawn([binary, "daemon"], { env: env(local), stdout: "pipe", stderr: "pipe" })
  await eventually(() => json(binary, local, "connectors"))
}

const stopDaemon = async () => {
  const child = daemon
  if (child === undefined) return
  child.kill("SIGTERM")
  const exited = await Promise.race([child.exited.then(() => true), Bun.sleep(10_000).then(() => false)])
  if (!exited) {
    child.kill("SIGKILL")
    await child.exited
  }
  daemon = undefined
  expect(exited, "the daemon stops on SIGTERM").toBe(true)
}

const signList = async () => {
  const list = join(root, "signing", "list.json")
  await writeFile(list, `${JSON.stringify(payload, null, 2)}\n`)
  const signed = Bun.spawnSync(["node", join(repo, ".github/scripts/sign-official-connectors.mjs"), list, keys, join(root, "release", "official-connectors.json")], {
    env: { ...process.env, OFFICIAL_CONNECTORS_SIGNING_KEY: privateKey },
    stdout: "pipe",
    stderr: "pipe"
  })
  if (signed.exitCode !== 0) throw new Error(signed.stderr.toString())
}

// Publishes the next patch version of a listed connector, as binary.test.ts does.
const publishNext = async (name: string) => {
  const entry = payload.connectors.find((connector) => connector.name === name)!
  const [major, minor, patch] = entry.version.split(".").map(Number)
  const next = `${major}.${minor}.${patch! + 1}`
  const unpacked = join(root, "next", `${name}-${next}`)
  await mkdir(unpacked, { recursive: true })
  expect(Bun.spawnSync(["tar", "-xzf", join(root, "release", entry.file), "-C", unpacked]).exitCode).toBe(0)
  const manifest = JSON.parse(await readFile(join(unpacked, "connector.json"), "utf8")) as Record<string, unknown>
  await writeFile(join(unpacked, "connector.json"), JSON.stringify({ ...manifest, version: next }, null, 2))
  const file = `${name}-${next}.tar.gz`
  expect(Bun.spawnSync(["tar", "-czf", join(root, "release", file), "-C", unpacked, "."]).exitCode).toBe(0)
  const measured = Bun.spawnSync(["bun", "apps/cli/e2e/digest.ts", join(root, "release", file)], { cwd: repo, stdout: "pipe", stderr: "pipe" })
  if (measured.exitCode !== 0) throw new Error(measured.stderr.toString())
  payload = { ...payload, connectors: payload.connectors.map((connector) => connector.name === name ? { ...connector, version: next, digest: measured.stdout.toString().trim(), file } : connector) }
  await signList()
  return next
}

const build = (...args: Array<string>) => {
  const result = Bun.spawnSync(["bun", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
}

// Anything that would manage a service, a keychain or the user's notifications only logs its call and fails.
const installFakes = async () => {
  await mkdir(join(root, "fake-bin"))
  for (const name of ["launchctl", "systemctl", "security", "secret-tool", "osascript", "notify-send", "t3"]) {
    const path = join(root, "fake-bin", name)
    await writeFile(path, `#!/bin/sh\necho "${name} $*" >> ${JSON.stringify(join(root, "fake-calls.log"))}\nexit 1\n`)
    await chmod(path, 0o755)
  }
}

const serveRelease = async (directory: string) => {
  const tls = join(root, "tls")
  await mkdir(tls)
  const certificate = Bun.spawnSync([
    "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", join(tls, "key.pem"), "-out", join(tls, "cert.pem")
  ], { stdout: "ignore", stderr: "pipe" })
  if (certificate.exitCode !== 0) throw new Error(certificate.stderr.toString())
  const server = `
    const [directory, tls] = process.argv.slice(1)
    const served = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert: Bun.file(tls + "/cert.pem"), key: Bun.file(tls + "/key.pem") },
      fetch: async (request) => {
        const file = Bun.file(directory + new URL(request.url).pathname)
        return (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 })
      }
    })
    console.log(served.port)
  `
  release = Bun.spawn(["bun", "-e", server, directory, tls], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const { value } = await release.stdout.getReader().read()
  return Number(new TextDecoder().decode(value).trim())
}

describe.skipIf(previous === undefined)("this tree's daemon on the state of a released daemon", () => {
  beforeAll(async () => {
    root = await realpath(await mkdtemp("/tmp/xng-"))
    home = join(root, "h")
    exangelos = join(root, "bin", "exangelos")
    const releaseDirectory = join(root, "release")
    build("packaging/src/cli/build-connectors.ts", "--out", releaseDirectory)
    const official = JSON.parse(await readFile(join(releaseDirectory, "official-connectors.json"), "utf8")) as typeof payload
    const port = await serveRelease(releaseDirectory)
    const pair = generateKeyPairSync("ed25519")
    privateKey = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    const trusted = [{ id: "upgrade-e2e", publicKey: pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64") }]
    keys = join(root, "signing", "keys.json")
    await mkdir(join(root, "signing"))
    await writeFile(keys, JSON.stringify(trusted))
    payload = { ...official, base: `https://127.0.0.1:${port}` }
    await signList()
    build(
      "apps/cli/build.ts",
      "--version",
      "99.0.0-upgrade-e2e",
      "--release-url",
      `https://127.0.0.1:${port}`,
      "--official-connectors",
      JSON.stringify(official.connectors.map(({ name, version, digest }) => ({ name, version, digest }))),
      "--official-list-url",
      `https://127.0.0.1:${port}/official-connectors.json`,
      "--official-keys",
      JSON.stringify(trusted),
      "--outfile",
      exangelos
    )
    await installFakes()
    await mkdir(join(root, "drops"))
  }, 300_000)

  afterAll(async () => {
    if (daemon !== undefined) {
      daemon.kill("SIGKILL")
      await daemon.exited
    }
    if (release !== undefined) {
      release.kill("SIGTERM")
      await release.exited
    }
    // Nothing else exists when the temporary directory could not be made.
    if (root === undefined) return
    Bun.spawnSync(["pkill", "-f", join(home, "connectors")])
    await rm(root, { recursive: true, force: true })
  })

  it("keeps the subscription, its cursor, its events and the connector record, continues the numbering and then updates", async () => {
    const drops = join(root, "drops")
    type Listed = { id: string; connector: string; parameters: unknown; intent: string; createdAt: string; expiresAt: string; state: { _tag: string }; lastNumber: number; ackedThrough: number }
    // The connector's own cursor advances with every scan, so compare what the daemon keeps for the subscription.
    const kept = ({ id, connector, parameters, intent, createdAt, expiresAt, state, lastNumber, ackedThrough }: Listed) =>
      ({ id, connector, parameters, intent, createdAt, expiresAt, state, lastNumber, ackedThrough })
    type Stored = { number: number; id: string; payload: { path: string } }

    await startDaemon(previous!, false)
    const subscribed = run(previous!, false, "--json", "subscribe", "file-watch", join(drops, "*.txt"), "--intent", "Survive an upgrade", "--pull-only")
    expect(subscribed.status, subscribed.stdout + subscribed.stderr).toBe(0)
    const { id } = JSON.parse(subscribed.stdout) as { id: string }
    const events = (binary: string, local: boolean, count: number, limit = 30_000) =>
      eventually(() => {
        const read = json(binary, local, "events", id) as Array<Stored>
        expect(read.length).toBeGreaterThanOrEqual(count)
        return read
      }, limit)
    // Waits until the event for this file is stored, so a replayed event cannot stand in for it.
    const arrived = (binary: string, local: boolean, name: string) =>
      eventually(() => {
        const read = json(binary, local, "events", id) as Array<Stored>
        expect(read.some((event) => event.payload.path.endsWith(`/${name}`))).toBe(true)
        return read
      })
    const numbered = (read: Array<Stored>) => read.map((event) => event.number)
    const range = (length: number) => Array.from({ length }, (_, index) => index + 1)
    // A file written before the connector's first scan is not an arrival, so write again if nothing came.
    await writeFile(join(drops, "one.txt"), "one")
    if (!(await events(previous!, false, 1, 5_000).then(() => true, () => false))) await writeFile(join(drops, "one.txt"), "one again")
    await events(previous!, false, 1)
    await writeFile(join(drops, "two.txt"), "two")
    const stored = await events(previous!, false, 2)
    const count = stored.length
    expect(run(previous!, false, "ack", id, "--through", "1").status).toBe(0)
    const listedBefore = (json(previous!, false, "list") as Array<Listed>).find((subscription) => subscription.id === id)!
    expect(listedBefore).toMatchObject({ lastNumber: count, ackedThrough: 1, state: { _tag: "Active" } })
    const recordBefore = (json(previous!, false, "connectors") as Array<{ name: string; version: string; trust: string }>).find((connector) => connector.name === "file-watch")!
    expect(recordBefore).toMatchObject({ trust: "enabled", origin: { _tag: "Official" } })
    await stopDaemon()

    await startDaemon(exangelos, true)
    const listedAfter = (json(exangelos, true, "list") as Array<Listed>).find((subscription) => subscription.id === id)!
    expect(kept(listedAfter)).toEqual(kept(listedBefore))
    expect((json(exangelos, true, "events", id) as Array<Stored>).map(({ number, id }) => [number, id])).toEqual(stored.map(({ number, id }) => [number, id]))
    const recordAfter = (json(exangelos, true, "connectors") as Array<{ name: string; version: string; trust: string }>).find((connector) => connector.name === "file-watch")!
    expect(recordAfter).toMatchObject({ version: recordBefore.version, trust: "enabled", origin: { _tag: "Official" } })

    await writeFile(join(drops, "three.txt"), "three")
    const continued = await arrived(exangelos, true, "three.txt")
    expect(continued.slice(0, count).map(({ number, id }) => [number, id])).toEqual(stored.map(({ number, id }) => [number, id]))
    expect(numbered(continued)).toEqual(range(count + 1))
    expect(continued.at(-1)!.payload.path.endsWith("/three.txt")).toBe(true)

    const next = await publishNext("file-watch")
    const updated = run(exangelos, true, "connector", "update")
    expect(updated.status, updated.stdout + updated.stderr).toBe(0)
    expect(updated.stdout.trim()).toBe(`file-watch ${recordAfter.version} -> ${next}`)
    expect((json(exangelos, true, "connectors") as Array<{ name: string; version: string }>).find((connector) => connector.name === "file-watch")!.version).toBe(next)
    await writeFile(join(drops, "four.txt"), "four")
    const final = await arrived(exangelos, true, "four.txt")
    expect(final.slice(0, count + 1).map(({ number, id }) => [number, id])).toEqual(continued.map(({ number, id }) => [number, id]))
    expect(numbered(final)).toEqual(range(count + 2))
    expect(final.at(-1)!.payload.path.endsWith("/four.txt")).toBe(true)
    expect((json(exangelos, true, "list") as Array<Listed>).find((subscription) => subscription.id === id)).toMatchObject({ state: { _tag: "Active" }, ackedThrough: 1 })
    await stopDaemon()
  }, 180_000)
})
