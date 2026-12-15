import * as Fs from "node:fs"
import * as Os from "node:os"
import * as Path from "node:path"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { Settings } from "@exangelos/domain"
import { callOf, run } from "./harness.ts"

const stored: { current: Settings.Settings } = { current: Settings.initial }

const handlers = {
  GetSettings: () => Effect.succeed(stored.current),
  SetSettings: ({ settings }: { readonly settings: Settings.Settings }) => Effect.sync(() => (stored.current = settings))
}

const home = Fs.mkdtempSync(Path.join(Os.tmpdir(), "exangelos-cli-local-api-"))
const previous = process.env.EXANGELOS_HOME

beforeAll(() => {
  process.env.EXANGELOS_HOME = home
})

afterEach(() => {
  stored.current = Settings.initial
})

afterAll(() => {
  Fs.rmSync(home, { recursive: true, force: true })
  if (previous === undefined) delete process.env.EXANGELOS_HOME
  else process.env.EXANGELOS_HOME = previous
})

describe("local API settings", () => {
  it("sets the port and the allowed origins, and takes them off again", async () => {
    const set = await run(["settings", "set", "localApiPort=8123", "localApiOrigins=http://localhost:3000, t3code://app"], { handlers })
    expect(set.exit._tag).toBe("Success")
    expect(callOf(set, "SetSettings")?.payload).toMatchObject({
      settings: { localApiPort: 8123, localApiOrigins: ["http://localhost:3000", "t3code://app"] }
    })
    expect(set.stdout).toContain("localApiPort:")
    expect(set.stdout).toContain("http://localhost:3000, t3code://app")

    const off = await run(["settings", "set", "localApiPort=off", "localApiOrigins=default"], { handlers })
    expect(off.exit._tag).toBe("Success")
    expect(stored.current).not.toHaveProperty("localApiPort")
    expect(stored.current).not.toHaveProperty("localApiOrigins")
    expect(off.stdout).not.toContain("localApi")
  })

  it("refuses a port out of range, an origin with a path or a bad authority, and the options under another key", async () => {
    for (
      const value of [
        "localApiOrigins=http://[:::]",
        "localApiOrigins=http://999.1.1.1",
        "localApiPort=70000",
        "localApiPort=abc",
        "localApiOrigins=http://localhost:5173/app",
        "localApiOrigins=*",
        "localApiOrigins=http://localhost:65536"
      ]
    ) {
      const result = await run(["settings", "set", value], { handlers })
      expect(result.exit._tag).toBe("Failure")
      expect(result.stderr).toContain("A value does not fit its setting")
    }
    for (const value of ["limits.localApiPort=8123", "limits.localApiOrigins=default"]) {
      const result = await run(["settings", "set", value], { handlers })
      expect(result.exit._tag).toBe("Failure")
      expect(result.stderr).toContain("There is no setting")
    }
    expect(stored.current).toEqual(Settings.initial)
  })

  it("shows the address, origins and token only when asked, and says when the API is off", async () => {
    const off = await run(["settings", "local-api"], { handlers })
    expect(off.stdout).toContain("settings set localApiPort=<port>")

    stored.current = { ...Settings.initial, localApiPort: 8123 }
    const token = Buffer.alloc(32, 7).toString("base64url")
    const shown = await run(["settings", "local-api"], { handlers, localApiToken: token })
    expect(shown.stdout).toContain("http://127.0.0.1:8123")
    expect(shown.stdout).toContain(token)
    expect(shown.stdout).toContain("t3code://app, http://localhost:5173")
    const json = await run(["settings", "local-api", "--json"], { handlers, localApiToken: token })
    expect(JSON.parse(json.stdout)).toEqual({
      enabled: true,
      url: "http://127.0.0.1:8123",
      origins: ["t3code://app", "http://localhost:5173"],
      token
    })
    const listing = await run(["settings"], { handlers })
    expect(listing.stdout).not.toContain(token)
  })

  it("turns controls on and off, and shows the control token only with --control", async () => {
    const on = await run(["settings", "set", "localApiPort=8123", "localApiControl=true"], { handlers })
    expect(on.exit._tag).toBe("Success")
    expect(stored.current).toMatchObject({ localApiPort: 8123, localApiControl: true })
    expect(on.stdout).toContain("localApiControlOrigins:")

    const token = Buffer.alloc(32, 7).toString("base64url")
    const control = Buffer.alloc(32, 9).toString("base64url")
    const tokens = { handlers, localApiToken: token, localApiControlToken: control }
    const read = await run(["settings", "local-api", "--json"], tokens)
    expect(JSON.parse(read.stdout)).toEqual({
      enabled: true,
      url: "http://127.0.0.1:8123",
      origins: ["t3code://app", "http://localhost:5173"],
      token
    })
    const shown = await run(["settings", "local-api", "--control", "--json"], tokens)
    expect(JSON.parse(shown.stdout)).toEqual({
      enabled: true,
      url: "http://127.0.0.1:8123",
      controlEnabled: true,
      controlOrigins: ["t3code://app"],
      controlToken: control
    })
    expect((await run(["settings", "local-api", "--control"], tokens)).stdout).not.toContain(token)

    const off = await run(["settings", "set", "localApiControl=off"], { handlers })
    expect(off.exit._tag).toBe("Success")
    expect(stored.current).not.toHaveProperty("localApiControl")
    const offShown = await run(["settings", "local-api", "--control"], tokens)
    expect(offShown.stdout).toContain("settings set localApiControl=true")
    expect(offShown.stdout).not.toContain(control)
    expect((await run(["settings", "set", "localApiControl=maybe"], { handlers })).exit._tag).toBe("Failure")
  })
})
