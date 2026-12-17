#!/bin/bash
# Build only. The test mode links a separate entry point with synthetic process and PCM fixtures.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
if [[ "${DEVELOPER_DIR:-}" == /nix/store/* ]]; then unset DEVELOPER_DIR; fi
if [[ "${SDKROOT:-}" == /nix/store/* ]]; then unset SDKROOT; fi
scratch=$(umask 077; mktemp -d "${TMPDIR:-/tmp}/mindroom-meeting-build.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
native=electron/native
common=("$native/meeting_audio.swift" "$native/meeting_bleed.swift" "$native/meeting_privacy.swift" "$native/meeting_wire.swift" "$native/meeting_presence.swift" "$native/meeting_stretcher.swift" "$native/meeting_session.swift")
flags=(-parse-as-library -framework AppKit -framework AVFoundation -framework CoreAudio)
# A runtime #available check alone still requires the property in the SDK headers.
sdk=$(/usr/bin/xcrun --sdk macosx --show-sdk-version)
if [[ "$sdk" =~ ^([0-9]+)(\.|$) && "${BASH_REMATCH[1]}" -ge 26 ]]; then
  flags+=(-D MACOS_SDK_26_OR_LATER)
fi
if [[ $# -eq 1 && "$1" == --test ]]; then
  /usr/bin/xcrun --sdk macosx swiftc -parse-as-library -warnings-as-errors \
    "$native/meeting_wire.swift" "$native/meeting_presence.swift" "$native/meeting_episodes_test.swift" -o "$scratch/episodes-test"
  "$scratch/episodes-test"
  # Measure the drain loop at the same optimization level as the shipped helper.
  /usr/bin/xcrun --sdk macosx swiftc "${flags[@]}" -warnings-as-errors -O \
    -target "$(uname -m)-apple-macosx14.2" "${common[@]}" \
    "$native/meeting_helper_test.swift" "$native/meeting_bleed_test.swift" "$native/meeting_privacy_test.swift" -o "$scratch/test"
  "$scratch/test"
  exit
fi
if [[ $# -ne 0 ]]; then echo 'Usage: build-meeting-helper.sh [--test]' >&2; exit 2; fi
for arch in arm64 x86_64; do
  /usr/bin/xcrun --sdk macosx swiftc "${flags[@]}" -O -target "$arch-apple-macosx14.2" \
    "${common[@]}" "$native/meeting_helper.swift" "$native/meeting_panel.swift" \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$native/meeting-helper-Info.plist" \
    -o "$scratch/$arch"
done
/usr/bin/lipo -create "$scratch/arm64" "$scratch/x86_64" -output "$scratch/mindroom-meeting-helper"
/usr/bin/codesign --force --sign - --identifier chat.mindroom.meeting-helper "$scratch/mindroom-meeting-helper"
/usr/bin/codesign --verify --strict --all-architectures "$scratch/mindroom-meeting-helper"
mkdir -p build/electron
mv "$scratch/mindroom-meeting-helper" build/electron/
