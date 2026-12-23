"""Instrument only the disposable runner build, without changing capture decisions."""

from pathlib import Path


def patch(path, substitutions):
    path = Path(path)
    text = path.read_text()
    for before, after in substitutions:
        assert text.count(before) == 1, before
        text = text.replace(before, after)
    path.write_text(text)


patch('electron/native/meeting_helper.swift', [
    (f'        {anchor}\n', f'        FileHandle.standardError.write(Data("replay: graph {marker}\\n".utf8))\n        {anchor}\n')
    for anchor, marker in [('let audio = MeetingAudio()', 'attempt'), ('active.audio = audio', 'started')]
])
patch('electron/native/meeting_audio.swift', [
    ('final class MeetingAudio {', 'final class MeetingAudio {\n    private let replay = MeetingReplayTrace()'),
    ('[inbox = remoteSource.inbox] _, data, stamp, _, _ in',
     '[inbox = remoteSource.inbox, replay = self.replay] _, data, stamp, _, _ in\n            replay.callback(data)'),
    ('        let now = ProcessInfo.processInfo.systemUptime\n        micSource.beginMeter',
     '''        replay.message("route scope=\\(scope) mic=\\(selected.object) tap=\\(tap) aggregate=\\(aggregate) tapFormat=\\(format)")
        let now = ProcessInfo.processInfo.systemUptime
        micSource.beginMeter'''),
    ('    func drain(_ emit: (String, MeetingStretch) -> Void) throws {\n        pollBleedRoute()',
     '''    func drain(_ emit: (String, MeetingStretch) -> Void) throws {
        if replay.ready {
            let current = tapFormat?.description ?? "nil"
            let aggregateFormats = MeetingMicFormat.read(aggregate).map { String(describing: $0) } ?? "nil"
            replay.sample("tap=\\(tap) format=\\(current) aggregate=\\(aggregate) virtual=\\(aggregateFormats)")
        }
        pollBleedRoute()'''),
    ('        mic?.inbox.seal(discard: final == nil)',
     '''        mic?.inbox.seal(discard: final == nil)
        if remote != nil {
            replay.message("close flushing=\\(final != nil) micPending=\\(mic?.hasPendingSpeech == true) remotePending=\\(remote?.hasPendingSpeech == true)")
        }'''),
    ('            remote?.finish { final("remote", $0) }\n            mic?.finish { final("self", $0) }',
     '''            remote?.finish { replay.message("flush remote \\($0.durationMs)"); final("remote", $0) }
            mic?.finish { replay.message("flush self \\($0.durationMs)"); final("self", $0) }'''),
])
with Path('electron/native/meeting_audio.swift').open('a') as out:
    out.write(r'''

// Test-only, sampled by the main thread. The I/O thread does not log or wait for diagnostics.
private final class MeetingReplayTrace: @unchecked Sendable {
    private let lock = NSLock()
    private var calls = 0, payload = 0, audible = 0
    private var next = 0.0
    var ready: Bool { ProcessInfo.processInfo.systemUptime >= next }

    func callback(_ list: UnsafePointer<AudioBufferList>) {
        let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: list))
        // The stereo mixdown tap delivers native Float32. Ignore floating-point silence/dither.
        let signal = buffers.contains { buffer in
            guard let data = buffer.mData else { return false }
            let pcm = UnsafeBufferPointer(start: data.assumingMemoryBound(to: Float.self), count: Int(buffer.mDataByteSize) / 4)
            return pcm.contains { abs($0) > 0.0001 }
        }
        guard lock.try() else { return }
        calls += 1
        if buffers.contains(where: { $0.mData != nil && $0.mDataByteSize > 0 }) { payload += 1 }
        if signal { audible += 1 }
        lock.unlock()
    }

    func sample(_ route: String) {
        next = ProcessInfo.processInfo.systemUptime + 1
        lock.lock()
        let counts = (calls, payload, audible)
        calls = 0
        payload = 0
        audible = 0
        lock.unlock()
        message("remote callbacks=\(counts.0) payload=\(counts.1) audible=\(counts.2) \(route)")
    }

    func message(_ text: String) {
        let at = Int64(Date().timeIntervalSince1970 * 1000)
        FileHandle.standardError.write(Data("replay: atMs=\(at) \(text)\n".utf8))
    }
}
''')
