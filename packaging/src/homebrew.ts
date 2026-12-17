import { binaryArchiveName, type ChecksumLine, findTarget } from "./release-files.ts"

export interface HomebrewRelease {
  readonly version: string
  readonly baseUrl: string
  readonly checksums: ReadonlyArray<ChecksumLine>
}

const description = "Daemon with which agents subscribe to events from external sources"
export const homepage = "https://github.com/filip-gooddata/exangelos"

const sha256Of = (release: HomebrewRelease, file: string): string => {
  const line = release.checksums.find((entry) => entry.file === file)
  if (line === undefined) throw new Error(`SHA256SUMS has no line for ${file}`)
  return line.sha256
}

const binaryResource = (release: HomebrewRelease, platform: string, indent: string): string => {
  const file = binaryArchiveName(release.version, findTarget(platform))
  return `${indent}url "${release.baseUrl}/${file}"\n${indent}sha256 "${sha256Of(release, file)}"\n`
}

export const renderFormula = (release: HomebrewRelease): string => `class Exangelos < Formula
  desc "${description}"
  homepage "${homepage}"
  version "${release.version}"
  license "MIT"

  on_macos do
    on_arm do
${binaryResource(release, "darwin-arm64", "      ")}    end
    on_intel do
${binaryResource(release, "darwin-x64", "      ")}    end
  end

  on_linux do
    on_arm do
${binaryResource(release, "linux-arm64", "      ")}    end
    on_intel do
${binaryResource(release, "linux-x64", "      ")}    end
  end

  def install
    bin.install "exangelos"
    bin.install_symlink "exangelos" => "xng"
  end

  def caveats
    <<~EOS
      To teach Claude Code and Codex to use Exangelos, run:
        exangelos skill install
      Rerun it after each upgrade to update the skill.

      Upgrade the daemon and the tray app together, so both run the same
      version:
        brew upgrade exangelos exangelos-app
      Without the tray app, run brew upgrade exangelos.

      brew upgrade does not restart the running daemon. Restart it after each
      upgrade so it runs the new version:
        brew services restart exangelos
    EOS
  end

  service do
    name macos: "exangelos.daemon", linux: "exangelos.daemon"
    run [opt_bin/"exangelos", "daemon"]
    keep_alive true
    process_type :interactive
    environment_variables PATH: std_service_path_env
  end

  test do
    assert_equal "exangelos #{version}", shell_output("#{bin}/exangelos --version").strip
    assert_equal "exangelos #{version}", shell_output("#{bin}/xng --version").strip
  end
end
`

export const trayImageName = (version: string, arch: "aarch64" | "x64"): string => `Exangelos_${version}_${arch}.dmg`

export const renderCask = (release: HomebrewRelease): string => {
  const arm = release.checksums.find((line) => line.file === trayImageName(release.version, "aarch64"))
  const intel = release.checksums.find((line) => line.file === trayImageName(release.version, "x64"))
  const sha256 =
    arm !== undefined && intel !== undefined ? `sha256 arm:   "${arm.sha256}",\n         intel: "${intel.sha256}"` : "sha256 :no_check"
  return `cask "exangelos-app" do
  arch arm: "aarch64", intel: "x64"

  version "${release.version}"
  ${sha256}

  url "${release.baseUrl}/Exangelos_#{version}_#{arch}.dmg"
  name "Exangelos"
  desc "${description}"
  homepage "${homepage}"

  depends_on formula: "filip-gooddata/exangelos/exangelos"

  app "Exangelos.app"

  caveats <<~EOS
    Exangelos.app is the menu bar tray. It uses the exangelos binary from the
    exangelos formula, which this cask installs.

    The app is signed but not notarized, so macOS blocks its first open.
    Allow it under System Settings > Privacy & Security > Open Anyway.
  EOS
end
`
}
