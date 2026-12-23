"""Apply the chosen configuration to a disposable helper build, never the product branch."""

import sys
from pathlib import Path

variant = sys.argv[1]
assert variant in ("V0", "V1", "V2", "V3")
path = Path('electron/native/meeting_audio.swift')
text = path.read_text()


def edit(before, after):
    global text
    assert text.count(before) == 1, before
    text = text.replace(before, after)


if variant == 'V2':
    edit('kAudioSubTapDriftCompensationKey: true', 'kAudioSubTapDriftCompensationKey: false')
elif variant == 'V3':
    edit('''        guard let format = tapFormat else { throw MeetingAudioError.unavailable }
        remoteFormat = format
        let remoteSource = try MeetingSource(format, accepting: false)
        remote = remoteSource
        let spec: [String: Any] = [''', '''        // The experiment deliberately selects an output-only device. Never admit its input streams.
        guard let output = property(hal, kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(0)),
              let clockUID = stringProperty(output, kAudioDevicePropertyDeviceUID),
              objects(kAudioDevicePropertyStreams, object: output, scope: kAudioObjectPropertyScopeInput) == [],
              objects(kAudioDevicePropertyStreams, object: output, scope: kAudioObjectPropertyScopeOutput)?.isEmpty == false
        else { throw MeetingAudioError.unavailable }
        var spec: [String: Any] = [''')
    edit('''        try check(AudioHardwareCreateAggregateDevice(spec as CFDictionary, &aggregate))
''', '''        spec[kAudioAggregateDeviceSubDeviceListKey] = [[kAudioSubDeviceUIDKey: clockUID]]
        // An audio sub-device is the master time base, not a separate AudioClockDevice.
        spec[kAudioAggregateDeviceMainSubDeviceKey] = clockUID
        try check(AudioHardwareCreateAggregateDevice(spec as CFDictionary, &aggregate))
        guard stringProperty(aggregate, kAudioAggregateDevicePropertyMainSubDevice) == clockUID,
              let format = tapFormat, let inputs = MeetingMicFormat.read(aggregate), inputs.count == 1,
              let inputFormat = inputs.first, inputFormat.channelCount == format.channelCount
        else { throw MeetingAudioError.unavailable }
        // Decode against the aggregate input actually delivered to our IOProc, not the playback buffers.
        remoteFormat = format
        let remoteSource = try MeetingSource(inputFormat, accepting: false)
        remote = remoteSource
''')
    edit('''        let now = ProcessInfo.processInfo.systemUptime
        micSource.beginMeter''', '''        replay.message("main clock output=\\(output) uid=\\(clockUID) aggregate input=\\(inputFormat)")
        let now = ProcessInfo.processInfo.systemUptime
        micSource.beginMeter''')

edit('''        let now = ProcessInfo.processInfo.systemUptime
        micSource.beginMeter''', f'''        replay.message("variant={variant}")
        let now = ProcessInfo.processInfo.systemUptime
        micSource.beginMeter''')
path.write_text(text)
