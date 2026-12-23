#!/bin/bash
set -euo pipefail
src=e2e/mac-meeting
work="$RUNNER_TEMP/mac-meeting"
mkdir -p "$work/evidence"
# libASPL v3.1.2 (MIT).
git clone --depth 1 --branch v3.1.2 https://github.com/gavv/libASPL "$work/libASPL"
test "$(git -C "$work/libASPL" rev-parse HEAD)" = 47f688ed6bb637ab8b7f4b36864734b2b1f69b6b
cmake -S "$work/libASPL" -B "$work/aspl-build" -DCMAKE_OSX_SYSROOT="$(xcrun --sdk macosx --show-sdk-path)"
cmake --build "$work/aspl-build" --target libASPL --parallel 4

driver="$work/Meeting Audio.driver"
app="$work/Test Meeting.app"
mkdir -p "$driver/Contents/MacOS" "$app/Contents/"{MacOS,Resources}
xcrun clang++ -std=c++17 -O2 -bundle "$src/fixture.cpp" -I "$work/libASPL/include" \
  "$work/aspl-build/libASPL.a" -framework CoreFoundation -framework CoreAudio -o "$driver/Contents/MacOS/MeetingAudio"
xcrun swiftc "$src/player.swift" -o "$app/Contents/MacOS/TestMeeting"
for tool in devices click; do xcrun swiftc "$src/$tool.swift" -o "$work/$tool"; done

python3 - "$driver" "$app" <<'PY'
import math
import plistlib
import struct
import sys
import wave
from pathlib import Path

driver, app = map(Path, sys.argv[1:])
factory = 'B22A282F-A96B-47EC-867A-D7C95BCDBC9B'
for bundle, executable, identifier, kind, extra in (
    (driver, 'MeetingAudio', 'org.example.meeting-check.audio', 'BNDL', {
        'CFPlugInFactories': {factory: 'MeetingFixtureFactory'},
        'CFPlugInTypes': {'443ABAB8-E7B3-491A-B985-BEB9187030DB': [factory]},
        'sandboxSafe': True,
    }),
    (app, 'TestMeeting', 'org.example.meeting-check.player', 'APPL', {'CFBundleName': 'Test Meeting'}),
):
    (bundle / 'Contents/Info.plist').write_bytes(plistlib.dumps(dict(
        CFBundleExecutable=executable, CFBundleIdentifier=identifier,
        CFBundlePackageType=kind, CFBundleVersion='1', **extra,
    )))
# A different period from the mic keeps their bursts from staying in phase.
rate = 44100
tone = (int(8192 * math.sin(math.tau * 1380 * i / rate)) for i in range(rate * 11 // 10))
with wave.open(str(app / 'Contents/Resources/meeting.wav'), 'wb') as dst:
    dst.setparams((1, 2, rate, 0, 'NONE', 'not compressed'))
    dst.writeframes(b''.join(struct.pack('<h', v) for v in tone) + bytes(rate * 14 // 5))
PY
codesign --sign - --force "$driver"
codesign --sign - --force "$app"
sudo mkdir -p /Library/Audio/Plug-Ins/HAL
sudo ditto "$driver" '/Library/Audio/Plug-Ins/HAL/Meeting Audio.driver'
sudo killall coreaudiod
sleep 4
"$work/devices" | tee "$work/evidence/devices.txt"
