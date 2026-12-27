import AVFoundation
import Foundation

// The helper owns one optional producer for its existing audio graph, never a second graph.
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
    private let send: (String, [String: Any]) -> Void
    private let sessionID: String

    init(pipe: MeetingMicPipe, sessionID: String, send: @escaping (String, [String: Any]) -> Void) {
        self.pipe = pipe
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
                  route.kind == .speaker || (route.kind == .observe && audio.observedCoupling) else { return }
            let producer = Producer(binding: binding, route: route)
            lastAttempt = (binding, route)
            phase = .preparing(producer, now + 1.5)
            emit("mic-prepare", producer)
        case .preparing(let producer, let deadline):
            if producer.route != route || producer.binding != binding || now >= deadline { revoke(waitForClose: false) }
        case .open(let producer, let deadline):
            let current = producer.route == route && producer.binding == binding
            if !current || now >= deadline {
                if current { try drain(into: audio, closing: true, emitAudio) }
                revoke(waitForClose: true, now: now)
                audio.finishMic(emitAudio)
            }
        case .closing(_, let deadline):
            // Never open HAL while the browser might still have the device. A stalled main
            // process is repaired by the existing helper failure path, not a second producer.
            if now >= deadline { throw MeetingAudioError.failed }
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
            try audio.drainRemote(emitAudio)
            audio.finishMic(emitAudio)
            timeline = MeetingMicTimeline()
            phase = .open(producer, now + 1.5)
            emit("mic-open", producer)
        case .failed, .closed:
            if case .open = phase {
                try audio.drainRemote(emitAudio)
                try drain(into: audio, closing: true, emitAudio)
                audio.finishMic(emitAudio)
            }
            pipe.revoke(generation)
            phase = .idle
            if !audio.nativeMicRunning { try audio.startNativeMic() }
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
               closing: Bool = false, _ emitAudio: (String, MeetingStretch) -> Void) throws {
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
                    if cutoff == nil, !closing { audio.finishMic(emitAudio); revoke(waitForClose: true, now: now) }
                    return
                }
                guard let frame = timeline.accept(packet, generation: producer.generation,
                    hostOffset: batch.hostOffset, now: now, cutoff: limit) else { continue }
                if audio.mic == nil {
                    guard let format = AVAudioFormat(standardFormatWithSampleRate: Double(packet.rate), channels: 1) else {
                        throw MeetingAudioError.failed
                    }
                    let mic = try MeetingSource(format, external: true)
                    mic.beginMeter(now: ProcessInfo.processInfo.systemUptime)
                    audio.mic = mic
                }
                if frame.gap { audio.mic?.breakMicTimeline { emitAudio("self", $0) } }
                audio.mic?.inbox.pushMic(packet.samples, count: frame.count, host: frame.start, now: now)
                phase = .open(producer, now + 0.5)
            }
            if cutoff == nil {
                if batch.ended, !closing { audio.finishMic(emitAudio); revoke(waitForClose: true, now: now) }
                return
            }
            if remaining <= 0 || batch.ended || timeline.reached(limit) { return }
        }
    }
}
