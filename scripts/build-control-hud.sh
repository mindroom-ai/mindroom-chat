#!/usr/bin/env bash
# Build the universal macOS desktop control or overlay HUD.
set -euo pipefail
set +x
cd "$(dirname "${BASH_SOURCE[0]}")/.."

kind=${1:-control}
[[ "$kind" == control || "$kind" == overlay ]] || exit 2
out="build/electron/mindroom-$kind-hud"
bash scripts/build-macos-swift-helper.sh "$out" "electron/native/${kind}_hud.swift" \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "electron/native/$kind-hud-Info.plist"
codesign --force --sign - "$out"
