import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { packagingDirectory, repositoryDirectory } from "../src/release.ts"

const workflowsDirectory = join(repositoryDirectory, ".github", "workflows")

const loadWorkflow = <A>(file: string): A =>
  JSON.parse(
    execFileSync("ruby", ["-ryaml", "-rjson", "-e", "puts YAML.load_file(ARGV[0]).to_json", join(workflowsDirectory, file)], {
      encoding: "utf8"
    })
  )

interface Job {
  readonly environment?: string
  readonly env?: Record<string, string>
  readonly steps: ReadonlyArray<Step>
}

interface BuildWorkflow {
  readonly env: Record<string, string>
  readonly jobs: Record<string, Job> & { readonly binaries: Job }
}

interface Step {
  readonly name?: string
  readonly if?: string
  readonly uses?: string
  readonly run?: string
  readonly with?: Record<string, string>
  readonly env?: Record<string, string>
}

interface ReleaseWorkflow {
  readonly jobs: {
    readonly build: { readonly uses: string; readonly with: Record<string, string | boolean> }
    readonly "publish-tap": { readonly needs: ReadonlyArray<string>; readonly if: string; readonly steps: ReadonlyArray<Step> }
  }
}

const buildRunSteps = (): ReadonlyArray<string> =>
  loadWorkflow<BuildWorkflow>("build-release.yml").jobs.binaries.steps.flatMap((step) => (step.run === undefined ? [] : [step.run]))

describe("release workflow", () => {
  it("builds with the install and the packaging scripts a local run uses", () => {
    const scripts = (JSON.parse(readFileSync(join(packagingDirectory, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts
    const pnpmSteps = buildRunSteps().filter((step) => step.startsWith("pnpm "))
    expect(pnpmSteps[0]).toBe("pnpm install --frozen-lockfile")
    for (const step of pnpmSteps.slice(1)) {
      const match = /^pnpm --filter @exangelos\/packaging run (\S+)(?: .*)?$/.exec(step)
      expect(match, step).not.toBeNull()
      expect(Object.keys(scripts)).toContain(match![1])
    }
  })

  it("builds the computed version and points it at the download address of that version's release", () => {
    const build = loadWorkflow<ReleaseWorkflow>("release.yml").jobs.build
    expect(build.uses).toBe("./.github/workflows/build-release.yml")
    expect(build.with.version).toBe("${{ needs.version.outputs.version }}")
    expect(loadWorkflow<BuildWorkflow>("build-release.yml").env.VERSION).toBe("${{ inputs.version }}")
    expect(buildRunSteps()).toContain(
      'pnpm --filter @exangelos/packaging run build:release --version "$VERSION" --release-url "https://github.com/$GITHUB_REPOSITORY/releases/download/v$VERSION" --list-url "https://github.com/$GITHUB_REPOSITORY/releases/latest/download/official-connectors.json"'
    )
  })

  it("renders the formula and the cask from the published release and pushes them to the tap, also when HEAD is already released", () => {
    const publish = loadWorkflow<ReleaseWorkflow>("release.yml").jobs["publish-tap"]
    expect(publish.needs).toEqual(["version", "release"])
    expect(publish.if).toBe(
      "${{ !cancelled() && needs.version.result == 'success' && needs.version.outputs.tag != '' && (needs.release.result == 'success' || needs.version.outputs.skip == 'true') }}"
    )
    const runs = publish.steps.flatMap((step) => (step.run === undefined ? [] : [step.run]))
    expect(runs.join("\n")).toContain('gh release download "$TAG" --repo "$GITHUB_REPOSITORY" --pattern SHA256SUMS')
    expect(runs.join("\n")).toContain("pnpm --filter @exangelos/packaging run render:homebrew")
    const push = publish.steps.find((step) => step.run?.includes("publish-homebrew-tap.sh"))
    expect(push?.run).toBe('.github/scripts/publish-homebrew-tap.sh "$RUNNER_TEMP/homebrew-tap" "$VERSION"')
    expect(push?.env?.HOMEBREW_TAP_DEPLOY_KEY).toBe("${{ secrets.HOMEBREW_TAP_DEPLOY_KEY }}")
  })

  it("signs only the macOS tray app and macOS binaries, only in release builds, from the release environment, with the certificate in one step", () => {
    const build = loadWorkflow<ReleaseWorkflow & { jobs: { build: { secrets: Record<string, string> } } }>("release.yml").jobs.build
    expect(build.with.sign).toBe(true)
    expect(build.secrets).toEqual({
      APPLE_CERTIFICATE: "${{ secrets.APPLE_CERTIFICATE }}",
      APPLE_CERTIFICATE_PASSWORD: "${{ secrets.APPLE_CERTIFICATE_PASSWORD }}",
      APPLE_SIGNING_IDENTITY: "${{ secrets.APPLE_SIGNING_IDENTITY }}",
      OFFICIAL_CONNECTORS_SIGNING_KEY: "${{ secrets.OFFICIAL_CONNECTORS_SIGNING_KEY }}"
    })
    expect(loadWorkflow<{ jobs: { build: { with: Record<string, unknown> } } }>("release-check.yml").jobs.build.with.sign).toBeUndefined()
    const jobs = loadWorkflow<BuildWorkflow>("build-release.yml").jobs
    const signing = ["tray-macos", "sign-binaries"]
    for (const name of signing) {
      const job = jobs[name]!
      expect(job.environment, name).toBe("${{ inputs.sign && 'release' || '' }}")
      const certificateSteps = job.steps.filter((step) => JSON.stringify(step).includes("secrets.APPLE_CERTIFICATE"))
      expect(certificateSteps.map((step) => step.if), name).toEqual(["inputs.sign"])
      expect(job.steps.find((step) => step.run?.includes("security delete-keychain"))?.if, name).toBe("always() && inputs.sign")
    }
    for (const [name, job] of Object.entries(jobs).filter(([name]) => !signing.includes(name))) {
      expect(job.environment, name).toBeUndefined()
      expect(JSON.stringify(job), name).not.toContain("secrets.APPLE")
    }
  })

  it("signs the list of official connectors only in the sign-binaries job, only with `sign`, and rewrites its checksum", () => {
    const release = loadWorkflow<ReleaseWorkflow & { jobs: { build: { secrets: Record<string, string> } } }>("release.yml").jobs.build
    expect(release.secrets.OFFICIAL_CONNECTORS_SIGNING_KEY).toBe("${{ secrets.OFFICIAL_CONNECTORS_SIGNING_KEY }}")
    expect(loadWorkflow<{ jobs: { build: { secrets?: unknown } } }>("release-check.yml").jobs.build.secrets).toBeUndefined()
    const workflow = loadWorkflow<BuildWorkflow & { true: { workflow_call: { secrets: Record<string, { required: boolean }> } } }>("build-release.yml")
    expect(workflow.true.workflow_call.secrets.OFFICIAL_CONNECTORS_SIGNING_KEY).toEqual({ required: false })
    const jobs = workflow.jobs
    const holders = Object.entries(jobs).filter(([, job]) => JSON.stringify(job).includes("OFFICIAL_CONNECTORS_SIGNING_KEY"))
    expect(holders.map(([name]) => name)).toEqual(["sign-binaries"])
    const job = jobs["sign-binaries"]!
    const keySteps = job.steps.filter((step) => JSON.stringify(step).includes("OFFICIAL_CONNECTORS_SIGNING_KEY"))
    expect(keySteps).toHaveLength(1)
    const [signing] = keySteps
    expect(signing?.if).toBe("inputs.sign")
    expect(signing?.env).toEqual({ OFFICIAL_CONNECTORS_SIGNING_KEY: "${{ secrets.OFFICIAL_CONNECTORS_SIGNING_KEY }}" })
    expect(signing?.run).toBe(
      'node .github/scripts/sign-official-connectors.mjs release/official-connectors.json packaging/official-connector-keys.json "$RUNNER_TEMP/official-connectors.signed.json"'
    )
    expect(job.env).toBeUndefined()
    const index = job.steps.indexOf(signing!)
    expect(job.steps[index - 1]).toMatchObject({ uses: "actions/setup-node@v5", if: "inputs.sign", with: { "node-version": 24 } })
    const replacing = job.steps[index + 1]
    expect(replacing?.if).toBe("inputs.sign")
    expect(replacing?.run).toContain('mv "$RUNNER_TEMP/official-connectors.signed.json" release/official-connectors.json')
    expect(replacing?.run).toContain("release/SHA256SUMS")
    expect(replacing?.env).toBeUndefined()
    const after = (prefix: string) => job.steps.findIndex((step) => step.name?.startsWith(prefix))
    expect(index + 1).toBeLessThan(after("Import the Developer ID certificate"))
    expect(index + 1).toBeLessThan(after("Sign, verify and run"))
    expect(index + 1).toBeLessThan(job.steps.findIndex((step) => step.uses?.startsWith("actions/upload-artifact")))
  })

  it("checks that no binary or connector archive carries a signing identity, and that the app holds no core", () => {
    const jobs = loadWorkflow<BuildWorkflow>("build-release.yml").jobs
    expect(jobs.binaries.steps.map((step) => step.run).join("\n")).toContain(
      ".github/scripts/check-no-developer-id.sh packaging/dist/release/*.tar.gz packaging/dist/release/binaries"
    )
    expect(jobs.binaries.steps.map((step) => step.run).join("\n")).toContain(
      ".github/scripts/check-no-developer-id.sh --adhoc packaging/dist/release/binaries/darwin-*/exangelos"
    )
    const tray = jobs["tray-macos"]!
    const trayRuns = tray.steps.map((step) => step.run ?? "").join("\n")
    expect(trayRuns).toContain("--bundles app --config")
    expect(trayRuns).not.toContain("dmg --config")
    expect(trayRuns).toContain('.github/scripts/check-no-developer-id.sh "$DMG"')
    expect(JSON.stringify(tray)).not.toContain("externalBin")
    expect(JSON.stringify(tray)).not.toContain("release-binaries")
  })
})
