import AVFoundation
import CoreAudio
import Darwin
import Foundation
import ObjectiveC

enum MeetingBleedTests {
    private static let size = MeetingStretcher.frameSize
    private static let rate = Double(MeetingStretcher.rate)
    private static let start = 20 * size
    private static let lag = 937
    private static let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: rate, channels: 1, interleaved: true)!
    private static let host = mach_absolute_time() - AVAudioTime.hostTime(forSeconds: 10)
    private static let epoch = AVAudioTime.seconds(forHostTime: host)
    private static let builtInRoute = route(.init(id: 42, transport: kAudioDeviceTransportTypeBuiltIn, sources: [0x6973706b], streams: [101]))

    static func route(_ outputs: MeetingPlaybackRoute.Output...) -> MeetingPlaybackRoute {
        MeetingPlaybackRoute(scope: [1], read: { _ in outputs.map(\.id) }) { id in outputs.first { $0.id == id } }!
    }

    static func run() throws {
        try halfSilentOnset()
        dispositionBeforeStorage()
        bleedVetoes()
        speakerRoutes()
        ambiguousOutputObservation()
        try observablePlaybackOutputs()
        try cleanEcho()
        try pausedAndReflectedEcho()
        try localInterruptions()
        try shortDoubleTalkInOpenStretch()
        try bleedRouteActivation()
        try invalidRemoteHostTime()
        try remoteConverterFailure()
        try bleedConverterClock()
    }

    private static func speech(_ count: Int, seed: UInt64 = 173) -> [Int16] {
        var state = seed, smooth = 0
        return (0..<count).map { i in
            state = state &* 6364136223846793005 &+ 1
            smooth = (3 * smooth + Int(Int16(bitPattern: UInt16(truncatingIfNeeded: state >> 48)))) / 4
            return Int16(smooth * (3 + (i / 907) % 4) / 5)
        }
    }

    private static func bleedVetoes() {
        let size = MeetingStretcher.frameSize, lag = 937, epoch = 50.0
        let zeros = [Int16](repeating: 0, count: size)
        func time(_ i: Int) -> Double { epoch + Double(i * size) / 16_000 }
        let reference = speech(size * 48)
        var tonal = reference, overloaded = reference, repeated = reference
        // A tone starts just after lock acquisition, at the delayed reference window.
        let onset = 24 * size - lag
        overloaded[onset + 42] = 32_050
        repeated.replaceSubrange(onset - 4 * size..<onset - 3 * size, with: reference[onset..<onset + size])
        for i in onset..<onset + size * 8 { tonal[i] = Int16(12_000 * sin(Double(i) * 2 * .pi / 32)) }
        func echo(_ i: Int, _ delay: Int = lag, signal: [Int16]? = nil) -> [Int16] {
            (signal ?? reference)[(i * size - delay)..<((i + 1) * size - delay)].map { $0 / 2 }
        }
        func locked(_ delay: Int = lag, signal: [Int16]? = nil) -> MeetingBleedGate {
            let gate = MeetingBleedGate()
            gate.setRoute(builtInRoute, confirmedAt: epoch)
            gate.reference(signal ?? reference, at: epoch)
            for i in 20..<24 {
                precondition(gate.classify(echo(i, delay, signal: signal), at: time(i)) == (i == 23 ? .suppress : .echoCandidate), "lag \(delay), frame \(i)")
            }
            return gate
        }
        _ = locked(0)
        _ = locked(4_000)
        precondition(locked(signal: tonal).classify(echo(24, signal: tonal), at: time(24)) == .pass, "Tone after lock")
        precondition(locked(signal: repeated).classify(echo(24), at: time(24)) == .pass, "A distant secondary peak also breaks lock")
        precondition(locked(signal: overloaded).classify(echo(24, signal: overloaded), at: time(24)) == .pass, "Overloaded reference")
        precondition(locked().classify(echo(34), at: time(34)) == .echoCandidate, "Mic gap cannot reuse a lock")
        let clipped = echo(24).map { $0 > 0 ? Int16.max : Int16.min }
        let doubleTalk = locked(), quietVoice = speech(10 * size, seed: 419)
        for i in 24..<34 {
            let offset = (i - 24) * size
            let mixed = zip(echo(i), quietVoice[offset..<offset + size]).map { $0 + $1 / 30 }
            precondition(doubleTalk.classify(mixed, at: time(i)) == .pass, "Quiet double talk must pass immediately, without hangover")
        }
        for (pcm, stamp) in [(zeros, time(24)), (speech(size, seed: 5), time(24)),
                             (clipped, time(24)), (echo(24).map { $0 * 2 }, time(24)), (echo(24).map { -$0 }, time(24)),
                             (echo(24), nil), (echo(24), .nan), (echo(24), .infinity), (echo(24), 0)] {
            precondition(locked().classify(pcm, at: stamp) == .pass)
        }
        let mismatch = locked()
        precondition(mismatch.classify(zeros, at: time(24)) == .pass)
        precondition(mismatch.classify(echo(25), at: time(25)) == .echoCandidate, "Mic-only silence must lose the lock")
        var paused = reference
        for i in onset..<onset + size { paused[i] = paused[i] < 0 ? -110 : 110 }
        let pauseLock = locked(signal: paused)
        precondition(pauseLock.classify(echo(24, signal: paused), at: time(24)) == .pass, "A quiet aligned frame must pass")
        precondition(pauseLock.classify(echo(25, signal: paused), at: time(25)) == .suppress)
        let changedGain = locked(signal: paused)
        _ = changedGain.classify(echo(24, signal: paused), at: time(24))
        precondition(changedGain.classify(echo(25, signal: paused).map { $0 * 2 }, at: time(25)) == .pass,
                     "Renew the match checks after a quiet pause")
        let late = MeetingBleedGate()
        late.setRoute(builtInRoute, confirmedAt: epoch)
        late.reference(Array(reference[..<onset]), at: epoch)
        for i in 20..<24 { precondition(late.classify(echo(i), at: time(i)) == (i == 23 ? .suppress : .echoCandidate)) }
        precondition(late.classify(echo(24), at: time(24)) == .pass, "Do not wait for the missing delayed window")
        let gap = locked()
        gap.reference(reference, at: epoch + 5)
        precondition(gap.classify(echo(24), at: time(24)) == .pass, "Missing old reference must pass immediately")
        gap.reference(reference, at: nil)
        precondition(gap.classify(echo(24), at: time(24) + 5) == .pass, "Missing remote host time invalidates the ring")

        let tone = MeetingBleedGate()
        tone.setRoute(builtInRoute, confirmedAt: epoch)
        tone.reference(tonal, at: epoch)
        for i in 24..<31 { precondition(tone.classify(echo(i, signal: tonal), at: time(i)) == .pass, "Ambiguous tonal peaks must not acquire") }
        for delay in [-319, 4_039] {
            let gate = MeetingBleedGate()
            gate.setRoute(builtInRoute, confirmedAt: epoch)
            gate.reference(reference, at: epoch)
            for i in 16..<22 { precondition(gate.classify(echo(i, delay), at: time(i)) == .pass, "Out-of-range lag") }
        }
    }

    private static func pushPCM(_ lane: MeetingSource, _ samples: ArraySlice<Int16>, at index: Int, hostTimeValid: Bool = true) {
        var i = 0
        while i < samples.count {
            let n = min(samples.count - i, i.isMultiple(of: 2) ? 223 : 617)
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(n))!
            buffer.frameLength = AVAudioFrameCount(n)
            for j in 0..<n { buffer.int16ChannelData![0][j] = samples[samples.startIndex + i + j] }
            var stamp = AudioTimeStamp()
            stamp.mHostTime = host + AVAudioTime.hostTime(forSeconds: Double(index + i) / rate)
            if hostTimeValid { stamp.mFlags = .hostTimeValid }
            lane.inbox.push(buffer.audioBufferList, timestamp: stamp)
            i += n
        }
    }

    private static func runPCM(_ selfPCM: [Int16], reference: [Int16], stop: Bool = false,
                               enabled: Bool = true, remoteFirst: Bool = false, pollHAL: Bool = false) throws
        -> (drained: [String: [MeetingStretch]], stopped: [String: [MeetingStretch]], micLevels: [Double], worstMs: Double) {
        precondition(selfPCM.count == reference.count - start)
        let mic = try MeetingSource(format), remote = try MeetingSource(format)
        mic.beginMeter(now: 0); remote.beginMeter(now: 0)
        #if !MEETING_TEST_NO_HAL
        let sampleScope = pollHAL ? Array((meetingProcessObjects() ?? []).prefix(1)) : []
        let defaultOutput = pollHAL ? MeetingDevices(excluding: nil).output : nil
        #endif
        let audio = MeetingAudio(mic: mic, remote: remote, bleedEnabled: enabled, playbackOutput: {
            #if !MEETING_TEST_NO_HAL
            // Measure the production HAL lookup without opening a process tap or depending on the Mac's route.
            if pollHAL, meetingPlaybackRoute(for: sampleScope) == nil {
                _ = defaultOutput.flatMap(meetingPlaybackOutput)
            }
            #endif
            return builtInRoute
        }, monotonicNow: { epoch })
        var drained = [String: [MeetingStretch]](), stopped = [String: [MeetingStretch]]()
        var micLevels = [Double](), worstMs = 0.0
        pushPCM(remote, reference[..<start], at: 0)
        try audio.drain { _, _ in preconditionFailure("Only 20 reference frames queued") }
        for i in stride(from: start, to: reference.count, by: 5 * size) {
            let end = min(i + 5 * size, reference.count)
            if remoteFirst { pushPCM(remote, reference[i..<end], at: i) }
            pushPCM(mic, selfPCM[i - start..<end - start], at: i)
            if !remoteFirst { pushPCM(remote, reference[i..<end], at: i) }
            if stop && end == reference.count { break } // Stop must drain both live inboxes too.
            let before = ProcessInfo.processInfo.systemUptime
            try audio.drain { drained[$0, default: []].append($1) }
            worstMs = max(worstMs, (ProcessInfo.processInfo.systemUptime - before) * 1000)
            let meters = audio.takeMeters(now: Double(i - start) / rate)
            micLevels.append(meters.mic.level)
        }
        _ = audio.close(final: { stopped[$0, default: []].append($1) })
        return (drained, stopped, micLevels, worstMs)
    }

    private static func echo(_ reference: [Int16], until end: Int) -> [Int16] {
        reference[start - lag..<end - lag].map { $0 / 2 }
    }

    private static func silence(_ frames: Int) -> [Int16] { [Int16](repeating: 0, count: frames * size) }

    private static func dispositionBeforeStorage() {
        var stretcher = MeetingStretcher()
        let echo = [Int16](repeating: 4_000, count: size), local = speech(20 * size)
        _ = stretcher.append(echo, atMs: 0) { pcm, _ in (pcm, .echoCandidate) }
        precondition(stretcher.takeEnergy() == Int64(size * 4_000 * 4_000))
        _ = stretcher.append(echo, atMs: 20) { pcm, _ in (pcm, .suppress) }
        precondition(stretcher.takeEnergy() == 0)
        _ = stretcher.append(local, atMs: 40)
        precondition(stretcher.finish()?.samples == echo + silence(1) + local, "Only suppression may zero preroll PCM")
    }

    private static func speakerRoutes() {
        let builtIn = kAudioDeviceTransportTypeBuiltIn, speaker: UInt32 = 0x6973706b, headphones: UInt32 = 0x6864706e
        func output(_ sources: [UInt32]?, _ transport: UInt32 = kAudioDeviceTransportTypeBuiltIn,
                    streams: [AudioObjectID] = [101], jack: UInt32? = nil) -> MeetingPlaybackRoute.Output {
            .init(id: 42, transport: transport, sources: sources, streams: streams, jack: jack)
        }
        let speakers = MeetingPlaybackRoute(scope: [1, 2], read: { $0 == 1 ? [] : [42] }) { id in
            precondition(id == 42, "The selected app can override the default output")
            return output([speaker])
        }
        precondition(speakers == builtInRoute && builtInRoute.confirmedSpeaker && builtInRoute.builtInSpeaker)
        let jack = route(output([speaker], jack: 1))
        precondition(jack != speakers && !jack.confirmedSpeaker)
        precondition(route(output([speaker], streams: [102])) != speakers, "Changing stream identity invalidates evidence")
        for display in [kAudioDeviceTransportTypeHDMI, kAudioDeviceTransportTypeDisplayPort] {
            precondition(!route(output(nil, display)).confirmedSpeaker)
            let displaySpeaker = route(output([speaker], display))
            precondition(displaySpeaker.confirmedSpeaker && !displaySpeaker.builtInSpeaker)
            precondition(!route(output([headphones], display)).confirmedSpeaker)
        }
        precondition(MeetingPlaybackRoute(scope: [1, 2], read: { $0 == 1 ? [42] : nil }) { _ in output([speaker]) } == nil)
        precondition(MeetingPlaybackRoute(scope: [1], read: { _ in [42] }) { _ in output([speaker], streams: []) } == nil)
        let ambiguous: [([UInt32]?, [AudioObjectID])] = [([headphones], [101]), ([speaker, headphones], [101]), ([speaker], [101, 102]), (nil, [101])]
        for (sources, streams) in ambiguous {
            precondition(!route(output(sources, builtIn, streams: streams)).confirmedSpeaker)
        }
        for transport in [kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE,
                          kAudioDeviceTransportTypeAirPlay, kAudioDeviceTransportTypeAggregate,
                          kAudioDeviceTransportTypeVirtual, kAudioDeviceTransportTypeUSB] {
            precondition(!route(output([speaker], transport)).confirmedSpeaker)
        }
        let usb = MeetingPlaybackRoute.Output(id: 73, transport: kAudioDeviceTransportTypeUSB, sources: nil, streams: [201])
        let mixed = route(output([speaker, headphones], streams: [101, 102]), usb)
        let reordered = MeetingPlaybackRoute(scope: [2, 1], read: { $0 == 1 ? [73, 42] : [73] }) { id in
            id == usb.id ? usb : output([headphones, speaker], streams: [102, 101])
        }
        precondition(reordered == mixed && !mixed.confirmedSpeaker, "Ordering and duplicate process routes are not playback changes")
    }

    private static func ambiguousOutputObservation() {
        func time(_ frame: Int) -> Double { epoch + Double(frame * size) / rate }
        let reference = speech(start + 30 * size)
        let gate = MeetingBleedGate()
        gate.setRoute(builtInRoute, confirmedAt: epoch)
        gate.reference(reference, at: epoch)
        for frame in 20..<27 {
            let samples = (0..<size).map { i -> Int16 in
                let offset = frame * size - lag + i
                return reference[offset] / 2 + reference[offset - 41] / 5
            }
            precondition(gate.classify(samples, at: time(frame), observing: true) == .pass,
                         "The coupling observer must not change unprocessed microphone PCM")
        }
        precondition(gate.couplingConfirmed)
        gate.setRoute(nil, confirmedAt: time(27))
        gate.setRoute(builtInRoute, confirmedAt: time(27))
        precondition(!gate.couplingConfirmed)
    }

    private static func observablePlaybackOutputs() throws {
        let display = MeetingPlaybackRoute.Output(id: 42, transport: kAudioDeviceTransportTypeHDMI, sources: nil, streams: [101])
        let speaker = MeetingPlaybackRoute.Output(id: 42, transport: display.transport, sources: [0x6973706b], streams: display.streams)
        let jack = MeetingPlaybackRoute.Output(id: 73, transport: kAudioDeviceTransportTypeBuiltIn, sources: [0x6864706e], streams: [201], jack: 1)
        let mixed = route(speaker, jack)
        let incomplete = MeetingPlaybackRoute(scope: [1, 2], read: { $0 == 1 ? [42] : [73] }) { $0 == 42 ? speaker : nil }
        let end = start + 30 * size
        let reference = speech(end)
        // The same headphone-labelled jack can feed closed headphones or powered speakers.
        for (route, coupled) in [(route(display), false), (route(jack), false), (route(jack), true),
                                 (mixed, false), (mixed, true), (incomplete, true)] {
            var playback = route
            let mic = try MeetingSource(format), remote = try MeetingSource(format)
            let audio = MeetingAudio(mic: mic, remote: remote, playbackOutput: { playback }, monotonicNow: { epoch })
            var events = [String]()
            audio.browser = MeetingBrowserLane(pipe: MeetingMicPipe(), sessionID: UUID().uuidString) { type, _ in events.append(type) }
            let local = coupled ? echo(reference, until: end) : speech(end - start, seed: 419)
            let binding = MeetingMicBinding(route: audio.id, names: ["Desk Mic"])
            var output = [Int16]()
            pushPCM(remote, reference[..<start], at: 0)
            try audio.drain(binding: binding) { _, _ in preconditionFailure("Only the reference preroll is present") }
            for index in stride(from: start, to: end, by: 5 * size) {
                let next = index + 5 * size
                pushPCM(mic, local[(index - start)..<(next - start)], at: index)
                pushPCM(remote, reference[index..<next], at: index)
                try audio.drain(binding: binding) { if $0 == "self" { output += $1.samples } }
            }
            let expected = route != nil && coupled
            precondition(audio.observedCoupling == expected && events == (expected ? ["mic-prepare"] : []),
                         "Known outputs, including mixed routes, must prove coupling before preparation")
            if route == mixed && coupled {
                playback = Self.route(display, jack)
                audio.pollPlayback()
                precondition(!audio.observedCoupling, "Changing a source on the same outputs invalidates evidence")
            }
            _ = audio.close(final: { if $0 == "self" { output += $1.samples } })
            precondition(output == local, "Keep microphone PCM exact while observing the connector")
        }
    }

    private static func cleanEcho() throws {
        let end = start + 55 * size
        let reference = speech(end), mic = echo(reference, until: end)
        let expectedWall = Int64((Date().timeIntervalSince1970 -
            AVAudioTime.seconds(forHostTime: mach_absolute_time() - host)) * 1000)
        let expected = MeetingStretch(startedAtMs: expectedWall, samples: reference)
        for stop in [false, true] {
            let tail = stop ? [] : silence(80)
            let bypass = try runPCM(mic + tail, reference: reference + tail, stop: stop, enabled: false)
            precondition((stop ? bypass.stopped : bypass.drained)["self"]?.map(\.samples) == [mic])
            let baseline = (stop ? bypass.stopped : bypass.drained)["remote"]![0]
            for remoteFirst in [false, true] {
                let gated = try runPCM(mic + tail, reference: reference + tail, stop: stop, remoteFirst: remoteFirst)
                precondition(gated.drained["self"] == nil && gated.stopped["self"] == nil)
                let remote = (stop ? gated.stopped : gated.drained)["remote", default: []]
                precondition(remote.count == 1 && remote[0].wav == expected.wav && remote[0].wav == baseline.wav)
                // The host time is projected onto Date separately, with millisecond rounding.
                precondition(abs(remote[0].startedAtMs - expected.startedAtMs) <= 2)
                precondition(abs(remote[0].startedAtMs - baseline.startedAtMs) <= 1)
            }
        }
        #if MEETING_TEST_NO_HAL
        let routes = [false]
        #else
        let routes = [false, true]
        #endif
        for pollHAL in routes {
            let timing = try runPCM(mic, reference: reference, pollHAL: pollHAL)
            precondition(timing.drained["self"] == nil && timing.stopped["self"] == nil)
            let mode = pollHAL ? "HAL polling" : "injected route"
            let report = String(format: "Meeting bleed (5 frames per drain, %@): worst %.3f ms", mode, timing.worstMs)
            guard timing.worstMs < 20 else { fatalError(report) }
            print(report)
        }
    }

    private static func halfSilentOnset() throws {
        let end = start + 50 * size
        var reference = speech(end)
        // The reference clock is continuous, but the first delayed mic window straddles the onset.
        reference.replaceSubrange(start - lag..<start - lag + size / 2,
                                  with: repeatElement(0, count: size / 2))
        let mic = echo(reference, until: end)
        for stop in [false, true] {
            let tail = stop ? [] : silence(80)
            let output = try runPCM(mic + tail, reference: reference + tail, stop: stop)
            guard output.drained["self"] == nil && output.stopped["self"] == nil else {
                fatalError("Half-silent echo onset emitted a self stretch (Stop: \(stop))")
            }
        }
        let gate = MeetingBleedGate()
        gate.setRoute(builtInRoute, confirmedAt: epoch)
        gate.reference(reference, at: epoch)
        for i in 0..<4 {
            let pcm = Array(mic[i * size..<(i + 1) * size])
            let disposition = gate.classify(pcm, at: epoch + Double(start + i * size) / rate)
            guard disposition == (i == 3 ? .suppress : .echoCandidate) else {
                fatalError("Half-silent onset delayed acquisition at frame \(i): \(disposition)")
            }
        }
    }

    private static func pausedAndReflectedEcho() throws {
        // At half gain, ±300 reference PCM is below the mic voice floor but can still trigger a failed match.
        let cases: [(Int, Int16, Int)] = [(6, 0, 8), (6, 110, 8), (30, 0, 8), (30, 110, 8), (30, 300, 12)]
        for (pauseFrames, amplitude, burstCount) in cases {
            let strideFrames = 10 + pauseFrames, end = start + burstCount * strideFrames * size
            let pausePCM = speech(pauseFrames * size).map { $0 < 0 ? -amplitude : amplitude }
            var bursts = speech(end)
            for i in 0..<burstCount {
                let pause = start + (i * strideFrames + 10) * size - lag
                bursts.replaceSubrange(pause..<pause + pausePCM.count, with: pausePCM)
            }
            let mic = echo(bursts, until: end)
            let durations = try [true, false].map { stop in
                let tail = stop ? [] : silence(80)
                let output = try runPCM(mic + tail, reference: bursts + tail, stop: stop)
                return ((output.drained["self"] ?? []) + (output.stopped["self"] ?? [])).map(\.durationMs)
            }
            guard durations.allSatisfy(\.isEmpty) else {
                fatalError("\(pauseFrames * 20) ms pauses at ±\(amplitude) emitted self audio (Stop, drain): \(durations)")
            }
        }

        // A second delayed reflection raises the residual without introducing a local voice.
        for (rms, frames) in [(250.0, 50), (700.0, 10)] {
            let end = start + frames * size
            let reference = speech(end + 80 * size)
            let reflected = stride(from: start, to: end, by: size).flatMap { offset -> [Int16] in
                let frame = (offset..<offset + size).map { i in
                    Double(reference[i - lag]) + 0.4 * Double(reference[i - lag - 53])
                }
                let level = sqrt(frame.reduce(0) { $0 + $1 * $1 } / Double(size))
                return frame.map { Int16($0 * rms / level) }
            }
            for enabled in [false, true] {
                let output = try runPCM(reflected + silence(80), reference: reference, enabled: enabled)
                precondition(output.drained["self"] == nil && output.stopped["self"] == nil,
                             "Do not admit \(frames * 20) ms of reflected echo at \(rms) RMS (gate: \(enabled))")
            }
        }
    }

    private static func localInterruptions() throws {
        // Start over silence or after established echo; neither should have opened a self stretch.
        for startsPlayback in [true, false] {
            for voiceDominates in [true, false] {
                let onset = start + (startsPlayback ? 15 : 95) * size, end = onset + 20 * size
                let voice = speech(end - onset, seed: 419)
                let local = voiceDominates ? voice : voice.map { $0 / 30 }
                var reference = speech(end + 85 * size).map { voiceDominates ? $0 / 4 : $0 }
                if startsPlayback {
                    reference.replaceSubrange(0..<onset - lag, with: repeatElement(0, count: onset - lag))
                }
                var mic = echo(reference, until: reference.count)
                let range = onset - start..<end - start
                let mixed = zip(mic[range], local).map(+)
                mic.replaceSubrange(range, with: mixed)
                for stop in [true, false] {
                    let limit = stop ? end : reference.count
                    let output = try runPCM(Array(mic.prefix(limit - start)), reference: Array(reference.prefix(limit)), stop: stop)
                    let stretches = (stop ? output.stopped : output.drained)["self"]
                    precondition((stop ? output.drained : output.stopped)["self"] == nil)
                    precondition(stretches?.map(\.samples) == [silence(15) + mixed],
                                 "Keep 400 ms of local PCM exactly (before lock: \(startsPlayback), dominant: \(voiceDominates))")
                }
            }
        }
    }

    private static func shortDoubleTalkInOpenStretch() throws {
        let lead = 25..<45, interruption = 60..<70, last = 85..<90
        let end = start + last.upperBound * size
        let reference = speech(end), clean = echo(reference, until: end)
        let voice = speech(clean.count, seed: 419)
        func samples(_ frames: Range<Int>) -> Range<Int> { frames.lowerBound * size..<frames.upperBound * size }
        let short = samples(interruption)
        let mixed = zip(clean[short], voice[short]).map { $0 + $1 / 30 }
        var alone = clean
        alone.replaceSubrange(short, with: mixed)
        var open = alone
        for frames in [lead, last] { open.replaceSubrange(samples(frames), with: voice[samples(frames)]) }
        for stop in [true, false] {
            let tail = stop ? [] : silence(80)
            let standalone = try runPCM(alone + tail, reference: reference + tail, stop: stop)
            precondition(standalone.drained["self"] == nil && standalone.stopped["self"] == nil, "200 ms cannot qualify alone")
            let output = try runPCM(open + tail, reference: reference + tail, stop: stop)
            precondition((stop ? output.drained : output.stopped)["self"] == nil)
            let stretches = (stop ? output.stopped : output.drained)["self", default: []]
            let offset = (lead.lowerBound - 15) * size
            precondition(stretches.count == 1 && stretches[0].samples.count == open.count - offset)
            let pcm = stretches[0].samples
            precondition(Array(pcm[short.lowerBound - offset..<short.upperBound - offset]) == mixed)
            let lockedEcho = samples(55..<60)
            precondition(pcm[lockedEcho.lowerBound - offset..<lockedEcho.upperBound - offset].allSatisfy { $0 == 0 })
            precondition(output.micLevels[55 / 5] == 0, "Meter must also see zeroed echo inside the stretch")
        }
    }

    private static func bleedRouteActivation() throws {
        let lag = 137, transition = 45 * size
        let reference = speech(transition + 10 * size)
        var echo = reference[(start - lag)..<(reference.count - lag)].map { $0 / 2 }
        // End with local speech so Stop keeps the preceding (zeroed) echo inside the stretch.
        echo.replaceSubrange(echo.count - size..<echo.count, with: speech(size, seed: 419))
        for stopOnChange in [false, true] {
            let mic = try MeetingSource(format), remote = try MeetingSource(format)
            var output: MeetingPlaybackRoute?, now = AVAudioTime.seconds(forHostTime: host), samples: [Int16]?
            let audio = MeetingAudio(mic: mic, remote: remote, playbackOutput: { output }, monotonicNow: { now })
            func emit(_ lane: String, _ stretch: MeetingStretch) {
                if lane == "self" { precondition(samples == nil); samples = stretch.samples }
            }
            func push(_ from: Int, _ to: Int) {
                pushPCM(mic, echo[(from - start)..<(to - start)], at: from)
                pushPCM(remote, reference[from..<to], at: from)
            }
            pushPCM(remote, reference[..<start], at: 0)
            push(start, transition - 5 * size)
            try audio.drain(emit)
            push(transition - 5 * size, transition)
            output = builtInRoute // Headphones unplugged after both inboxes filled, but before drain or Stop.
            now = AVAudioTime.seconds(forHostTime: host + AVAudioTime.hostTime(forSeconds: Double(transition) / 16_000))
            if !stopOnChange {
                try audio.drain(emit)
                push(transition, reference.count)
            }
            _ = audio.close(final: emit)
            let queued = transition - start
            precondition(samples?.prefix(queued) == echo.prefix(queued), "Never suppress pre-confirmation mic PCM")
            if !stopOnChange {
                // The first post-confirmation mic frame still needs pre-confirmation reference,
                // so it cannot be the first of the four consecutive matches needed to suppress.
                let firstFour = queued + 4 * size, reacquired = queued + 8 * size
                precondition(samples?.prefix(firstFour) == echo.prefix(firstFour))
                precondition(samples![reacquired..<reacquired + size].allSatisfy { $0 == 0 },
                             "Reacquire only from post-confirmation mic and reference samples")
            }
        }
    }

    private static func invalidRemoteHostTime() throws {
        let remote = try MeetingSource(format)
        let pcm = speech(start)
        let expectedStart = Int64((Date().timeIntervalSince1970 -
            AVAudioTime.seconds(forHostTime: mach_absolute_time() - host)) * 1000)
        pushPCM(remote, pcm[...], at: 0, hostTimeValid: false)
        var observed = 0
        remote.observePCM = { samples, time in
            precondition(time == nil, "Invalid host time must not enter the echo reference")
            observed += samples.count
        }
        try remote.drain { _ in preconditionFailure("Remote speech still pending") }
        precondition(observed == pcm.count)

        pushPCM(remote, pcm[...], at: start)
        remote.observePCM = nil
        var emitted = [MeetingStretch]()
        remote.finish { emitted.append($0) }
        guard emitted.count == 1 && emitted[0].samples == pcm + pcm else {
            fatalError("Remote PCM changed across an invalid host flag: got \(emitted.map { $0.samples.count }) samples")
        }
        precondition(abs(emitted[0].startedAtMs - expectedStart) <= 2, "Remote wire time must use the raw nonzero stamp")
    }

    private final class FailingConverter: AVAudioConverter, @unchecked Sendable {
        var failNext = false

        // Swift imports the input block with different escaping rules across SDKs.
        // Install the override at the unchanged Objective-C selector on this test subclass only.
        private static let installOverride: Void = {
            let selector = #selector(AVAudioConverter.convert(to:error:withInputFrom:))
            let method = class_getInstanceMethod(AVAudioConverter.self, selector)!
            let convert: @convention(block) (
                FailingConverter, AVAudioBuffer, NSErrorPointer, @escaping AVAudioConverterInputBlock
            ) -> AVAudioConverterOutputStatus = { converter, output, error, input in
                converter.convertOrFail(to: output, error: error, withInputFrom: input)
            }
            let installed = class_addMethod(FailingConverter.self, selector, imp_implementationWithBlock(convert),
                                            method_getTypeEncoding(method))
            precondition(installed)
        }()

        override init?(from fromFormat: AVAudioFormat, to toFormat: AVAudioFormat) {
            Self.installOverride
            super.init(from: fromFormat, to: toFormat)
        }

        private func convertOrFail(to outputBuffer: AVAudioBuffer, error: NSErrorPointer,
                                   withInputFrom inputBlock: @escaping AVAudioConverterInputBlock) -> AVAudioConverterOutputStatus {
            if failNext { failNext = false; return .error }
            return super.convert(to: outputBuffer, error: error, withInputFrom: inputBlock)
        }
    }

    private static func remoteConverterFailure() throws {
        let local = speech(20 * size, seed: 419), end = start + local.count
        let reference = speech(end + 10 * size)
        let echo = reference[(end - lag)..<(reference.count - lag)].map { $0 / 2 }
        for stop in [false, true] {
            let converter = FailingConverter(from: format, to: format)!
            let mic = try MeetingSource(format), remote = try MeetingSource(format, converter: converter)
            let audio = MeetingAudio(mic: mic, remote: remote, playbackOutput: { builtInRoute }, monotonicNow: { epoch })
            pushPCM(remote, reference[...], at: 0)
            pushPCM(mic, local[...], at: start)
            try audio.drain { _, _ in preconditionFailure("Both stretches still pending") }
            precondition(mic.hasPendingSpeech)

            let queuedMic = echo + silence(75)
            pushPCM(mic, queuedMic[...], at: end)
            pushPCM(remote, reference[..<size], at: reference.count)
            converter.failNext = true
            var emitted = [(String, MeetingStretch)]()
            func emit(_ lane: String, _ stretch: MeetingStretch) { emitted.append((lane, stretch)) }
            if stop {
                _ = audio.close(final: emit)
                precondition(emitted.map { $0.0 } == ["remote", "self"] && emitted[0].1.samples == reference)
            } else {
                do {
                    try audio.drain(emit)
                    preconditionFailure("The remote converter failure must be propagated")
                } catch MeetingAudioError.failed {}
                guard emitted.map({ $0.0 }) == ["self"] else {
                    fatalError("The pending mic stretch must cut before recovery discards the inbox")
                }
            }
            precondition(!converter.failNext && emitted.last?.1.samples == local + echo,
                         "After a remote failure, cut on quiet and keep queued mic PCM without consulting the stale reference")
        }
    }

    private static func bleedConverterClock() throws {
        let format = AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 1)!
        let source = try MeetingSource(format)
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4_410)!
        buffer.frameLength = 4_410
        for i in 0..<4_410 { buffer.floatChannelData![0][i] = 0.125 }
        // Audio host times lie in the past, also on a Mac that has just booted.
        let start = host, epoch = AVAudioTime.seconds(forHostTime: start)
        var converted = 0, assembled = 0, finishing = false, tail = 0
        source.observePCM = { pcm, time in
            precondition(abs(time! - epoch - Double(converted) / 16_000) < 1e-6)
            converted += pcm.count
            if finishing { tail += pcm.count }
        }
        source.preprocess = { pcm, time in
            precondition(abs(time! - epoch - Double(assembled) / 16_000) < 1e-6)
            assembled += pcm.count
            return (pcm, .pass)
        }
        for i in 0..<10 {
            source.inbox.push(buffer.audioBufferList, hostTime: start + AVAudioTime.hostTime(forSeconds: Double(i) / 10))
            try source.drain { _ in preconditionFailure("Speech still pending") }
        }
        finishing = true
        let audio = MeetingAudio(mic: source, bleedEnabled: false)
        _ = audio.close(final: { _, stretch in precondition(stretch.samples.count == assembled) })
        precondition(tail > 0 && assembled == converted / 320 * 320, "Flush the converter tail on its sample clock")

        var stretcher = MeetingStretcher(), frameTimes = [Double?]()
        let probe: MeetingStretcher.Preprocess = { frameTimes.append($1); return ($0, .pass) }
        let half = [Int16](repeating: 2000, count: 160)
        let stamps: [Double?] = [epoch, nil, epoch + 0.02, epoch + 0.03 + 1 / 16_000, epoch + 0.04, epoch + 0.05]
        for (i, stamp) in stamps.enumerated() {
            _ = stretcher.append(half, atMs: Int64(i * 10), hostTimeSec: stamp, preprocess: probe)
        }
        precondition(frameTimes == [nil, nil, epoch + 0.04], "A partial frame must not bridge a missing stamp or one-sample gap")
    }
}
