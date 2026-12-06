#!/usr/bin/env bash
# Build the universal macOS desktop control HUD.
set -euo pipefail
set +x
cd "$(dirname "${BASH_SOURCE[0]}")/.."

xcrun_bin=$(command -v xcrun)
if [[ "$xcrun_bin" == /nix/store/* && -x /usr/bin/xcrun ]]; then xcrun_bin=/usr/bin/xcrun; fi
env_clean=()
if [[ "${DEVELOPER_DIR:-}" == /nix/store/* ]]; then env_clean+=(-u DEVELOPER_DIR); fi
if [[ "${SDKROOT:-}" == /nix/store/* ]]; then env_clean+=(-u SDKROOT); fi
xcode() { env ${env_clean[@]+"${env_clean[@]}"} "$xcrun_bin" --sdk macosx "$@"; }
sdk=$(xcode --show-sdk-path)
[[ -n "$sdk" ]] || { echo 'Empty macOS SDK path' >&2; exit 1; }

scratch=$(umask 077; mktemp -d "${TMPDIR:-/tmp}/mindroom-control-hud-build.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
for arch in arm64 x86_64; do
  xcode swiftc -O -sdk "$sdk" -target "$arch-apple-macosx13.0" electron/native/control_hud.swift \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker electron/native/control-hud-Info.plist \
    -o "$scratch/$arch"
done
mkdir -p build/electron
lipo -create "$scratch/arm64" "$scratch/x86_64" -output build/electron/mindroom-control-hud
codesign --force --sign - build/electron/mindroom-control-hud
