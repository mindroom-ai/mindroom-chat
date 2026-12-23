#!/bin/bash
set -euo pipefail
src=e2e/mac-meeting
work="$RUNNER_TEMP/mac-meeting"
mkdir -p "$work"
sample_rate=${FIXTURE_SAMPLE_RATE:-44100}
[[ "$sample_rate" == 44100 || "$sample_rate" == 48000 ]]
# libASPL v3.1.2 (MIT). Check the exact commit as well as the release tag.
git clone --depth 1 --branch v3.1.2 https://github.com/gavv/libASPL "$work/libASPL"
test "$(git -C "$work/libASPL" rev-parse HEAD)" = 47f688ed6bb637ab8b7f4b36864734b2b1f69b6b
cmake -S "$work/libASPL" -B "$work/aspl-build" -DCMAKE_OSX_SYSROOT="$(xcrun --sdk macosx --show-sdk-path)"
cmake --build "$work/aspl-build" --target libASPL --parallel 4

driver="$work/Meeting Audio.driver"
app="$work/Test Meeting.app"
mkdir -p "$driver/Contents/"{MacOS,Resources} "$app/Contents/"{MacOS,Resources}
xcrun clang++ -std=c++17 -O2 -DFIXTURE_SAMPLE_RATE="$sample_rate" -DFIXTURE_MIC_RATE_SWITCH="${FIXTURE_MIC_RATE_SWITCH:-0}" -bundle "$src/fixture.cpp" -I "$work/libASPL/include" \
  "$work/aspl-build/libASPL.a" -framework CoreFoundation -framework CoreAudio -o "$driver/Contents/MacOS/MeetingAudio"
xcrun swiftc "$src/player.swift" -o "$app/Contents/MacOS/TestMeeting"

# Use installed voices, one male and one female. Fail if none of the candidates is available.
voices=$(say -v '?')
voice() {
  local candidate
  for candidate in "$@"; do
    if grep -Eq "^${candidate} +en_(US|GB) " <<< "$voices"; then printf '%s\n' "$candidate"; return; fi
  done
  return 1
}
male=$(voice Daniel Alex Fred)
female=$(voice Samantha Karen Victoria)
echo "Fixture voices: microphone=$female, meeting=$male"
say -v "$female" -r 155 -o "$work/mic.aiff" 'The purple penguin carries a velvet suitcase.'
say -v "$male" -r 155 -o "$work/meeting.aiff" 'The golden otter juggles seven silver spoons.'
for audio in mic meeting; do
  afconvert -f WAVE -d "LEI16@$sample_rate" -c 1 "$work/$audio.aiff" "$work/$audio.wav"
done
if [[ "${FIXTURE_MIC_RATE_SWITCH:-0}" == 1 ]]; then
  alternate_rate=48000
  if [[ "$sample_rate" == 48000 ]]; then alternate_rate=44100; fi
  afconvert -f WAVE -d "LEI16@$alternate_rate" -c 1 "$work/mic.aiff" "$work/mic-alt.wav"
fi
python3 - "$work" "$driver" "$app" "$sample_rate" <<'PY'
import plistlib
import sys
import wave
from pathlib import Path

work, driver, app = map(Path, sys.argv[1:4])
rate = int(sys.argv[4])
factory = 'B22A282F-A96B-47EC-867A-D7C95BCDBC9B'
for bundle, executable, name, identifier, extension, extra in (
    (driver, 'MeetingAudio', 'Meeting Audio', 'chat.mindroom.fixture-audio', 'BNDL', {
        'CFPlugInFactories': {factory: 'MeetingFixtureFactory'},
        'CFPlugInTypes': {'443ABAB8-E7B3-491A-B985-BEB9187030DB': [factory]},
        'sandboxSafe': True,
    }),
    (app, 'TestMeeting', 'Test Meeting', 'chat.mindroom.fixture-meeting', 'APPL', {}),
):
    (bundle / 'Contents/Info.plist').write_bytes(plistlib.dumps(dict(
        CFBundleExecutable=executable, CFBundleName=name, CFBundleIdentifier=identifier,
        CFBundlePackageType=extension, CFBundleVersion='1', **extra,
    )))
tracks = [('mic', driver, 2, rate), ('meeting', app, 1, rate)]
if (work / 'mic-alt.wav').exists():
    tracks.append(('mic-alt', driver, 2, 44100 if rate == 48000 else 48000))
for name, bundle, lead, rate in tracks:
    with wave.open(str(work / f'{name}.wav'), 'rb') as src:
        assert (src.getnchannels(), src.getsampwidth(), src.getframerate()) == (1, 2, rate)
        speech = src.readframes(src.getnframes())
    with wave.open(str(bundle / f'Contents/Resources/{name}.wav'), 'wb') as dst:
        dst.setparams((1, 2, rate, 0, 'NONE', 'not compressed'))
        dst.writeframes(bytes(rate * 2 * lead) + speech + bytes(rate * 2 * 2))
PY
codesign --sign - --force "$driver"
codesign --sign - --force "$app"
codesign --verify --strict "$driver"
codesign --verify --strict "$app"
