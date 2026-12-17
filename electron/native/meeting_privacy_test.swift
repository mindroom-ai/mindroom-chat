import AVFoundation
import Darwin
import Foundation

struct MeetingPrivacyTests {
    private final class Clock { var now: TimeInterval = 0 }

    private static func session(_ clock: Clock? = nil) -> MeetingSession {
        MeetingSession(app: .init(identity: .init(pid: 42, birth: 1), bundle: "example.app", name: "App"),
                       destination: .init(id: "!test:example", label: "Test"), manual: true, usingMic: false,
                       privacy: clock.map { clock in MeetingPrivacyHold(now: { clock.now }) })
    }

    static func run() throws {
        timingAndPressure()
        try routeAndStop(discard: false)
        try routeAndStop(discard: true)
        try failedFinalDrainDiscardsBothLanes()
        watcherObservesDuringHold()
        noFlushEdges()
    }

    private static func timingAndPressure() {
        let clock = Clock(), active = session(clock)
        let stamp = active.startedAt + 80
        var gate = MeetingStretcher()
        let sentence = gate.append([Int16](repeating: 731, count: 25 * MeetingStretcher.rate), atMs: stamp)
        precondition(sentence.count == 1 && sentence[0].durationMs == 25_000)
        let short = MeetingStretch(startedAtMs: stamp + 400, samples: .init(repeating: -967, count: MeetingStretcher.minimumSamples))
        func privateOnly(_: String, _: MeetingStretch) { preconditionFailure("Private PCM bypassed hold") }
        let optOut = session()
        optOut.acceptPCM("self", short) { lane, pcm in precondition(lane == "self" && pcm.samples == short.samples) }
        clock.now = 25
        active.acceptPCM("self", sentence[0], release: privateOnly)
        clock.now = 25.25 // Fresh time at enqueue even in one drain.
        active.acceptPCM("remote", short, release: privateOnly)
        var sent = [String]()
        func send(_ lane: String, _ pcm: MeetingStretch) -> Bool {
            let expected = lane == "self" ? sentence[0] : short
            precondition(pcm.startedAtMs == expected.startedAtMs && pcm.samples == expected.samples && pcm.durationMs == expected.durationMs)
            sent.append(lane)
            return true
        }
        clock.now = 34.999
        precondition(active.releasePrivate(send) == nil && sent.isEmpty)
        clock.now = 35
        precondition(active.releasePrivate(send) == nil && sent == ["self"])
        clock.now = 35.249
        precondition(active.releasePrivate(send) == nil && sent == ["self"])
        clock.now = 35.25
        precondition(active.releasePrivate(send) == nil && sent == ["self", "remote"])

        for (pcm, limit) in [(sentence[0], 1), (short, MeetingPrivacyHold.laneItems)] {
            var hold = MeetingPrivacyHold(now: { clock.now })
            for _ in 0..<limit {
                hold.enqueue("self", pcm)
                hold.enqueue("remote", pcm)
            }
            precondition(hold.hasPending && !hold.overflowed)
            hold.enqueue("self", pcm)
            precondition(hold.overflowed && !hold.hasPending)
            hold.enqueue("remote", pcm) // Fail closed for both lanes until teardown.
            clock.now += 20
            hold.releaseReady { _, _ in preconditionFailure("Overflow released protected PCM") }
        }
    }

    private static func routeAndStop(discard: Bool) throws {
        let clock = Clock(), active = session(clock)
        let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
        let first = mach_absolute_time() - AVAudioTime.hostTime(forSeconds: 1)
        func openRoute() throws {
            let mic = try MeetingSource(format), remote = try MeetingSource(format)
            let audio = MeetingAudio(mic: mic, remote: remote)
            active.audio = audio
            // Quiet preroll, then distinct speech on the two lanes. Resampling leaves a converter tail.
            let lanes: [(MeetingSource, Float)] = [(mic, 0.125), (remote, 0.25)]
            for i in 0..<6 {
                let host = first + AVAudioTime.hostTime(forSeconds: Double(i) / 10)
                for (source, level) in lanes {
                    let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4_800)!
                    pcm.frameLength = 4_800
                    pcm.floatChannelData![0].update(repeating: i == 0 ? 0 : level, count: 4_800)
                    source.inbox.push(pcm.audioBufferList, hostTime: host)
                }
                try audio.drain { _, _ in preconditionFailure("Stretch must still be in the gate") }
            }
        }
        var completed = [(String, MeetingStretch)]()
        func accept(_ lane: String, _ stretch: MeetingStretch) {
            completed.append((lane, stretch))
            active.acceptPCM(lane, stretch) { _, _ in preconditionFailure("Final drain bypassed hold") }
        }
        try openRoute()
        try active.rebuildRoute(now: clock.now, final: accept)
        precondition(active.audio == nil && completed.count == 2)
        try openRoute()
        clock.now = 1
        var episodes = MeetingEpisodes()
        active.beginEnding(reason: "user-stop", error: nil, episodes: &episodes)
        try active.closeAudio(final: accept)
        active.privacy?.freeze()
        precondition(active.audio == nil && active.privacy?.remainingMs == 10_000 && completed.count == 4)
        var events = [String]()
        func tick(writable: Bool = true) {
            if let end = active.releasePrivate({ lane, pcm in
                if !writable { return false }
                let (source, original) = completed[events.count]
                precondition(lane == source && pcm.samples == original.samples && pcm.durationMs >= 580)
                precondition(pcm.samples.first == 0 && pcm.samples.max()! > (lane == "self" ? 3000 : 7000))
                events.append(lane)
                return true
            }) { events.append(end.reason) }
        }
        clock.now = 10.999
        tick()
        precondition(events.isEmpty, "Even the earlier route stays frozen")
        if discard { active.discardAudio(); return assertEmpty(active, clock: clock) }
        clock.now = 11
        tick(writable: false)
        precondition(events.isEmpty)
        tick()
        tick()
        precondition(events == ["remote", "self", "remote", "self", "user-stop"])
    }

    private static func failedFinalDrainDiscardsBothLanes() throws {
        let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
        let pcm = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4_800)!
        buffer.frameLength = 4_800
        let host = mach_absolute_time() - AVAudioTime.hostTime(forSeconds: 1)
        for rebuild in [false, true] {
            for inboxPending in [false, true] {
                let clock = Clock(), active = session(clock)
                let converter = MeetingBleedTests.FailingConverter(from: format, to: pcm)!
                let mic = try MeetingSource(format, converter: converter), remote = try MeetingSource(format)
                let audio = MeetingAudio(mic: mic, remote: remote)
                active.audio = audio
                let lanes: [(String, MeetingSource, Float)] = [("self", mic, 0.125), ("remote", remote, 0.25)]
                for (lane, _, level) in lanes {
                    let samples = [Int16](repeating: Int16(level * 32_768), count: MeetingStretcher.minimumSamples)
                    active.acceptPCM(lane, .init(startedAtMs: active.startedAt, samples: samples)) {
                        _, _ in preconditionFailure("Private PCM bypassed hold")
                    }
                }
                for i in 0..<6 {
                    let stamp = host + AVAudioTime.hostTime(forSeconds: Double(i) / 10)
                    for (_, source, level) in lanes {
                        buffer.floatChannelData![0].update(repeating: level, count: 4_800)
                        source.inbox.push(buffer.audioBufferList, hostTime: stamp)
                    }
                    try audio.drain { _, _ in preconditionFailure("Both stretches must still be in the gate") }
                }
                precondition(mic.hasPendingSpeech && remote.hasPendingSpeech)
                if inboxPending { mic.inbox.push(buffer.audioBufferList, hostTime: host) }
                converter.failNext = true // Fail either in the pending inbox drain or while flushing the converter tail.
                clock.now = 10
                var accepted = [String]()
                func accept(_ lane: String, _ stretch: MeetingStretch) {
                    accepted.append(lane)
                    active.acceptPCM(lane, stretch) { _, _ in preconditionFailure("Final drain bypassed hold") }
                }
                do {
                    if rebuild { try active.rebuildRoute(now: clock.now, final: accept) }
                    else {
                        var episodes = MeetingEpisodes()
                        active.beginEnding(reason: "user-stop", error: nil, episodes: &episodes)
                        try active.closeAudio(now: clock.now, final: accept)
                    }
                    preconditionFailure("A protected final drain failure must abort the session")
                } catch MeetingAudioError.failed {}
                precondition(active.audio == nil && !converter.failNext && accepted == ["remote"])
                assertEmpty(active, clock: clock)
            }
        }
    }

    private static func watcherObservesDuringHold() {
        for reason in ["user-stop", "auto-end"] {
            let clock = Clock(), active = session(clock), id = active.app.identity
            let config = MeetingConfig(enabled: true, destinations: [active.destination])
            var episodes = MeetingEpisodes()
            episodes.configure(config, idle: true)
            episodes.update(users: [id], now: 1)
            episodes.captureStarted()
            episodes.suppress(id)
            if reason == "auto-end" { episodes.update(users: [], now: 12) }

            clock.now = 20
            active.acceptPCM("self", .init(startedAtMs: active.startedAt,
                samples: .init(repeating: 1234, count: MeetingStretcher.minimumSamples))) { _, _ in
                preconditionFailure("Private PCM bypassed hold")
            }
            active.beginEnding(reason: reason, error: nil, episodes: &episodes)
            active.privacy?.freeze()
            precondition(episodes[id].dismissed == (reason == "user-stop"))
            episodes.update(users: [], now: 21)
            episodes.update(users: [id], now: reason == "user-stop" ? 29 : 21)
            precondition(!episodes.ready(id, now: 32), "Never prompt while the tail is held")

            let result: String
            if reason == "user-stop" {
                clock.now = 30
                guard let ending = active.releasePrivate({ _, _ in true }) else {
                    preconditionFailure("Expected an authorized release at the deadline")
                }
                result = ending.reason
            } else {
                active.discardAudio()
                result = "discarded"
            }
            active.finishEpisode(&episodes, reason: result)
            episodes.configure(config, idle: true)
            precondition(episodes.ready(id, now: 32), "Delivery must not suppress the next mic episode")
        }
    }

    private static func assertEmpty(_ active: MeetingSession, clock: Clock) {
        clock.now += 20
        precondition(active.privacy?.hasPending == false)
        _ = active.releasePrivate { _, _ in preconditionFailure("Discarded audio survived teardown") }
    }

    private static func noFlushEdges() {
        let clock = Clock()
        let pcm = MeetingStretch(startedAtMs: 1, samples: .init(repeating: -1234, count: MeetingStretcher.minimumSamples))
        for paused in [false, true] {
            let active = session(clock)
            active.acceptPCM("self", pcm) { _, _ in preconditionFailure("Private audio released") }
            if paused { active.setPaused(true, intentional: true) }
            // Suspension and teardown (rejection, revoked consent or permission, parent exit) share the discard path.
            active.discardAudio()
            assertEmpty(active, clock: clock)
            precondition(active.paused == paused && active.offRecord == paused)
        }
        let id = UUID().uuidString
        guard case let .discardAndEnd(decoded)? = MeetingCommand.decode(Data(#"{"type":"discardAndEnd","sessionId":"\#(id)"}"#.utf8)) else {
            preconditionFailure("Missing discard command")
        }
        precondition(decoded == id && MeetingCommand.decode(Data(#"{"type":"discardAndEnd","sessionId":"invalid"}"#.utf8)) == nil)
    }
}
