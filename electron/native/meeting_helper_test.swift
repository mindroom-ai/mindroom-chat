import AVFoundation
import Darwin
import Foundation

@main
struct MeetingHelperTests {
    @MainActor static func main() throws {
        wireAndConsent()
        episodesAndScope()
        autoEndAllowsNextEpisode()
        manualListenOnlyRestartsDoNotInheritWatcherDismissal()
        separateSpeechAndHardCap()
        try routeRebuildFlushesAuthorizedAudio()
        sealedInboxesDropLateCallbacks()
        print("Meeting helper synthetic tests passed")
    }

    static func wireAndConsent() {
        let json = #"{"type":"configure","watcherEnabled":true,"ignoredBundleIds":[],"destinations":[{"id":"!private:test","label":"Personal"},{"id":"!team:test","label":"Team"}],"defaultDestinationId":null}"#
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
        let snapshot = MeetingProcesses.Snapshot(apps: [browser, otherInstance], streams: [
            .init(object: 10, lineage: [target], input: false),
            .init(object: 11, lineage: [node(41, 120), target], input: true),
            .init(object: 12, lineage: [unrelated], input: false),
            .init(object: 13, lineage: [node(51, 121), unrelated], input: false),
            .init(object: 14, lineage: [reuse], input: true),
        ])
        precondition(snapshot.scope(browser) == [10, 11] && snapshot.scope(otherInstance) == [12, 13])
        precondition(snapshot.micUsers == [target] && snapshot.usingMic(browser) && !snapshot.usingMic(otherInstance))
        precondition(snapshot.hasConsentTrigger(for: browser, manual: false))
        // A pending automatic consent must still see the same app using the mic when TCC returns.
        let listenOnly = MeetingProcesses.Snapshot(apps: [browser, otherInstance], streams: [
            .init(object: 10, lineage: [target], input: false),
            .init(object: 12, lineage: [unrelated], input: true),
            .init(object: 14, lineage: [reuse], input: true),
        ])
        precondition(!listenOnly.hasConsentTrigger(for: browser, manual: false))
        precondition(listenOnly.hasConsentTrigger(for: browser, manual: true) && listenOnly.scope(browser) == [10])
        let unknown = MeetingProcesses.Snapshot(apps: [browser], streams: nil)
        precondition(unknown.scope(browser) == nil && !unknown.hasConsentTrigger(for: browser, manual: false))
        precondition(MeetingProcesses.Snapshot(apps: [browser], streams: []).scope(browser) == [])
    }

    static func autoEndAllowsNextEpisode() {
        let app = MeetingApp(identity: .init(pid: 42, birth: 100), bundle: "org.example.browser", name: "Browser")
        let id = app.identity
        var episodes = MeetingEpisodes()
        episodes.update(users: [id], now: 100)
        precondition(episodes[id].ready(now: 103))
        let active = MeetingSession(app: app, destination: .init(id: "!test:example", label: "Test"))
        active.micEpisode.update(input: true, now: 103)
        episodes.suppress(id)
        episodes.update(users: [], now: 104)
        active.micEpisode.update(input: false, now: 104)
        episodes.update(users: [], now: 112)
        precondition(active.micEpisode.ended(now: 112))
        episodes.finish(id, automatically: true)
        episodes.update(users: [], now: 112.25)
        episodes.update(users: [id], now: 112.5) // Next call, same process, well inside another 8s window.
        precondition(!episodes[id].ready(now: 114.99))
        precondition(episodes[id].ready(now: 115))
        episodes.finish(id, automatically: false)
        episodes.update(users: [id], now: 116)
        precondition(!episodes[id].ready(now: 118)) // Stop still suppresses the current call.
    }

    static func manualListenOnlyRestartsDoNotInheritWatcherDismissal() {
        let app = MeetingApp(identity: .init(pid: 42, birth: 100), bundle: "org.example.browser", name: "Browser")
        let destination = MeetingDestination(id: "!test:example", label: "Test")
        var watcher = MeetingEpisodes()
        let first = MeetingSession(app: app, destination: destination)
        watcher.suppress(app.identity)
        first.micEpisode.update(input: false, now: 100)
        first.micEpisode.update(input: false, now: 110)
        precondition(!first.micEpisode.ended(now: 110))

        watcher.finish(app.identity, automatically: false) // Stop, with the browser still in listen-only mode.
        precondition(watcher[app.identity].dismissed)
        let second = MeetingSession(app: app, destination: destination)
        second.micEpisode.update(input: false, now: 110)
        precondition(!second.micEpisode.ended(now: 118), "A fresh listen-only session must not inherit watcher suppression")

        second.micEpisode.update(input: true, now: 119)
        second.micEpisode.update(input: false, now: 120)
        precondition(!second.micEpisode.ended(now: 127.99) && second.micEpisode.ended(now: 128))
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
        let active = MeetingSession(app: app, destination: .init(id: "!test:example", label: "Test"))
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
}
