import AVFoundation
import Darwin
import Foundation

@main
struct MeetingHelperTests {
    @MainActor static func main() throws {
        wireAndConsent()
        episodesAndScope()
        onlyWatcherAutoEndsWhenMuted()
        emptyScopeUsesAutoEndClock()
        separateSpeechAndHardCap()
        try routeRebuildFlushesAuthorizedAudio()
        try pauseDiscardsWithoutEmitting()
        try stopFlushesConverterTail()
        sealedInboxesDropLateCallbacks()
        print("Meeting helper synthetic tests passed")
    }

    static func wireAndConsent() {
        let json = #"{"type":"configure","watcherEnabled":true,"offerId":"10000000-0000-4000-8000-000000000001","ignoredBundleIds":[],"destinations":[{"id":"!private:test","label":"Personal","personal":true},{"id":"!team:test","label":"Team","personal":false}],"defaultDestinationId":null}"#
        guard case let .configure(config)? = MeetingCommand.decode(Data(json.utf8)) else { fatalError("config") }
        precondition(config.destination(nil) == nil)
        precondition(config.destination("!unknown:test") == nil)
        precondition(config.destination("!team:test")?.label == "Team")
        let privateDefault = MeetingConfig(enabled: true, ignored: [], destinations: config.destinations,
                                           defaultID: "!private:test")
        precondition(privateDefault.defaultID == "!private:test" && config != privateDefault)
        let renamed = MeetingConfig(enabled: true, ignored: [], destinations: [.init(id: "!team:test", label: "New label")],
                                    defaultID: "!missing:test")
        precondition(renamed.defaultID == nil && config != renamed)
        precondition(MeetingConfig(destinations: config.destinations, defaultID: "!team:test").defaultID == nil)
        let untrusted = MeetingConfig(destinations: [.init(id: "!test:value", label: "Line\nBreak")])
        precondition(untrusted.destination("!test:value")?.label == "Line Break")
        precondition(MeetingCommand.decode(Data(#"{"type":"start","pid":101}"#.utf8)) == nil)
        precondition(MeetingCommand.decode(Data(repeating: 32, count: MeetingCommand.maxBytes + 1)) == nil)
        precondition(MeetingCommand.decode(Data(#"{"type":"prompt-manual","pid":-1}"#.utf8)) == nil)
        var reader = MeetingLineReader()
        precondition(reader.append(Data(json.prefix(14).utf8)).isEmpty)
        precondition(reader.append(Data((String(json.dropFirst(14)) + "\n").utf8)) == [Data(json.utf8)])
        precondition(reader.append(Data(repeating: 32, count: MeetingCommand.maxBytes + 1)).isEmpty)
        precondition(reader.append(Data(("discarded\n" + json + "\n").utf8)) == [Data(json.utf8)])
    }

    @MainActor static func episodesAndScope() {
        var episode = MeetingEpisode()
        episode.update(input: true, now: 100)
        precondition(!episode.ready(now: 102.49))
        precondition(episode.ready(now: 102.5))
        episode.dismissed = true
        episode.update(input: false, now: 103)
        episode.update(input: true, now: 104)
        precondition(!episode.ready(now: 107))
        episode.update(input: false, now: 108)
        precondition(!episode.ended(now: 115.99) && episode.ended(now: 116))
        episode.update(input: true, now: 116)
        precondition(episode.ready(now: 118.5))
        let target = MeetingProcessID(pid: 40, birth: 100)
        let unrelated = MeetingProcessID(pid: 50, birth: 100)
        let reuse = MeetingProcessID(pid: 40, birth: 200)
        func node(_ pid: Int32, _ birth: UInt64) -> MeetingProcessID { .init(pid: pid, birth: birth) }
        let browser = MeetingApp(identity: target, bundle: "org.example.browser", name: "Browser")
        let otherInstance = MeetingApp(identity: unrelated, bundle: browser.bundle, name: browser.name)
        let snapshot = MeetingSnapshot(apps: [browser, otherInstance], streams: [
            .init(object: 10, lineage: [target], input: false),
            .init(object: 11, lineage: [node(41, 120), target], input: true),
            .init(object: 12, lineage: [unrelated], input: false),
            .init(object: 13, lineage: [node(51, 121), unrelated], input: false),
            .init(object: 14, lineage: [reuse], input: true),
        ])
        precondition(snapshot.scope(browser) == [10, 11] && snapshot.scope(otherInstance) == [12, 13])
        precondition(snapshot.micUsers == [target] && snapshot.usingMic(browser) == true && snapshot.usingMic(otherInstance) == false)
        precondition(snapshot.consentTrigger(for: browser, manual: false) == true)
        // A pending automatic consent must still see the same app using the mic when TCC returns.
        let listenOnly = MeetingSnapshot(apps: [browser, otherInstance], streams: [
            .init(object: 10, lineage: [target], input: false),
            .init(object: 12, lineage: [unrelated], input: true),
            .init(object: 14, lineage: [reuse], input: true),
        ])
        precondition(listenOnly.consentTrigger(for: browser, manual: false) == false)
        precondition(listenOnly.consentTrigger(for: browser, manual: true) == true && listenOnly.scope(browser) == [10])
        let unknown = MeetingSnapshot(apps: [browser], streams: nil)
        precondition(unknown.scope(browser) == nil && unknown.consentTrigger(for: browser, manual: false) == nil)
        precondition(MeetingSnapshot(apps: [browser], streams: []).scope(browser) == [])
    }

    @MainActor static func onlyWatcherAutoEndsWhenMuted() {
        let app = MeetingApp(identity: .init(pid: 42, birth: 100), bundle: "org.example.browser", name: "Browser")
        let id = app.identity
        let destination = MeetingDestination(id: "!test:example", label: "Test")
        func snapshot(input: Bool?) -> MeetingSnapshot {
            .init(apps: [app], streams: [.init(object: 10, lineage: [id], input: input)])
        }
        let speaking = snapshot(input: true), muted = snapshot(input: false)
        precondition(speaking.scope(app) == [10] && muted.scope(app) == [10]) // Playback remains scoped while muted.
        let watched = MeetingSession(app: app, destination: destination, manual: false, usingMic: speaking.usingMic(app) == true)
        let manual = MeetingSession(app: app, destination: destination, manual: true, usingMic: speaking.usingMic(app) == true)
        let start = ProcessInfo.processInfo.systemUptime
        var episodes = MeetingEpisodes()
        episodes.configure(.init(enabled: true, destinations: [destination]), idle: true)
        episodes.update(users: speaking.micUsers, now: start - 3)
        precondition(episodes[id].ready(now: start))
        episodes.suppress(id)
        for (offset, autoEnd) in [(1.0, false), (8.99, false), (9.0, true)] {
            let now = start + offset
            precondition(!watched.shouldAutoEnd(snapshot: snapshot(input: nil), now: now), "Unreadable input cannot auto-end")
            episodes.update(users: muted.micUsers, now: now)
            precondition(watched.shouldAutoEnd(snapshot: muted, now: now) == autoEnd)
            precondition(!manual.shouldAutoEnd(snapshot: muted, now: now), "Muting must not end manual capture")
        }
        episodes.finish(id, automatically: true)
        episodes.update(users: [], now: start + 9.25)
        episodes.update(users: [id], now: start + 9.5) // Next call, same process, well inside another 8s window.
        precondition(!episodes[id].ready(now: start + 11.99))
        precondition(episodes[id].ready(now: start + 12))
        episodes.finish(id, automatically: false)
        episodes.update(users: [id], now: start + 13)
        precondition(!episodes[id].ready(now: start + 15)) // Stop still suppresses the current call.
    }

    static func emptyScopeUsesAutoEndClock() {
        let app = MeetingApp(identity: .init(pid: 42, birth: 100), bundle: "org.example.call", name: "Example")
        let speaking = MeetingSnapshot(apps: [app], streams: [.init(object: 10, lineage: [app.identity], input: true)])
        let empty = MeetingSnapshot(apps: [app], streams: [])
        let unknown = MeetingSnapshot(apps: [app], streams: nil)
        let stable = MeetingDevices(input: 1, output: 2, available: [1, 2])
        let unreadable = MeetingDevices(input: 1, output: 2, available: nil)
        let changed = MeetingDevices(input: 1, output: 3, available: [1, 3])

        func session(manual: Bool = false, devices: MeetingDevices = stable) -> MeetingSession {
            let active = MeetingSession(app: app, destination: .init(id: "!test:example", label: "Test"),
                                        manual: manual, usingMic: true)
            active.scope = speaking.scope(app)!
            active.devices = devices
            active.audio = MeetingAudio()
            active.clock.setRecording(true, now: 99)
            return active
        }
        func update(_ active: MeetingSession, _ snapshot: MeetingSnapshot, _ devices: MeetingDevices, now: TimeInterval = 100) {
            precondition(!active.shouldAutoEnd(snapshot: snapshot, now: now))
            let scope = snapshot.scope(app)
            if active.needsRouteRebuild(scope: scope, devices: devices) {
                active.rebuildRoute(now: now, scope: scope, devices: devices, final: nil)
            }
        }

        let auto = session()
        update(auto, empty, stable)
        precondition(auto.recoverBy == nil, "Confirmed empty auto scope must not start device recovery")
        precondition(auto.audio == nil && auto.scope.isEmpty && auto.clock.elapsed(now: 107) == 1)
        precondition(!auto.shouldAutoEnd(snapshot: empty, now: 107.99) && auto.shouldAutoEnd(snapshot: empty, now: 108))

        let resumed = session()
        update(resumed, empty, stable)
        update(resumed, speaking, stable, now: 104)
        precondition(resumed.recoverBy == 107 && !resumed.shouldAutoEnd(snapshot: speaking, now: 108))

        let afterPause: [(MeetingSnapshot, TimeInterval?)] = [(empty, nil), (speaking, 104)]
        for (snapshot, deadline) in afterPause {
            let active = session()
            active.paused = true
            active.closeAudio(now: 100)
            precondition(!active.shouldAutoEnd(snapshot: snapshot, now: 100))
            active.paused = false
            update(active, snapshot, stable, now: 101)
            precondition(active.recoverBy == deadline, "Resume must use the live scope, even when the route is unchanged")
        }

        for (active, snapshot, devices) in [(session(manual: true), empty, stable), (session(), unknown, stable),
                                            (session(), empty, changed), (session(devices: unreadable), empty, unreadable)] {
            update(active, snapshot, devices)
            update(active, empty, stable, now: 102)
            precondition(active.audio == nil && active.recoverBy == 103, "A fault must keep its original deadline")
        }
    }

    static func separateSpeechAndHardCap() {
        var mic = MeetingStretcher(), remote = MeetingStretcher()
        let speech = [Int16](repeating: 6_000, count: 320), silence = [Int16](repeating: 0, count: 320)
        var selfOutput: [MeetingStretch] = [], remoteOutput: [MeetingStretch] = []
        for i in 0..<1300 {
            selfOutput += mic.append(i >= 20 && i < 50 ? speech : silence, atMs: Int64(i * 20))
            remoteOutput += remote.append(speech, atMs: Int64(i * 20))
        }
        remoteOutput += remote.finish().map { [$0] } ?? []
        precondition(selfOutput.count == 1 && selfOutput[0].startedAtMs == 100)
        precondition(selfOutput[0].durationMs == 900)
        precondition(remoteOutput.map(\.durationMs) == [25_000, 1_000])
        let wav = remoteOutput[0].wav
        precondition(wav.count == 800_044 && String(decoding: wav.prefix(4), as: UTF8.self) == "RIFF")
        precondition(String(decoding: wav[8..<12], as: UTF8.self) == "WAVE")
        precondition(Array(wav[22..<28]) == [1, 0, 128, 62, 0, 0]) // mono, 16 kHz little endian
    }

    // Synthetic RAM-only PCM buffers. No engine, device, tap, watcher or permission API is instantiated.
    static func sealedInboxesDropLateCallbacks() {
        let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 320)!
        buffer.frameLength = 320
        let channel = buffer.floatChannelData![0]
        for index in 0..<320 { channel[index] = 0.125 }
        let inbox = MeetingAudioInbox(format)
        for _ in 0..<101 { inbox.push(buffer.audioBufferList, hostTime: 0) }
        precondition(inbox.take().count == 100) // at most two seconds of queued PCM
        inbox.push(buffer.audioBufferList, hostTime: 0)
        inbox.seal(discard: true)
        inbox.push(buffer.audioBufferList, hostTime: 0)
        precondition(inbox.take().isEmpty)
        let finishing = MeetingAudioInbox(format)
        finishing.push(buffer.audioBufferList, hostTime: 0)
        finishing.seal(discard: false)
        finishing.push(buffer.audioBufferList, hostTime: 0)
        let final = finishing.take()
        precondition(final.count == 1 && final[0].0.floatChannelData?[0][0] == 0.125)
    }

    static func routeRebuildFlushesAuthorizedAudio() throws {
        let app = MeetingApp(identity: .init(pid: 42, birth: 100), bundle: "org.example.call", name: "Example")
        let active = MeetingSession(app: app, destination: .init(id: "!test:example", label: "Test"),
                                    manual: true, usingMic: false)
        let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
        func pcm(_ level: Float) -> AVAudioPCMBuffer {
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 3_840)!
            buffer.frameLength = 3_840 // 240ms, less than the minimum speech stretch on its own.
            for i in 0..<3_840 { buffer.floatChannelData![0][i] = level }
            return buffer
        }
        let selfPCM = pcm(0.125), remotePCM = pcm(0.25)
        let second = mach_absolute_time() - AVAudioTime.hostTime(forSeconds: 0.24)
        let first = second - AVAudioTime.hostTime(forSeconds: 0.24)
        for (paused, permitted) in [(false, true), (true, true), (false, false)] {
            active.recoverBy = nil
            active.paused = paused
            let mic = try MeetingSource(format), remote = try MeetingSource(format)
            let audio = MeetingAudio(mic: mic, remote: remote)
            active.audio = audio
            mic.inbox.push(selfPCM.audioBufferList, hostTime: first)
            remote.inbox.push(remotePCM.audioBufferList, hostTime: first)
            try audio.drain { _, _ in preconditionFailure("Speech should still be pending") }
            mic.inbox.push(selfPCM.audioBufferList, hostTime: second)
            remote.inbox.push(remotePCM.audioBufferList, hostTime: second)

            var output: [String: MeetingStretch] = [:]
            active.rebuildRoute(now: 200, final: permitted ? { source, stretch in
                precondition(output.updateValue(stretch, forKey: source) == nil)
            } : nil)
            precondition(active.audio == nil)
            precondition(active.recoverBy == (paused ? nil : 203))
            if permitted && !paused {
                precondition(output.count == 2 && output["self"]?.durationMs == 480 && output["remote"]?.durationMs == 480)
                precondition(output["self"]!.samples.max()! < output["remote"]!.samples.max()!)
            } else {
                precondition(output.isEmpty)
            }
            mic.inbox.push(selfPCM.audioBufferList, hostTime: second)
            remote.inbox.push(remotePCM.audioBufferList, hostTime: second)
            precondition(mic.inbox.take().isEmpty && remote.inbox.take().isEmpty)
        }
    }

    static func pauseDiscardsWithoutEmitting() throws {
        let active = MeetingSession(app: .init(identity: .init(pid: 42, birth: 100), bundle: "org.example.call", name: "Example"),
                                    destination: .init(id: "!test:example", label: "Test"), manual: true, usingMic: false)
        let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
        func pcm(_ level: Float) -> AVAudioPCMBuffer {
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 3_840)!
            buffer.frameLength = 3_840
            for i in 0..<3_840 { buffer.floatChannelData![0][i] = level }
            return buffer
        }
        let voiced = pcm(0.125), silent = pcm(0)
        let last = mach_absolute_time()
        let stamps = [last - AVAudioTime.hostTime(forSeconds: 0.24), last]
        for (local, other, count, expected) in [(voiced, silent, 2, true), (silent, voiced, 2, true),
                                                (silent, silent, 2, false), (voiced, silent, 1, false)] {
            let mic = try MeetingSource(format), remote = try MeetingSource(format)
            let audio = MeetingAudio(mic: mic, remote: remote)
            active.paused = false
            active.audio = audio
            for stamp in stamps.prefix(count) {
                mic.inbox.push(local.audioBufferList, hostTime: stamp)
                remote.inbox.push(other.audioBufferList, hostTime: stamp)
                try audio.drain { _, _ in preconditionFailure("Not enough quiet to emit a stretch") }
            }
            active.paused = true
            let discardedSpeech = active.closeAudio { _, _ in preconditionFailure("Pause must never emit audio") }
            precondition(discardedSpeech == expected, "Report only speech long enough for Stop")
            precondition(active.audio == nil)
            let afterStop = active.closeAudio { _, _ in preconditionFailure("Stop while paused must never emit audio") }
            precondition(!afterStop)
        }
    }

    static func stopFlushesConverterTail() throws {
        for rate in [44_100, 48_000] {
            let format = AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: 1)!
            let mic = try MeetingSource(format)
            let audio = MeetingAudio(mic: mic)
            let frames = rate / 10
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames))!
            buffer.frameLength = AVAudioFrameCount(frames)
            for i in 0..<frames { buffer.floatChannelData![0][i] = 0.125 }
            let first = mach_absolute_time() - AVAudioTime.hostTime(forSeconds: 2)
            for i in 0..<10 {
                mic.inbox.push(buffer.audioBufferList, hostTime: first + AVAudioTime.hostTime(forSeconds: Double(i) / 10))
                try audio.drain { _, _ in preconditionFailure("Speech should still be pending") }
            }

            // The inbox is empty. Only the converter can still be holding the end of the speech.
            var durations = [Int]()
            _ = audio.close { _, stretch in durations.append(stretch.durationMs) }
            precondition(durations == [1_000] || durations == [980], "\(rate) Hz Stop lost converter tail: \(durations)")
        }
    }
}
