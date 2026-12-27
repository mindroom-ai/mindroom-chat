#!/bin/bash
# Build only. Test modes link separate entry points with synthetic fixtures.
set -euo pipefail
if [[ $# -gt 1 || ($# -eq 1 && ! "$1" =~ ^(--test|--test-headless|--check-build)$) ]]; then
  echo 'Usage: build-meeting-helper.sh [--test|--test-headless|--check-build]' >&2; exit 2
fi
cd "$(dirname "${BASH_SOURCE[0]}")/.."
if [[ "${DEVELOPER_DIR:-}" == /nix/store/* ]]; then unset DEVELOPER_DIR; fi
if [[ "${SDKROOT:-}" == /nix/store/* ]]; then unset SDKROOT; fi
scratch=$(umask 077; mktemp -d "${TMPDIR:-/tmp}/mindroom-meeting-build.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
native=electron/native
common=("$native/meeting_audio.swift" "$native/meeting_bleed.swift" "$native/meeting_browser_lane.swift" "$native/meeting_mic_pipe.swift" "$native/meeting_wire.swift" "$native/meeting_presence.swift" "$native/meeting_stretcher.swift" "$native/meeting_session.swift")
flags=(-parse-as-library -framework AppKit -framework AVFoundation -framework CoreAudio)
# A runtime #available check alone still requires the property in the SDK headers.
sdk=$(/usr/bin/xcrun --sdk macosx --show-sdk-version)
if [[ "$sdk" =~ ^([0-9]+)(\.|$) && "${BASH_REMATCH[1]}" -ge 26 ]]; then
  flags+=(-D MACOS_SDK_26_OR_LATER)
fi
# Embed native Stop and completion copy from the same overlays as the conversation strip.
/usr/bin/python3 - > "$scratch/meeting_panel_strings.swift" <<'PYCODE'
import json
from pathlib import Path

print('let meetingPanelStrings: [String: [String: String]] = [')
for path in sorted(Path('src/app/i18n/locales/additions').glob('*.json')):
    meeting = json.loads(path.read_text(encoding='utf-8'))['featureUi']['calls']['meeting']
    keys = ('stopping', 'sending', 'stopped', 'preparing', 'saved', 'savedWithGaps', 'gap', 'empty', 'open', 'dismissStatus')
    strings = {key: meeting[key] for key in keys}
    strings.update({key: meeting['issue'][key] for key in ('failed', 'unconfirmed')})
    print(f'    "{path.stem}": [')
    for key, value in strings.items():
        print(f'        "{key}": {json.dumps(value, ensure_ascii=False)},')
    print('    ],')
print(']')
PYCODE
panel=("$native/meeting_panel.swift" "$native/meeting_panel_chrome.swift" "$scratch/meeting_panel_strings.swift")
if [[ "${1:-}" == --test* ]]; then
  /usr/bin/xcrun --sdk macosx swiftc -parse-as-library -warnings-as-errors \
    "$native/meeting_wire.swift" "$native/meeting_presence.swift" "$native/meeting_episodes_test.swift" -o "$scratch/episodes-test"
  "$scratch/episodes-test"
  # Measure the drain loop at shipping optimization. Only the headless gate skips HAL polling.
  audioTestFlags=("${flags[@]}" -warnings-as-errors -O)
  if [[ "$1" == --test-headless ]]; then audioTestFlags+=(-D MEETING_TEST_NO_HAL); fi
  /usr/bin/xcrun --sdk macosx swiftc "${audioTestFlags[@]}" \
    -target "$(uname -m)-apple-macosx14.2" "${common[@]}" \
    "$native/meeting_helper_test.swift" "$native/meeting_bleed_test.swift" -o "$scratch/test"
  "$scratch/test"
  /usr/bin/xcrun --sdk macosx swiftc "${flags[@]}" -warnings-as-errors -D MEETING_PANEL_TEST \
    -target "$(uname -m)-apple-macosx14.2" "${common[@]}" "${panel[@]}" \
    "$native/meeting_panel_test.swift" -o "$scratch/panel-test"
  if [[ "$1" == --test ]]; then "$scratch/panel-test"; fi
  exit
fi
for arch in arm64 x86_64; do
  /usr/bin/xcrun --sdk macosx swiftc "${flags[@]}" -O -target "$arch-apple-macosx14.2" \
    "${common[@]}" "${panel[@]}" "$native/meeting_helper.swift" \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$native/meeting-helper-Info.plist" \
    -o "$scratch/$arch"
done
/usr/bin/lipo -create "$scratch/arm64" "$scratch/x86_64" -output "$scratch/mindroom-meeting-helper"
if [[ "${1:-}" == --check-build ]]; then exit; fi
/usr/bin/codesign --force --sign - --identifier chat.mindroom.meeting-helper "$scratch/mindroom-meeting-helper"
/usr/bin/codesign --verify --strict --all-architectures "$scratch/mindroom-meeting-helper"
mkdir -p build/electron
mv "$scratch/mindroom-meeting-helper" build/electron/
