import AVFoundation
import CoreAudio
import Darwin
import Foundation

@main
struct MeetingHelperTests {
    @MainActor static func main() async throws {
        wireAndConsent()
        sideCommandsAndPressure()
        try await inputSwitchReleaseDispatch()
        inputPolicy()
        privateMicBinding()
        try externalMicPackets()
        contiguousMicClock()
        longExternalSpeechClock()
        try browserMicStop()
        try browserMicReverseHandoff()
        try browserMicOutputSwitch()
        try await browserMicDowngradeKeepsHAL()
        try browserMicCutoverPreservesSpeech()
        try await browserMicFailureKeepsRemote()
        try browserMicRebuild()
        try browserMicDrainAfterStall()
        try stalledBrowserMicStop()
        try revokedBrowserMicDoesNotFlush()
        try staleBrowserBindingRevokesBeforeEmitting()
        sleepAndActivity()
        meters()
        episodesAndScope()
        onlyWatcherAutoEndsWhenMuted()
        emptyScopeUsesAutoEndClock()
        separateSpeechAndHardCap()
        quietSpeechTail()
        try MeetingBleedTests.run()
        try routeRebuildFlushesAuthorizedAudio()
        try pauseDiscardsWithoutEmitting()
        try stopFlushesConverterTail()
        try stopSealsBothInboxesBeforePresenting()
        sealedInboxesDropLateCallbacks()
        try microphoneStreamMix()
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

    static func sideCommandsAndPressure() {
        let session = UUID().uuidString, choice = UUID().uuidString
        func command(_ session: String, _ revision: String, _ choice: String) -> MeetingCommand? {
            MeetingCommand.decode(Data(#"{"type":"set-input-device","sessionId":"\#(session)","deviceId":"\#(choice)","revision":\#(revision)}"#.utf8))
        }
        guard case let .setInputDevice(id, revision, device)? = command(session, "1", choice),
              id == session, revision == 1, device == choice else { fatalError("choice command") }
        for bad in ["0", "-1", "1.25", "9007199254740992", "true", #""1""#] {
            precondition(command(session, bad, choice) == nil)
        }
        precondition(command("not-native", "1", choice) == nil && command(session, "1", "not-a-choice") == nil)

        var budget = MeetingOutputBudget()
        precondition(!budget.reserve(513, sideLimit: 512))
        precondition(budget.reserve(512, sideLimit: 512)) // writer stalled in the side slot
        var latest = 0
        for revision in 1...10_000 {
            precondition(!budget.reserve(512, sideLimit: 512))
            latest = revision
        }
        precondition(budget.reserve(MeetingOutputBudget.reliableLimit, sideLimit: nil))
        budget.release(512, sideLimit: 512)
        precondition(!budget.reserve(10, sideLimit: 32_768)) // reliable work has precedence
        precondition(!budget.reserve(1, sideLimit: nil))
        budget.release(MeetingOutputBudget.reliableLimit, sideLimit: nil)
        precondition(latest == 10_000 && budget.reserve(32_768, sideLimit: 32_768))
        budget.release(32_768, sideLimit: 32_768)
        precondition(!budget.side && budget.reliable == 0)
    }

    @MainActor static func inputSwitchReleaseDispatch() async throws {
        for pauseBeforeAck in [false, true] {
            let active = fixtureSession(), device = UUID()
            let (audio, _, pipe, generation) = try browserMicFixture()
            active.audio = audio
            let pin = MeetingInputPin(uid: "Other Mic", transport: kAudioDeviceTransportTypeUSB)
            let lines = [
                #"{"type":"set-input-device","sessionId":"\#(active.id)","deviceId":"\#(device)","revision":1}"#,
                pauseBeforeAck ? #"{"type":"pause","sessionId":"\#(active.id)"}"# : "",
                #"{"type":"mic-closed","sessionId":"\#(active.id)","generation":"\#(generation)"}"#,
            ].map { Data($0.utf8) }
            await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                let handle: @MainActor @Sendable (MeetingCommand) -> Void = { command in
                    switch command {
                    case .setInputDevice:
                        active.rebuildRoute(now: 20, final: nil)
                        active.pin = pin
                        precondition(!pipe.released && active.repairDeadline(micPipe: pipe) == nil,
                                     "Keep stdin free while the old producer releases the input")
                    case .pause: active.paused = true
                    case .microphone(_, _, .closed):
                        precondition(pipe.released && active.pin == pin)
                        precondition(active.repairDeadline(micPipe: pipe) == (pauseBeforeAck ? nil : 23))
                        done.resume()
                    default: preconditionFailure("Unexpected microphone command")
                    }
                }
                DispatchQueue.global().async {
                    for line in lines {
                        MeetingCommand.decode(line)?.dispatch(micPipe: pipe, handle: handle)
                    }
                }
            }
        }
    }

    private static func fixtureSession() -> MeetingSession {
        MeetingSession(app: .init(identity: .init(pid: 42, birth: 100), bundle: "org.example.call", name: "Example"),
                       destination: .init(id: "!test:example", label: "Test"), manual: true, usingMic: false)
    }

    static func privateMicBinding() {
        let usb = kAudioDeviceTransportTypeUSB, bt = kAudioDeviceTransportTypeBluetooth
        let mic = MeetingInput(object: 1, uid: "pin", label: "Menu (2)", transport: usb)
        let topology = MeetingDevices(input: 1, output: 8, available: [1, 8])
        func inventory(_ labels: [AudioObjectID: [String]]?, _ input: MeetingInput = mic) -> MeetingInputInventory {
            .init(topology: topology, inputs: [input], unresolvedUIDs: [], outputTransport: nil, directions: [:], browserNames: labels)
        }
        precondition(inventory([1: ["Actual hardware name"]]).browserBinding(mic.pin) == ["Actual hardware name"])
        precondition(inventory([1: ["Actual hardware name"], 2: ["Actual hardware name"]]).browserBinding(mic.pin) == nil)
        precondition(inventory(nil).browserBinding(mic.pin) == nil)
        let reused = MeetingInput(object: 1, uid: mic.uid, label: mic.label, transport: bt)
        precondition(inventory([1: ["Actual hardware name"]], reused).browserBinding(mic.pin) == nil)
        precondition(inventory([1: ["Actual hardware name"]], reused).browserBinding(reused.pin) == nil)
    }

    static func externalMicPackets() throws {
        let generation = UUID(), current = 100.0
        func encoded(_ generation: UUID, at time: Double, _ samples: [Float]) -> Data {
            var data = withUnsafeBytes(of: generation.uuid) { Data($0) }
            func put<T>(_ value: T) { withUnsafeBytes(of: value) { data.append(contentsOf: $0) } }
            put(time.bitPattern.littleEndian); put(UInt32(48_000).littleEndian)
            put(UInt32(samples.count).littleEndian)
            for sample in samples { put(sample.bitPattern.littleEndian) }
            return data
        }
        let pcm = [Float](repeating: 0.25, count: 480)
        let bytes = encoded(generation, at: current, pcm)
        var reader = MeetingMicReader()
        precondition(reader.append(Data(bytes.prefix(17))).isEmpty)
        let frames = reader.append(Data(bytes.dropFirst(17)) + bytes)
        precondition(frames.count == 2 && !reader.invalid)
        precondition(frames[0].generation == generation && frames[0].rate == 48_000 && frames[0].samples == pcm)
        precondition(reader.append(encoded(generation, at: .nan, pcm)).isEmpty)
        precondition(reader.append(encoded(generation, at: current, [.infinity])).isEmpty)
        precondition(reader.append(encoded(generation, at: current, [1.001, -1.001, 0.25])).first?.samples == [1, -1, 0.25])
        var broken = MeetingMicReader()
        precondition(broken.append(encoded(generation, at: current, []) + bytes).isEmpty && broken.invalid)
        precondition(broken.append(bytes).isEmpty)

        var clock = MeetingMicTimeline()
        let future = frames[0]
        let clipped = clock.accept(future, generation: generation, hostOffset: 0, now: current + 0.010, cutoff: current + 0.005)
        precondition(clipped?.count == 240)
        precondition(clock.accept(future, generation: UUID(), hostOffset: 0, now: current, cutoff: nil) == nil)
        precondition(clock.accept(future, generation: generation, hostOffset: 0, now: current + 0.010, cutoff: nil) == nil,
                     "Duplicate delivery must not replay PCM")
        let afterGap = reader.append(encoded(generation, at: current + 0.030, pcm))[0]
        precondition(clock.accept(afterGap, generation: generation, hostOffset: 0, now: current + 0.040, cutoff: nil)?.gap == true)
        var handoff = MeetingMicTimeline()
        handoff.notBefore = current - 0.15
        precondition(handoff.accept(future, generation: generation, hostOffset: 0, now: current + 0.010, cutoff: nil)?.gap == true)
    }

    static func contiguousMicClock() {
        let generation = UUID(), pcm = [Float](repeating: 0.25, count: 480)
        for drift in [-0.0001, 0.0001] {
            var timeline = MeetingMicTimeline()
            for index in 0..<81_000 {
                let jitter = Double((index * 17) % 23 - 11) * 0.00004
                let time = 100 + Double(index) * 0.010 * (1 + drift) + jitter
                let packet = MeetingMicPacket(generation: generation, continuousTime: time, rate: 48_000, samples: pcm)
                let frame = timeline.accept(packet, generation: generation, hostOffset: 0, now: time + 0.01, cutoff: nil)
                precondition(frame?.count == pcm.count && frame?.gap == false,
                             "Clock drift must not lose a block or break a contiguous stretch")
            }
        }
    }

    static func longExternalSpeechClock() {
        let generation = UUID(), input = [Float](repeating: 0, count: 480)
        let silence = [Int16](repeating: 0, count: 160), voice = [Int16](repeating: 8192, count: 160)
        var timeline = MeetingMicTimeline(), gate = MeetingStretcher()
        var voicedSamples = [Int](), starts = [Int64]()
        for index in 0..<116_000 {
            let time = 100 + Double(index) * 0.010 * (1 - 0.0001)
            let packet = MeetingMicPacket(generation: generation, continuousTime: time, rate: 48_000, samples: input)
            guard let frame = timeline.accept(packet, generation: generation, hostOffset: 0, now: time + 0.010, cutoff: nil),
                  !frame.gap else { preconditionFailure("No browser block is missing or repeated") }
            // At slow drift the nominal and capture clocks diverge by 100 ms during the first utterance.
            let voiced = (100_520..<100_580).contains(index) || (110_200..<110_260).contains(index)
            let stamp = Int64((frame.start * 1000).rounded())
            for stretch in gate.append(voiced ? voice : silence, atMs: stamp, inferGaps: false) {
                voicedSamples.append(stretch.samples.filter { $0 != 0 }.count)
                starts.append(stretch.startedAtMs)
            }
        }
        precondition(voicedSamples == [9600, 9600], "Slow drift must not split and lose 600 ms speech: \(voicedSamples)")
        let expected: [Int64] = [1_104_799, 1_201_590]
        precondition(zip(starts, expected).allSatisfy { abs($0 - $1) <= 1 }, "Keep speech aligned to capture time")
    }

    private static let speaker = MeetingBleedTests.route(.init(id: 42, transport: kAudioDeviceTransportTypeHDMI,
                                                               sources: [0x6973706b], streams: [101]))
    private static let headphones = MeetingBleedTests.route(.init(id: 73, transport: kAudioDeviceTransportTypeBuiltIn,
                                                                   sources: [0x6864706e], streams: [201], jack: 1))

    private static func browserMicFixture(establish: Bool = true, output: @escaping () -> MeetingPlaybackRoute? = { speaker },
                                          monotonicNow: @escaping () -> Double = { AVAudioTime.seconds(forHostTime: mach_absolute_time()) },
                                          onRevoke: @escaping () -> Void = {},
                                          startNative: @escaping (MeetingAudio) throws -> Void = { try $0.startNativeMic() })
        throws -> (MeetingAudio, MeetingSource, MeetingMicPipe, UUID) {
        let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
        let remote = try MeetingSource(format)
        let audio = MeetingAudio(mic: try MeetingSource(format), remote: remote, playbackOutput: output, monotonicNow: monotonicNow)
        let pipe = MeetingMicPipe()
        var privateEvents = [(String, [String: Any])]()
        let session = UUID().uuidString
        let browser = MeetingBrowserLane(pipe: pipe, sessionID: session, startNative: startNative) { type, fields in
            privateEvents.append((type, fields))
            if type == "mic-revoke" { onRevoke() }
        }
        audio.browser = browser
        let binding = browserMicBinding(audio)
        try audio.drain(binding: binding) { _, _ in preconditionFailure("No speech yet") }
        precondition(privateEvents.count == 1 && privateEvents[0].0 == "mic-prepare")
        let generation = UUID(uuidString: privateEvents[0].1["generation"] as! String)!
        try browser.command(.bound, generation: UUID(), binding: binding, audio: audio, emitAudio: { _, _ in })
        precondition(privateEvents.count == 1 && audio.nativeMicRunning)
        try browser.command(.bound, generation: generation, binding: binding, audio: audio, emitAudio: { _, _ in })
        precondition(privateEvents.count == 2 && privateEvents[1].0 == "mic-open" && audio.nativeMicRunning)
        if establish {
            let time = monotonicNow() - pipe.take().hostOffset - 0.49
            pipe.push(.init(generation: generation, continuousTime: time, rate: 48_000, samples: [Float](repeating: 0, count: 480)))
            try audio.drain(binding: binding) { _, _ in preconditionFailure("No speech yet") }
            precondition(!audio.nativeMicRunning)
        }
        return (audio, remote, pipe, generation)
    }

    private static func browserMicBinding(_ audio: MeetingAudio) -> MeetingMicBinding {
        MeetingMicBinding(route: audio.id, names: ["Desk Mic"])
    }

    static func browserMicStop() throws {
        let (audio, remote, pipe, generation) = try browserMicFixture()
        let start = AVAudioTime.seconds(forHostTime: mach_continuous_time()) - 0.425
        let samples = [Float](repeating: 0.25, count: 480)
        for index in 0..<46 {
            pipe.push(.init(generation: generation, continuousTime: start + Double(index) / 100, rate: 48_000, samples: samples))
        }
        remote.inbox.pushMic([Float](repeating: 0.2, count: 24_000), count: 24_000,
                                           host: audio.monotonicNow() - 0.5, now: audio.monotonicNow())
        var order = [String](), localCount = 0
        _ = audio.close(final: { source, stretch in
            order.append(source)
            if source == "self" { localCount += stretch.samples.count }
        }, browserBinding: { browserMicBinding(audio) }, waitForMicTail: true, afterSealing: { order.append("stopping") })
        precondition(order == ["stopping", "remote", "self"])
        precondition((6401...7230).contains(localCount), "Retain the partial final frame, not post-Stop PCM: \(localCount)")
        precondition(!pipe.waitForRelease(until: Date()), "Do not reopen HAL until the renderer was closed")
        pipe.acknowledge(generation)
        precondition(pipe.waitForRelease(until: Date()))
    }

    static func browserMicReverseHandoff() throws {
        for (continuous, valid) in [(true, true), (false, true), (true, false)] {
            let now = AVAudioTime.seconds(forHostTime: mach_absolute_time())
            let native = try MeetingSource(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!)
            var route = speaker
            let (audio, _, pipe, generation) = try browserMicFixture(output: { route }, monotonicNow: { now }, startNative: { audio in
                audio.mic = native
            })
            let start = now - pipe.take().hostOffset - 0.32
            let voice = [Float](repeating: 0.25, count: 480)
            var local = [MeetingStretch]()
            func emit(_ source: String, _ stretch: MeetingStretch) {
                precondition(source == "self")
                local.append(stretch)
            }
            for index in 0..<28 {
                pipe.push(.init(generation: generation, continuousTime: start + Double(index) / 100, rate: 48_000, samples: voice))
            }
            let binding = browserMicBinding(audio)
            try audio.drain(binding: binding, emit)
            for index in 28..<30 {
                pipe.push(.init(generation: generation, continuousTime: start + Double(index) / 100, rate: 48_000, samples: voice))
            }
            route = headphones
            try audio.drain(binding: binding, emit)
            precondition(!audio.nativeMicRunning && !pipe.released && local.isEmpty)
            pipe.push(.init(generation: generation, continuousTime: start + 0.30, rate: 48_000, samples: voice))
            precondition(pipe.take().frames.isEmpty, "A revoked generation cannot extend the utterance")
            pipe.acknowledge(generation)
            try audio.browser!.command(.closed, generation: generation, binding: valid ? binding : nil, audio: audio, emitAudio: emit)
            precondition(audio.mic === native)
            let tail = [Float](repeating: 0.15, count: 14_400)
            native.inbox.pushMic(tail, count: tail.count, host: now + (continuous ? -0.01 : 0.15), now: now)
            _ = audio.close(final: emit)
            if continuous && valid {
                precondition(local.map(\.samples.count) == [9600], "Retain speech split across output switch: \(local.map(\.samples.count))")
                precondition(local[0].samples[3200] > local[0].samples[6400])
            } else {
                precondition(local.isEmpty, "Do not join speech across a capture gap or an uncertain binding")
            }
        }
    }

    static func browserMicOutputSwitch() throws {
        let now = AVAudioTime.seconds(forHostTime: mach_absolute_time())
        var route = speaker
        let (audio, _, pipe, generation) = try browserMicFixture(output: { route }, monotonicNow: { now })
        let start = now - pipe.take().hostOffset - 0.46
        let voice = [Float](repeating: 0.25, count: 480)
        for index in 0..<38 {
            pipe.push(.init(generation: generation, continuousTime: start + Double(index) / 100, rate: 48_000, samples: voice))
        }
        try audio.drain(binding: browserMicBinding(audio)) { _, _ in preconditionFailure("Short speech is still pending") }
        for index in 38..<41 {
            pipe.push(.init(generation: generation, continuousTime: start + Double(index) / 100, rate: 48_000,
                            samples: index == 40 ? Array(voice.prefix(288)) : voice))
        }
        route = headphones
        var local = [MeetingStretch]()
        try audio.drain(binding: browserMicBinding(audio)) { source, stretch in
            precondition(source == "self")
            local.append(stretch)
        }
        precondition(local.isEmpty && !audio.nativeMicRunning && pipe.take().frames.isEmpty && !pipe.released)
        _ = audio.close(final: { _, stretch in local.append(stretch) })
        precondition(local.map(\.samples.count) == [6496], "Stop while closing keeps the queued final syllable")
    }

    @MainActor static func browserMicDowngradeKeepsHAL() async throws {
        let now = AVAudioTime.seconds(forHostTime: mach_absolute_time())
        let (audio, _, pipe, generation) = try browserMicFixture(establish: false, monotonicNow: { now })
        let binding = browserMicBinding(audio), voice = [Float](repeating: 0.25, count: 14_400)
        let native = audio.mic!
        native.inbox.pushMic(voice, count: voice.count, host: now - 0.7, now: now)
        try audio.drain(binding: binding) { _, _ in preconditionFailure("Short speech is still pending") }
        await dispatchMicFailed(generation, pipe: pipe) { status in
            try! audio.browser!.command(status, generation: generation, binding: nil, audio: audio) { _, _ in
                preconditionFailure("A failed acquisition must not cut native speech")
            }
        }
        precondition(audio.nativeMicRunning && audio.mic === native)
        native.inbox.pushMic(voice, count: voice.count, host: now - 0.4, now: now)
        var samples = [Int]()
        _ = audio.close(final: { _, stretch in samples.append(stretch.samples.count) })
        precondition(samples == [9600], "A 600 ms utterance spanning a boolean downgrade must survive as one stretch")
    }

    static func browserMicCutoverPreservesSpeech() throws {
        let now = AVAudioTime.seconds(forHostTime: mach_absolute_time())
        let (audio, _, pipe, generation) = try browserMicFixture(establish: false, monotonicNow: { now })
        let start = now - pipe.take().hostOffset - 0.41
        let native = [Float](repeating: 0.25, count: 14_400), browser = [Float](repeating: 0.15, count: 480)
        audio.mic!.inbox.pushMic(native, count: native.count, host: now - 0.7, now: now)
        try audio.drain(binding: browserMicBinding(audio)) { _, _ in preconditionFailure("Short speech is still pending") }
        for index in 0...30 { // First browser frame overlaps the end of HAL capture.
            pipe.push(.init(generation: generation, continuousTime: start + Double(index) / 100, rate: 48_000, samples: browser))
        }
        try audio.drain(binding: browserMicBinding(audio)) { _, _ in preconditionFailure("Do not cut at the handoff") }
        precondition(audio.mic?.external == true)
        var local = [MeetingStretch]()
        _ = audio.close(final: { _, stretch in local.append(stretch) })
        precondition(local.count == 1 && (9599...9601).contains(local[0].samples.count), "Do not replay the overlapping frame")
        precondition(local[0].samples[4000] > local[0].samples[6000])
    }

    @MainActor static func browserMicFailureKeepsRemote() async throws {
        let (audio, remote, pipe, generation) = try browserMicFixture()
        let active = fixtureSession()
        active.audio = audio
        let start = AVAudioTime.seconds(forHostTime: mach_continuous_time()) - 0.46
        let voice = [Float](repeating: 0.25, count: 480)
        for index in 0..<44 {
            pipe.push(.init(generation: generation, continuousTime: start + Double(index) / 100, rate: 48_000, samples: voice))
        }
        remote.inbox.pushMic([Float](repeating: 0.2, count: 24_000), count: 24_000,
                             host: audio.monotonicNow() - 0.5, now: audio.monotonicNow())
        try audio.drainRemote { _, _ in preconditionFailure("Qualified remote speech is still pending") }
        precondition(remote.hasPendingSpeech)
        await dispatchMicFailed(generation, pipe: pipe) { status in
            do {
                // Browser declared its exact input ambiguous and the native mic can no longer open.
                try audio.browser!.command(status, generation: generation, binding: nil, audio: audio) { _, _ in
                    preconditionFailure("Do not flush unadmitted browser PCM")
                }
                preconditionFailure("There is no HAL device in the fixture")
            } catch is MeetingMicFailure {
                var lanes = [String]()
                active.rebuildRoute(now: 20, final: { source, stretch in
                    lanes.append(source)
                    precondition(stretch.durationMs == 500)
                }, discardMic: true)
                precondition(lanes == ["remote"] && pipe.take().frames.isEmpty)
            } catch { preconditionFailure("A microphone restart failure must not invalidate the remote lane") }
        }
    }

    @MainActor private static func dispatchMicFailed(_ generation: UUID, pipe: MeetingMicPipe,
                                                    handle: @escaping @MainActor @Sendable (MeetingMicStatus) -> Void) async {
        let session = UUID()
        let line = Data(#"{"type":"mic-failed","sessionId":"\#(session)","generation":"\#(generation)"}"#.utf8)
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            DispatchQueue.global().async {
                MeetingCommand.decode(line)!.dispatch(micPipe: pipe) { command in
                    guard case .microphone(_, _, let status) = command else { preconditionFailure("Expected microphone failure") }
                    handle(status)
                    done.resume()
                }
            }
        }
    }

    static func browserMicRebuild() throws {
        for (paused, discardMic, valid) in [(false, false, true), (false, false, false), (false, true, true), (true, false, true)] {
            let now = AVAudioTime.seconds(forHostTime: mach_absolute_time())
            let start = AVAudioTime.seconds(forHostTime: mach_continuous_time()) - 0.465
            var order = [String](), localCount = 0
            let (audio, remote, pipe, generation) = try browserMicFixture(monotonicNow: { now }, onRevoke: { order.append("revoke") })
            let active = fixtureSession()
            active.audio = audio
            active.paused = paused
            let voice = [Float](repeating: 0.25, count: 480)
            for index in 0..<43 {
                pipe.push(.init(generation: generation, continuousTime: start + Double(index) / 100, rate: 48_000, samples: voice))
            }
            // A queued final syllable ends between the stretcher's normal frame boundaries.
            pipe.push(.init(generation: generation, continuousTime: start + 0.43, rate: 48_000, samples: Array(voice.prefix(288))))
            pipe.push(.init(generation: generation, continuousTime: start + 0.47, rate: 48_000, samples: voice))
            remote.inbox.pushMic([Float](repeating: 0.2, count: 24_000), count: 24_000,
                                 host: audio.monotonicNow() - 0.5, now: audio.monotonicNow())
            active.rebuildRoute(now: 20, final: { source, stretch in
                order.append(source)
                if source == "self" { localCount += stretch.samples.count }
            }, discardMic: discardMic, browserBinding: { valid ? browserMicBinding(audio) : .init(route: UUID(), names: ["Other Mic"]) })
            precondition(active.audio == nil && active.recoverBy == (paused ? nil : 23) && pipe.take().frames.isEmpty)
            let keepTail = valid && !paused && !discardMic
            let expected = paused ? ["revoke"] : keepTail ? ["remote", "revoke", "self"] : ["revoke", "remote"]
            precondition(order == expected, "Revoke before remote teardown unless the old mic tail is eligible: \(order)")
            if keepTail {
                precondition(localCount == 6976, "Retain pre-cutoff audio including the partial frame: \(localCount)")
            }
        }
    }

    static func browserMicDrainAfterStall() throws {
        var now = AVAudioTime.seconds(forHostTime: mach_absolute_time()), revoked = false
        let (audio, _, pipe, generation) = try browserMicFixture(monotonicNow: { now }, onRevoke: { revoked = true })
        let start = now - pipe.take().hostOffset + 0.12
        let voice = [Float](repeating: 0.25, count: 480)
        for index in 0..<42 {
            pipe.push(.init(generation: generation, continuousTime: start + Double(index) / 100, rate: 48_000, samples: voice))
        }
        now += 0.55
        let binding = browserMicBinding(audio)
        try audio.drain(binding: binding) { _, _ in preconditionFailure("Speech is still pending") }
        precondition(!revoked && !audio.nativeMicRunning, "A delayed main loop must consume fresh PCM before timing out")

        now += 0.51
        pipe.push(.init(generation: generation, continuousTime: start + 0.42, rate: 48_000, samples: voice))
        var output = [MeetingStretch]()
        try audio.drain(binding: binding) { _, stretch in output.append(stretch) }
        precondition(revoked && output.map(\.samples.count) == [6720], "Stale PCM must not refresh the producer or extend speech")
    }

    static func stalledBrowserMicStop() throws {
        let (audio, _, _, _) = try browserMicFixture()
        let begin = audio.monotonicNow()
        var feedbackAt: Double?
        _ = audio.close(final: { _, _ in preconditionFailure("The stalled producer has no PCM") },
                        browserBinding: { browserMicBinding(audio) }, waitForMicTail: true,
                        afterSealing: { feedbackAt = audio.monotonicNow() })
        precondition(feedbackAt.map { $0 - begin < 0.03 } == true)
        precondition(audio.monotonicNow() - begin < 0.25, "A stalled renderer cannot hold Stop")
    }

    static func revokedBrowserMicDoesNotFlush() throws {
        let (audio, _, pipe, generation) = try browserMicFixture()
        let time = AVAudioTime.seconds(forHostTime: mach_continuous_time()) - 0.2
        let samples = [Float](repeating: 0.25, count: 480)
        pipe.push(.init(generation: generation, continuousTime: time, rate: 48_000, samples: samples))
        _ = audio.close()
        pipe.push(.init(generation: generation, continuousTime: time + 0.01, rate: 48_000, samples: samples))
        precondition(pipe.take().frames.isEmpty)
        pipe.acknowledge(generation)
        precondition(pipe.activate(UUID()))
    }

    static func staleBrowserBindingRevokesBeforeEmitting() throws {
        let now = AVAudioTime.seconds(forHostTime: mach_absolute_time())
        let native = try MeetingSource(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!)
        var order = [String]()
        let (audio, remote, pipe, generation) = try browserMicFixture(monotonicNow: { now }, onRevoke: { order.append("revoke") },
                                                                      startNative: { $0.mic = native })
        let start = now - pipe.take().hostOffset - 0.45
        let samples = [Float](repeating: 0.25, count: 480)
        for index in 0..<42 {
            pipe.push(.init(generation: generation, continuousTime: start + Double(index) / 100, rate: 48_000, samples: samples))
        }
        let remoteVoice = [Float](repeating: 0.2, count: 24_000)
        remote.inbox.pushMic(remoteVoice, count: remoteVoice.count, host: now - 1, now: now)
        try audio.drain(binding: browserMicBinding(audio)) { _, _ in preconditionFailure("Speech is still pending") }

        for index in 42..<46 {
            pipe.push(.init(generation: generation, continuousTime: start + Double(index) / 100, rate: 48_000, samples: samples))
        }
        // A gap makes the next remote drain emit a stretch.
        remote.inbox.pushMic(samples, count: samples.count, host: now, now: now)
        try audio.drain(binding: nil) { source, stretch in
            order.append(source)
            if source == "self" { precondition(stretch.samples.count == 6720, "Keep only previously admitted mic PCM") }
        }
        precondition(order == ["revoke", "remote", "self"], "Revoke before emitting any pending stretch: \(order)")
        precondition(pipe.take().frames.isEmpty && !pipe.released)

        func notifyClosed() throws {
            try audio.browser!.command(.closed, generation: generation, binding: nil, audio: audio) { _, _ in
                preconditionFailure("The admitted mic stretch was already finished")
            }
        }
        try notifyClosed()
        precondition(audio.mic == nil, "Do not reopen HAL before the pipe is released")
        pipe.acknowledge(generation)
        try notifyClosed()
        precondition(audio.mic === native, "Resume the pinned native input after release")
    }

    static func inputPolicy() {
        let usb = kAudioDeviceTransportTypeUSB, bt = kAudioDeviceTransportTypeBluetooth, le = kAudioDeviceTransportTypeBluetoothLE
        let mic = MeetingInput(object: 1, uid: "pin", label: "Desk", transport: usb)
        let duplex = MeetingInput(object: 2, uid: "headset", label: "Desk", transport: bt)
        let moved = MeetingInput(object: 5, uid: mic.uid, label: mic.label, transport: mic.transport)
        let reused = MeetingInput(object: 1, uid: "different", label: mic.label, transport: mic.transport)
        func inventory(_ inputs: [MeetingInput], output: UInt32? = nil, unresolvedUIDs: Set<String?> = []) -> MeetingInputInventory {
            MeetingInputInventory(topology: .init(input: 1, output: 3, available: [1, 2, 3, 4]), inputs: inputs,
                                  unresolvedUIDs: unresolvedUIDs, outputTransport: output, directions: [
                                      1: .init(input: true, output: false), 2: .init(input: true, output: true),
                                      3: .init(input: false, output: true), 6: .init(input: true, output: false),
                                  ])
        }
        for output in [usb, bt, nil] {
            let devices = inventory([mic, duplex], output: output)
            precondition(devices.resolve(mic.pin)?.pin.mayOpen(approval: nil) == true)
            for transport in [bt, le] {
                let pin = MeetingInputPin(uid: duplex.uid, transport: transport)
                precondition(pin.bluetooth && !pin.mayOpen(approval: nil) && !pin.mayOpen(approval: mic.pin))
                precondition(pin.mayOpen(approval: pin))
                precondition(!pin.mayOpen(approval: .init(uid: mic.uid, transport: transport)))
            }
        }
        precondition(!MeetingInputPin(uid: "virtual", transport: kAudioDeviceTransportTypeAggregate).mayOpen(approval: nil))
        let devices = inventory([mic, duplex])
        let hints: [([UInt32]?, Bool, MeetingInput?)] = [
            ([1], true, mic), ([1, 1, 3, 4], false, mic), ([1, 3], true, nil),
            ([1, 2], false, nil), ([2], false, nil), ([1, 6], true, nil), ([1, 8], false, nil),
            ([3, 4], false, nil), (nil, false, nil),
        ]
        for (list, scoped, expected) in hints {
            precondition(devices.hint(processObjects: [100, 101], excluding: 4) { _ in list.map { ($0, scoped) } } == expected)
        }
        precondition(inventory([moved, reused]).resolve(mic.pin) == moved)
        precondition(inventory([duplex, reused]).resolve(mic.pin) == nil)
        let unplugged = inventory([duplex], unresolvedUIDs: ["unreadable-headphone"])
        precondition(unplugged.confirmsLoss(of: mic.pin))
        precondition(!inventory([duplex], unresolvedUIDs: [mic.uid]).confirmsLoss(of: mic.pin))
        precondition(!inventory([duplex], unresolvedUIDs: [nil]).confirmsLoss(of: mic.pin))
        let replacement = inventory([moved, duplex], unresolvedUIDs: ["unreadable-headphone", nil])
        precondition(replacement.resolve(mic.pin) == moved && !replacement.confirmsLoss(of: mic.pin))
        let changedTransport = MeetingInput(object: mic.object, uid: mic.uid, label: mic.label, transport: bt)
        precondition(inventory([changedTransport], unresolvedUIDs: [nil]).confirmsLoss(of: mic.pin))
        precondition(meetingUniqueInputs([mic, moved, duplex], counts: [mic.uid: 2, duplex.uid: 1]) == [duplex])
        let named = meetingUniqueInputs([mic, duplex], counts: [mic.uid: 1, duplex.uid: 1])
        precondition(named.map(\.label) == ["Desk (1)", "Desk (2)"])
        precondition(MeetingInput.label("  音\n  Café\u{202E} ") == "音 Café")
        precondition(MeetingInput.label(String(repeating: "音", count: 100), suffix: " (2)").unicodeScalars.count == 80)

        let app = MeetingApp(identity: .init(pid: 42, birth: 1), bundle: "example.app", name: "App")
        let active = MeetingSession(app: app, destination: .init(id: "room", label: "Room"), manual: true, usingMic: false)
        func sample(_ list: [MeetingInput], hint: MeetingInput? = nil) {
            let devices = inventory(list)
            active.updateChoices(devices, menu: .init(devices, selected: active.pin, suggested: hint))
        }
        active.pin = mic.pin
        active.audio = MeetingAudio()
        sample([mic, duplex])
        let selection = active.live!.selected!, proposed = active.live!.choices[1].id
        precondition(active.revision == 1 && active.choice(selection, revision: 1) == mic)
        active.proposal = .init(revision: 1, id: proposed, pin: duplex.pin)
        sample([mic, duplex])
        precondition(active.revision == 1 && active.proposal != nil)
        sample([mic, duplex], hint: duplex)
        precondition(active.revision == 2 && active.proposal == nil && active.choice(proposed, revision: 1) == nil)
        precondition(active.live?.selected == selection && active.pin == mic.pin)
        // The fast timer may already have discarded and closed the route before the HAL observation.
        active.rebuildRoute(now: 20, final: nil)
        precondition(active.audio == nil && active.recoverBy == 23)
        precondition(active.observeRoute(scope: [10], inventory: unplugged, now: 21) == .disconnected)
        active.paused = true
        active.pin = nil
        active.updateChoices(unplugged, menu: .init(unplugged, selected: active.pin, suggested: nil))
        precondition(active.live?.selected == nil && active.deviceFields?["selectedId"] is NSNull)
        sample([mic, duplex])
        precondition(active.paused && active.audio == nil && active.pin == nil && active.choice(selection, revision: active.revision) == nil)
        active.pin = mic.pin // explicit paused picker selection, not an automatic replug
        sample([mic, duplex])
        precondition(active.live?.selected != selection && active.live?.route == nil)
    }

    static func sleepAndActivity() {
        for sleeping in [false, true] {
            for (running, managing, desired) in [(false, false, MeetingActivity.none), (false, true, .observing), (true, true, .recording)] {
                precondition(MeetingActivity.desired(shuttingDown: false, sleeping: sleeping, running: running, managing: managing)
                    == (sleeping ? .none : desired))
                precondition(MeetingActivity.desired(shuttingDown: true, sleeping: sleeping, running: running, managing: managing) == .none)
            }
        }
        let now = ContinuousClock().now
        var sleep = MeetingSleep()
        precondition(!sleep.wake() && sleep.suspend(continuous: now, uptime: 20))
        precondition(!sleep.suspend(continuous: now.advanced(by: .seconds(1)), uptime: 21))
        precondition(!sleep.missedWake(continuous: now.advanced(by: .seconds(8)), uptime: 28))
        precondition(sleep.missedWake(continuous: now.advanced(by: .seconds(8)), uptime: 27))
        precondition(sleep.wake() && !sleep.wake() && !sleep.sleeping)

        let app = MeetingApp(identity: .init(pid: 42, birth: 1), bundle: "example.app", name: "App")
        let active = MeetingSession(app: app, destination: .init(id: "room", label: "Room"), manual: true, usingMic: false)
        let headset = MeetingInput(object: 2, uid: "headset", label: "Headset", transport: kAudioDeviceTransportTypeBluetooth)
        let missing = MeetingInputInventory(topology: .init(input: 1, output: 1, available: [1]), inputs: [],
                                            unresolvedUIDs: [], outputTransport: nil, directions: [:])
        let present = MeetingInputInventory(topology: .init(input: 1, output: 1, available: [1, 2]), inputs: [headset],
                                            unresolvedUIDs: [], outputTransport: nil, directions: [:])
        active.pin = headset.pin
        active.interruptedBySleep = true
        active.prepareWake(now: 40)
        precondition(active.observeRoute(scope: [10], inventory: missing, now: 40) == .reconnecting)
        active.rebuildRoute(now: 40, final: nil)
        active.prepareWake(now: 42)
        precondition(active.wakeUntil == 50 && active.recoverBy == 50)
        precondition(active.observeRoute(scope: [10], inventory: missing, now: 40.25) == .reconnecting)
        guard case .available(let returned, _) = active.observeRoute(scope: [10], inventory: present, now: 41) else {
            preconditionFailure("A headset that returns during the grace period must retain its pin")
        }
        precondition(returned.pin == active.pin && !returned.pin.mayOpen(approval: nil), "Wake requires native confirmation")
        // The same deadline also covers a headset that never reappears.
        precondition(active.observeRoute(scope: [10], inventory: missing, now: 49.99) == .reconnecting)
        precondition(active.observeRoute(scope: [10], inventory: missing, now: 50) == .disconnected)
        precondition(active.observeRoute(scope: [10], inventory: nil, now: 50) == .unavailable)
        active.clearRepair()
        active.rebuildRoute(now: 60, final: nil)
        active.prepareWake(now: 62)
        precondition(active.wakeUntil == nil && active.recoverBy == 63)
        active.clearRepair()
        active.paused = true
        active.interruptedBySleep = true
        active.prepareWake(now: 70)
        active.rebuildRoute(now: 75, final: nil)
        precondition(active.wakeUntil == nil && active.recoverBy == nil && active.paused)
    }

    static func meters() {
        var gate = MeetingStretcher()
        var mic = MeetingMeter(now: 0), remote = MeetingMeter(now: 0)
        func energy(_ sample: Int16, stamp: Int64) -> Int64 {
            precondition(gate.append(Array(repeating: sample, count: 320), atMs: stamp).isEmpty)
            return gate.takeEnergy()
        }
        let dither = energy(1, stamp: 0)
        precondition(energy(-1, stamp: 20) == dither)
        let quiet = energy(5, stamp: 40), signal = energy(6, stamp: 60)
        precondition(gate.takeEnergy() == 0)
        for now in 1...17 {
            precondition(!mic.take(energy: now.isMultiple(of: 2) ? dither : quiet, now: Double(now)).silent)
            precondition(!remote.take(energy: signal, now: Double(now)).silent)
        }
        precondition(!mic.hasSignal && remote.hasSignal)
        precondition(!mic.take(energy: 0, now: 17.99).silent && mic.take(energy: 0, now: 18).silent)
        precondition(!mic.take(energy: signal, now: 18.1).silent && mic.hasSignal)
        precondition(mic.take(energy: energy(.min, stamp: 90), now: 18.2).level == 1)
        precondition(mic.take(energy: 0, now: 18.3).level > 0 && mic.take(energy: 0, now: 18.41).level == 0)
        precondition(!mic.take(energy: 0, now: 38).silent, "Don't credit unobserved sample time")
        mic = MeetingMeter(now: 40)
        precondition(!mic.hasSignal && !mic.take(energy: 0, now: 40).silent)
        _ = gate.append(Array(repeating: Int16.max, count: 320), atMs: 110)
        _ = gate.append(Array(repeating: 0, count: 320), atMs: 900)
        precondition(gate.takeEnergy() == Int64(Int16.max) * Int64(Int16.max) * 320, "A gate cut must not erase meter energy")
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
        // Whole seconds: a fractional start can round an exact time limit just below it.
        let start = ProcessInfo.processInfo.systemUptime.rounded(.up)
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
        let mic = MeetingInput(object: 1, uid: "mic", label: "Mic", transport: kAudioDeviceTransportTypeUSB)

        func session(manual: Bool = false, devices: MeetingDevices = stable) -> MeetingSession {
            let active = MeetingSession(app: app, destination: .init(id: "!test:example", label: "Test"),
                                        manual: manual, usingMic: true)
            active.scope = speaking.scope(app)!
            active.devices = devices
            active.pin = mic.pin
            active.audio = MeetingAudio()
            active.clock.setRecording(true, now: 99)
            return active
        }
        func update(_ active: MeetingSession, _ snapshot: MeetingSnapshot, _ devices: MeetingDevices,
                    pinReadable: Bool = true, now: TimeInterval = 100) -> MeetingSession.RouteObservation {
            precondition(!active.shouldAutoEnd(snapshot: snapshot, now: now))
            let inventory = MeetingInputInventory(topology: devices, inputs: pinReadable ? [mic] : [],
                                                  unresolvedUIDs: pinReadable ? [] : [mic.uid], outputTransport: nil, directions: [:])
            let observation = active.observeRoute(scope: snapshot.scope(app), inventory: inventory, now: now)
            switch observation {
            case .waitingForScope:
                if active.audio != nil { active.rebuildRoute(now: now, waitingForScope: true, final: nil) }
            case .available, .reconnecting:
                if active.recoverBy == nil { active.rebuildRoute(now: now, final: nil) }
            case .disconnected, .unavailable: preconditionFailure("Unexpected route loss")
            }
            return observation
        }

        let auto = session()
        precondition(update(auto, empty, stable, pinReadable: false) == .waitingForScope)
        precondition(update(auto, empty, stable, now: 100.25) == .waitingForScope)
        precondition(update(auto, empty, stable, now: 107.99) == .waitingForScope)
        precondition(auto.recoverBy == nil, "Confirmed empty auto scope must not start device recovery")
        precondition(auto.audio == nil && auto.clock.elapsed(now: 107.99) == 1)
        precondition(auto.shouldAutoEnd(snapshot: empty, now: 108))

        let resumed = session()
        precondition(update(resumed, empty, stable) == .waitingForScope)
        precondition(update(resumed, speaking, stable, now: 104) == .available(mic, stable))
        precondition(resumed.recoverBy == 107 && !resumed.shouldAutoEnd(snapshot: speaking, now: 108))

        let alreadyRepairing = session()
        precondition(update(alreadyRepairing, unknown, stable) == .available(mic, stable))
        precondition(update(alreadyRepairing, empty, stable, now: 103) == .waitingForScope)
        precondition(alreadyRepairing.recoverBy == 103, "Waiting must not extend a real repair deadline")
        precondition(alreadyRepairing.observeRoute(scope: [], inventory: nil, now: 103) == .unavailable)

        let afterPause: [(MeetingSnapshot, TimeInterval?)] = [(empty, nil), (speaking, 104)]
        for (snapshot, deadline) in afterPause {
            let active = session()
            active.paused = true
            active.closeAudio(now: 100)
            precondition(!active.shouldAutoEnd(snapshot: snapshot, now: 100))
            active.paused = false
            _ = update(active, snapshot, stable, now: 101)
            precondition(active.recoverBy == deadline, "Resume must use the live scope, even when the route is unchanged")
        }

        for (active, snapshot, devices) in [(session(manual: true), empty, stable), (session(), unknown, stable),
                                            (session(), empty, changed), (session(devices: unreadable), empty, unreadable)] {
            _ = update(active, snapshot, devices)
            _ = update(active, empty, stable, now: 102)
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

        for frames in [19, 20] {
            var short = MeetingStretcher()
            for i in 0..<frames { _ = short.append(speech, atMs: Int64(i * 20)) }
            precondition(short.hasPendingSpeech == (frames == 20))
            precondition(short.finish()?.durationMs == (frames == 20 ? 400 : nil))
        }
    }

    static func quietSpeechTail() {
        let size = MeetingStretcher.frameSize
        let voice = [Int16](repeating: 800, count: size)
        let quiet = [Int16](repeating: 100, count: size)
        let silence = [Int16](repeating: 0, count: size)
        for (barrier, disposition) in [(silence, MeetingStretcher.FrameDisposition.pass),
                                       (quiet, .echoCandidate), (quiet, .suppress), (quiet, .pass)] {
            var gate = MeetingStretcher()
            var output = [MeetingStretch]()
            let keep = disposition == .pass && barrier == quiet ? 15 : 5
            for frame in 0..<95 {
                let pcm = frame < 20 ? voice : (frame == 25 ? barrier : quiet)
                output += gate.append(pcm, atMs: Int64(frame * 20)) { pcm, _ in
                    (pcm, frame == 25 ? disposition : .pass)
                }
                if frame < 94 { precondition(output.isEmpty, "Quiet tail must not change the close clock") }
            }
            precondition(output.count == 1 && output[0].startedAtMs == 0)
            precondition(output[0].samples == [Int16](repeating: 800, count: 20 * size)
                         + [Int16](repeating: 100, count: keep * size))
        }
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
        buffer.frameLength = 128
        for _ in 0..<251 { inbox.push(buffer.audioBufferList, hostTime: 0) }
        precondition(inbox.take().count == 250) // Small callbacks are bounded by frames, not their count.
        buffer.frameLength = 320
        inbox.push(buffer.audioBufferList, hostTime: 0)
        inbox.seal(discard: true)
        inbox.push(buffer.audioBufferList, hostTime: 0)
        precondition(inbox.take().isEmpty)
        let finishing = MeetingAudioInbox(format)
        finishing.push(buffer.audioBufferList, hostTime: 0)
        finishing.seal(discard: false)
        finishing.push(buffer.audioBufferList, hostTime: 0)
        let final = finishing.take()
        withExtendedLifetime(final) { // The PCM buffer owns the channel pointer, also in optimized builds.
            precondition(final.count == 1 && final[0].hostTimeSec == nil && final[0].pcm.floatChannelData?[0][0] == 0.125)
        }
    }

    static func microphoneStreamMix() throws {
        func description(_ channels: Int) -> AudioStreamBasicDescription {
            let width = UInt32(channels * 4)
            return AudioStreamBasicDescription(mSampleRate: 48_000, mFormatID: kAudioFormatLinearPCM,
                                               mFormatFlags: kAudioFormatFlagsNativeFloatPacked, mBytesPerPacket: width,
                                               mFramesPerPacket: 1, mBytesPerFrame: width, mChannelsPerFrame: UInt32(channels),
                                               mBitsPerChannel: 32, mReserved: 0)
        }
        var integer = description(1)
        integer.mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked
        precondition(MeetingMicFormat([integer]) == nil)
        var otherRate = description(1)
        otherRate.mSampleRate = 44_100
        precondition(MeetingMicFormat([description(1), otherRate]) == nil)

        let frames = 2048
        func convertedLevel(_ source: MeetingSource, push: (MeetingAudioInbox) -> Void) throws -> Int {
            var output = [Int16]()
            source.observePCM = { samples, _ in output += samples }
            push(source.inbox)
            try source.drain { _ in }
            precondition(!output.isEmpty)
            return Int(output[output.count / 2])
        }
        func mix(_ channels: [Int], muteFirst: Bool = false, amplitude: Float = 0.5) throws -> Int {
            let layout = MeetingMicFormat(channels.map(description))!
            let list = AudioBufferList.allocate(maximumBuffers: channels.count)
            defer { list.unsafeMutablePointer.deallocate() }
            list.unsafeMutablePointer.pointee.mNumberBuffers = UInt32(channels.count)
            var data = [Float](repeating: 0, count: frames * channels.reduce(0, +))
            let last = channels.last!
            for frame in 0..<frames { data[data.count - frames * last + frame * last + last - 1] = amplitude }
            return try convertedLevel(MeetingSource(layout.mono!)) { inbox in
                data.withUnsafeMutableBytes { bytes in
                    var offset = 0
                    for (index, width) in channels.enumerated() {
                        let size = frames * width * 4
                        list[index] = AudioBuffer(mNumberChannels: UInt32(width), mDataByteSize: UInt32(size),
                                                  mData: muteFirst && index == 0 ? nil : bytes.baseAddress! + offset)
                        offset += size
                    }
                    var stamp = AudioTimeStamp()
                    stamp.mHostTime = mach_absolute_time()
                    stamp.mFlags = .hostTimeValid
                    inbox.push(UnsafePointer(list.unsafeMutablePointer), timestamp: stamp, mic: layout)
                }
            }
        }
        for (channels, expected) in [([4], 8192), ([1, 1], 8192), ([2, 1, 1], 8192)] {
            let actual = try mix(channels)
            guard abs(actual - expected) <= 8 else { fatalError("Mic mix \(channels): got \(actual), expected \(expected)") }
        }
        let wideMic = try mix([18], amplitude: 0.1)
        guard wideMic > 328 else { fatalError("Last channel of an 18-channel mic fell below the speech threshold: \(wideMic)") }
        let nextToNull = try mix([2, 1], muteFirst: true)
        precondition(abs(nextToNull - 16_384) <= 8)

        let stereo = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
        let buffer = AVAudioPCMBuffer(pcmFormat: stereo, frameCapacity: AVAudioFrameCount(frames))!
        buffer.frameLength = AVAudioFrameCount(frames)
        buffer.floatChannelData![0].initialize(repeating: 0, count: frames)
        buffer.floatChannelData![1].initialize(repeating: 0.5, count: frames)
        let oldLevel = try convertedLevel(MeetingSource(stereo)) { $0.push(buffer.audioBufferList, hostTime: 0) }
        let newLevel = try mix([2])
        guard abs(oldLevel - newLevel) <= 8 else { fatalError("Stereo downmix level: old \(oldLevel), new \(newLevel)") }
    }

    static func routeRebuildFlushesAuthorizedAudio() throws {
        let app = MeetingApp(identity: .init(pid: 42, birth: 100), bundle: "org.example.call", name: "Example")
        let active = MeetingSession(app: app, destination: .init(id: "!test:example", label: "Test"),
                                    manual: true, usingMic: false)
        let input = MeetingInput(object: 1, uid: "mic", label: "Mic", transport: kAudioDeviceTransportTypeUSB)
        let devices = MeetingDevices(input: 1, output: 2, available: [1, 2])
        let restored = MeetingInputInventory(topology: devices, inputs: [input], unresolvedUIDs: [],
                                             outputTransport: nil, directions: [:])
        active.pin = input.pin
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
            active.clearRepair()
            active.discardedDuringRepair = false
            active.paused = paused
            let mic = try MeetingSource(format), remote = try MeetingSource(format)
            let audio = MeetingAudio(mic: mic, remote: remote)
            active.audio = audio
            mic.inbox.push(selfPCM.audioBufferList, hostTime: first)
            remote.inbox.push(remotePCM.audioBufferList, hostTime: first)
            try audio.drain { _, _ in preconditionFailure("Speech should still be pending") }
            mic.inbox.push(selfPCM.audioBufferList, hostTime: second)
            remote.inbox.push(remotePCM.audioBufferList, hostTime: second)
            try audio.drain { _, _ in preconditionFailure("Speech should still be pending") }
            precondition(mic.hasPendingSpeech && remote.hasPendingSpeech)

            var output: [String: MeetingStretch] = [:]
            precondition(active.observeRoute(scope: [10], inventory: nil, now: 200) == .reconnecting)
            active.rebuildRoute(now: 200, final: permitted ? { source, stretch in
                precondition(output.updateValue(stretch, forKey: source) == nil)
            } : nil)
            precondition(active.audio == nil)
            precondition(active.recoverBy == (paused ? nil : 203))
            if permitted && !paused {
                precondition(output.count == 2 && output["self"]?.durationMs == 480 && output["remote"]?.durationMs == 480)
                precondition(output["self"]!.samples.max()! < output["remote"]!.samples.max()!)
                precondition(!active.discardedDuringRepair)
                precondition(active.observeRoute(scope: [10], inventory: restored, now: 200.25) == .available(input, devices))
            } else {
                precondition(output.isEmpty && active.discardedDuringRepair)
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
            let discardedSpeech = active.closeAudio(final: { _, _ in preconditionFailure("Pause must never emit audio") })
            precondition(discardedSpeech == expected, "Report only speech long enough for Stop")
            precondition(active.audio == nil)
            let afterStop = active.closeAudio(final: { _, _ in preconditionFailure("Stop while paused must never emit audio") })
            precondition(!afterStop)
        }
    }

    static func stopSealsBothInboxesBeforePresenting() throws {
        let active = MeetingSession(app: .init(identity: .init(pid: 42, birth: 100), bundle: "org.example.call", name: "Example"),
                                    destination: .init(id: "!test:example", label: "Test"), manual: true, usingMic: false)
        let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
        let mic = try MeetingSource(format), remote = try MeetingSource(format)
        active.audio = MeetingAudio(mic: mic, remote: remote, bleedEnabled: false)
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 7_680)!
        buffer.frameLength = 7_680 // 480 ms of voiced synthetic PCM.
        for i in 0..<7_680 { buffer.floatChannelData![0][i] = 0.125 }
        let late = mach_absolute_time() - AVAudioTime.hostTime(forSeconds: 0.48)
        let first = late - AVAudioTime.hostTime(forSeconds: 0.48)
        for inbox in [mic.inbox, remote.inbox] { inbox.push(buffer.audioBufferList, hostTime: first) }

        var presented = false
        var durations = [String: [Int]]()
        active.closeAudio(final: { source, stretch in
            precondition(presented, "Stopping feedback must precede the final stretches")
            durations[source, default: []].append(stretch.durationMs)
        }, afterSealing: {
            precondition(!presented)
            presented = true
            // Device callbacks may still fire while the stopping UI is being redrawn.
            for inbox in [mic.inbox, remote.inbox] { inbox.push(buffer.audioBufferList, hostTime: late) }
        })
        guard presented, durations == ["self": [480], "remote": [480]] else {
            FileHandle.standardError.write(Data("FAIL: Stop flushed PCM accepted during feedback: \(durations)\n".utf8))
            exit(1)
        }

        // A paused or reconnecting session with no audio still shows stopping.
        presented = false
        active.closeAudio(afterSealing: { presented = true })
        precondition(presented)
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
            _ = audio.close(final: { _, stretch in durations.append(stretch.durationMs) })
            precondition(durations == [1_000] || durations == [980], "\(rate) Hz Stop lost converter tail: \(durations)")
        }
    }
}
