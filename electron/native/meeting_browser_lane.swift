import AVFoundation
import Foundation

// The helper owns the PCM cutover. The browser can open the approved input while HAL
// is still running, but only one source contributes to the meeting timeline at a time.
final class MeetingBrowserLane {
    private struct Producer {
        let generation = UUID()
        let binding: MeetingMicBinding
        let route: MeetingPlaybackRoute
    }
    private enum Phase {
        case idle, preparing(Producer, Double), open(Producer, Double), closing(Producer, Double)
        var producer: Producer? {
            switch self {
            case .idle: nil
            case .preparing(let p, _), .open(let p, _), .closing(let p, _): p
            }
        }
    }
    private var phase = Phase.idle
    private var lastAttempt: (binding: MeetingMicBinding, route: MeetingPlaybackRoute)?
    private var timeline = MeetingMicTimeline()
    private let pipe: MeetingMicPipe
    private let startNative: (MeetingAudio) throws -> Void
    private let send: (String, [String: Any]) -> Void
    private let sessionID: String

    init(pipe: MeetingMicPipe, sessionID: String,
         startNative: @escaping (MeetingAudio) throws -> Void = { try $0.startNativeMic() },
         send: @escaping (String, [String: Any]) -> Void) {
        self.pipe = pipe
        self.startNative = startNative
        self.sessionID = sessionID
        self.send = send
    }

    private func emit(_ type: String, _ producer: Producer) {
        send(type, producer.binding.fields(sessionID: sessionID, generation: producer.generation))
    }

    func update(_ binding: MeetingMicBinding?, audio: MeetingAudio, emitAudio: (String, MeetingStretch) -> Void) throws {
        let now = audio.monotonicNow(), route = audio.playbackRoute
        if let lastAttempt, lastAttempt.route != route || lastAttempt.binding != binding { self.lastAttempt = nil }
        switch phase {
        case .idle:
            guard let binding, let route, lastAttempt == nil, audio.nativeMicRunning,
                  route.confirmedSpeaker || audio.observedCoupling else { return }
            let producer = Producer(binding: binding, route: route)
            lastAttempt = (binding, route)
            phase = .preparing(producer, now + 1.5)
            emit("mic-prepare", producer)
        case .preparing(let producer, let deadline):
            if producer.route != route || producer.binding != binding || now >= deadline { revoke(waitForClose: false) }
        case .open(let producer, _):
            let sameInput = producer.binding == binding
            if !sameInput || producer.route != route {
                if !audio.nativeMicRunning {
                    if sameInput {
                        // An output change does not invalidate the old input or its queued PCM.
                        try drain(into: audio, cutoff: now, emitAudio)
                        // Retain only admitted PCM for the reverse handoff or Stop while closing.
                        audio.mic?.inbox.seal(discard: false)
                    } else {
                        audio.finishMic(emitAudio)
                    }
                }
                revoke(waitForClose: true, now: now)
            }
        case .closing(let producer, let deadline):
            guard !audio.nativeMicRunning else { return }
            if producer.binding != binding || now >= deadline { audio.finishMic(emitAudio) }
            // A stalled close is repaired by the normal failure path, not by opening a second producer.
            if now >= deadline { throw MeetingMicFailure() }
        }
    }

    func command(_ status: MeetingMicStatus, generation: UUID, binding: MeetingMicBinding?, audio: MeetingAudio,
                 emitAudio: (String, MeetingStretch) -> Void) throws {
        guard let producer = phase.producer, generation == producer.generation else { return }
        let now = audio.monotonicNow()
        switch status {
        case .bound:
            guard case .preparing(_, let deadline) = phase, now < deadline,
                  binding == producer.binding, producer.route == audio.playbackRoute, audio.nativeMicRunning else {
                if case .preparing = phase { revoke(waitForClose: false) }
                return
            }
            guard pipe.activate(generation) else { revoke(waitForClose: false); return }
            timeline = MeetingMicTimeline()
            phase = .open(producer, now + 1.5)
            emit("mic-open", producer)
        case .failed, .closed:
            guard pipe.released else { return }
            defer { phase = .idle }
            // Release has already discarded unadmitted records on ingress. Keep the
            // HAL source if acquisition never produced a usable browser frame.
            guard !audio.nativeMicRunning else { return }
            try audio.drainRemote(emitAudio)
            let previous: MeetingSource?
            if case .closing = phase, status == .closed, producer.binding == binding {
                previous = audio.mic
            } else {
                audio.finishMic(emitAudio)
                previous = nil
            }
            do { try startNative(audio) } catch {
                audio.finishMic(emitAudio)
                throw MeetingMicFailure()
            }
            if let previous, let mic = audio.mic {
                do { _ = try previous.handoff(to: mic) { emitAudio("self", $0) } }
                catch { throw MeetingMicFailure() }
            }
        }
    }

    func revoke(waitForClose: Bool, now: Double = 0) {
        guard let producer = phase.producer else { return }
        pipe.revoke(producer.generation)
        if case .closing = phase {
            if !waitForClose { phase = .idle }
            return
        }
        phase = waitForClose ? .closing(producer, now + 1.5) : .idle
        emit("mic-revoke", producer)
    }

    func isOpen(for binding: () -> MeetingMicBinding?) -> Bool {
        guard case .open(let producer, _) = phase else { return false }
        return producer.binding == binding()
    }

    func drain(into audio: MeetingAudio, cutoff: Double? = nil, waitForTail: Bool = false,
               _ emitAudio: (String, MeetingStretch) -> Void) throws {
        guard case .open(let producer, _) = phase else { return }
        // A few 10 ms callback intervals plus the accepted clock round trip and IPC/pipe transit.
        // Keep this deadline absolute, including remote teardown and converter tail time.
        let maxWait = min(0.12, max(0.050, pipe.measuredDelivery() + 0.025))
        // Use the upper clock error bound for privacy at the cutoff. A low-latency
        // calibration contributes at most 5 ms plus Chromium's sub-ms quantization.
        let limit = cutoff.map { $0 - 0.006 }
        while true {
            let remaining = waitForTail ? (cutoff.map { $0 + maxWait - audio.monotonicNow() } ?? 0) : 0
            let batch = pipe.take(until: remaining > 0 ? Date(timeIntervalSinceNow: remaining) : nil)
            let now = audio.monotonicNow()
            for packet in batch.frames {
                guard timeline.acceptRate(packet.rate) else {
                    if cutoff == nil { finishAndRevoke(audio, now: now, emitAudio) }
                    return
                }
                var next = timeline
                guard var frame = next.accept(packet, generation: producer.generation,
                    hostOffset: batch.hostOffset, now: now, cutoff: limit) else { continue }
                if audio.nativeMicRunning {
                    guard cutoff == nil, !batch.ended, !pipe.released else { break }
                    guard let format = AVAudioFormat(standardFormatWithSampleRate: Double(packet.rate), channels: 1) else {
                        throw MeetingMicFailure()
                    }
                    let input = try MeetingSource(format, external: true)
                    // Keep the native stretch and trim any overlapping browser PCM at its last capture time.
                    timeline.notBefore = try audio.handoffMic(to: input, emitAudio)
                    next = timeline
                    phase = .open(producer, now + 0.5)
                    guard let clipped = next.accept(packet, generation: producer.generation,
                        hostOffset: batch.hostOffset, now: now, cutoff: limit) else { continue }
                    frame = clipped
                }
                timeline = next
                if frame.gap { audio.mic?.breakMicTimeline { emitAudio("self", $0) } }
                audio.mic?.inbox.pushMic(packet.samples, count: frame.count, offset: frame.skip, host: frame.start, now: now)
                phase = .open(producer, now + 0.5)
            }
            if cutoff == nil {
                // A delayed main loop may still have fresh, valid PCM waiting in the bounded pipe.
                if case .open(_, let deadline) = phase, batch.ended || now >= deadline {
                    finishAndRevoke(audio, now: now, emitAudio)
                }
                return
            }
            if remaining <= 0 || batch.ended || timeline.reached(limit) { return }
        }
    }

    private func finishAndRevoke(_ audio: MeetingAudio, now: Double, _ emitAudio: (String, MeetingStretch) -> Void) {
        if !audio.nativeMicRunning { audio.finishMic(emitAudio) }
        revoke(waitForClose: true, now: now)
    }
}

// A failed producer need not invalidate the selected app's converter or remote speech.
struct MeetingMicFailure: Error {}
