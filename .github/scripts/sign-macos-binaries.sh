#!/usr/bin/env bash
# Signs the exangelos binary in each macOS release archive with the fixed identifier dev.exangelos.cli, the hardened
# runtime and the entitlements Bun's JIT needs, packs it again and rewrites its line in SHA256SUMS. The identifier and the
# team stay the same across versions, so the designated requirement does too, and macOS carries a privacy grant, such as
# access to another app's data, over an upgrade. Every other file in the folder, and its SHA256SUMS line, stays as it was.
#
# With a Developer ID identity the signature gets a secure timestamp and must show that identity; with "-" it is ad hoc,
# which checks on pull requests that the binary runs under the hardened runtime. Each signed binary is verified, run and
# its designated requirement printed.
#
# Usage: sign-macos-binaries.sh <identity or -> <release folder>
set -euo pipefail

identity=$1
release=$2
identifier=dev.exangelos.cli
team=54C226MZF6
# Must hold for every release, so a certificate from another team cannot change the designated requirement.
requirement="identifier \"$identifier\" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and certificate leaf[subject.OU] = \"$team\""
entitlements=$(cd "$(dirname "$0")/../.." && pwd)/packaging/macos/cli.entitlements
version=$(sed -n 's/^.*  exangelos-\(.*\)-darwin-arm64\.tar\.gz$/\1/p' "$release/SHA256SUMS")
test -n "$version" || { echo "SHA256SUMS lists no darwin-arm64 archive" >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
(cd "$release" && shasum -a 256 -c SHA256SUMS)

timestamp=--timestamp
if [ "$identity" = - ]; then timestamp=--timestamp=none; fi

for arch in arm64 x64; do
  archive="exangelos-$version-darwin-$arch.tar.gz"
  unpacked="$work/$arch"
  mkdir "$unpacked"
  tar -xzf "$release/$archive" -C "$unpacked"
  test "$(ls -A "$unpacked")" = exangelos || { echo "$archive holds more than the exangelos binary" >&2; exit 1; }
  binary="$unpacked/exangelos"

  codesign --force --sign "$identity" --identifier "$identifier" --options runtime "$timestamp" \
    --entitlements "$entitlements" "$binary"

  codesign --verify --strict --verbose=2 "$binary"
  details=$(codesign -dvv "$binary" 2>&1)
  grep -E '^(Identifier|CodeDirectory|Signature|Timestamp|TeamIdentifier)=?' <<< "$details" || true
  grep -qxF "Identifier=$identifier" <<< "$details" || { echo "$archive: wrong identifier" >&2; exit 1; }
  grep -qE '^CodeDirectory .*flags=0x[0-9a-f]+\([^)]*runtime' <<< "$details" || { echo "$archive: no hardened runtime" >&2; exit 1; }
  if [ "$identity" != - ]; then
    grep -qxF "Authority=$identity" <<< "$details" || { echo "$archive: not signed by the expected identity" >&2; exit 1; }
    grep -q '^Timestamp=' <<< "$details" || { echo "$archive: no secure timestamp" >&2; exit 1; }
    codesign --verify --strict -R="$requirement" "$binary" ||
      { echo "$archive: does not satisfy the fixed Developer ID requirement for team $team" >&2; exit 1; }
  fi
  echo "Designated requirement of $archive:"
  codesign -d -r- "$binary" 2>&1 | grep -E '^(# )?designated'
  codesign -d --entitlements - "$binary" 2>&1 | grep -q allow-jit || { echo "$archive: entitlements missing" >&2; exit 1; }

  # The arm64 binary always runs here; the x64 one runs when the runner has Rosetta.
  if [ "$arch" = arm64 ]; then
    "$binary" --version | grep -qx "exangelos $version"
  elif arch -x86_64 /usr/bin/true 2> /dev/null; then
    arch -x86_64 "$binary" --version | grep -qx "exangelos $version"
  else
    echo "No Rosetta on this runner, so the x64 binary was signed and verified but not run"
  fi

  COPYFILE_DISABLE=1 tar --no-mac-metadata --no-xattrs --format=ustar -czf "$release/$archive" -C "$unpacked" -- exangelos
  sum=$(shasum -a 256 "$release/$archive" | cut -d ' ' -f 1)
  awk -v file="$archive" -v sum="$sum" '$2 == file { $1 = sum; print $1 "  " $2; next } { print }' \
    "$release/SHA256SUMS" > "$work/SHA256SUMS"
  mv "$work/SHA256SUMS" "$release/SHA256SUMS"
done

(cd "$release" && shasum -a 256 -c SHA256SUMS)
