import AVFoundation
import Darwin
import Foundation

struct MeetingMicPacket: Sendable {
    let generation: UUID
    let continuousTime: Double
    let rate: Int
    let samples: [Float]
}

// fd 3 only. Framing is UUID, Float64 continuous seconds, UInt32 rate and count, then mono Float32 LE.
struct MeetingMicReader {
    private var pending = Data()
    private(set) var invalid = false

    mutating func append(_ bytes: Data) -> [MeetingMicPacket] {
        guard !invalid else { return [] }
        pending.append(bytes)
        var packets = [MeetingMicPacket]()
        while pending.count >= 32 {
            let rate = Int(pending.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 24, as: UInt32.self).littleEndian })
            let count = Int(pending.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 28, as: UInt32.self).littleEndian })
            guard (8_000...192_000).contains(rate), (1...8192).contains(count) else {
                invalid = true
                pending = Data()
                break
            }
            let length = 32 + count * 4
            guard pending.count >= length else { break }
            let packet: MeetingMicPacket? = pending.withUnsafeBytes { raw in
                let generation = UUID(uuid: raw.loadUnaligned(as: uuid_t.self))
                let time = Double(bitPattern: raw.loadUnaligned(fromByteOffset: 16, as: UInt64.self).littleEndian)
                guard time.isFinite, time > 0 else { return nil }
                var samples = [Float]()
                samples.reserveCapacity(count)
                for index in 0..<count {
                    let sample = Float(bitPattern: raw.loadUnaligned(fromByteOffset: 32 + index * 4, as: UInt32.self).littleEndian)
                    guard sample.isFinite else { return nil }
                    samples.append(max(-1, min(1, sample)))
                }
                return MeetingMicPacket(generation: generation, continuousTime: time, rate: rate, samples: samples)
            }
            if let packet { packets.append(packet) }
            pending.removeFirst(length)
        }
        return packets
    }
}

struct MeetingMicTimeline {
    var notBefore: Double? = nil
    private var end: Double?
    private var rawEnd: Double?
    private var sampleRate: Int?

    func reached(_ target: Double?) -> Bool {
        guard let target, let end else { return false }
        return end >= target - 1 / Double(sampleRate ?? 48_000)
    }

    func acceptRate(_ rate: Int) -> Bool { sampleRate == nil || sampleRate == rate }

    mutating func accept(_ packet: MeetingMicPacket, generation: UUID, hostOffset: Double, now: Double,
                         cutoff: Double?) -> (start: Double, skip: Int, count: Int, gap: Bool)? {
        let raw = packet.continuousTime + hostOffset, rate = Double(packet.rate)
        guard generation == packet.generation, acceptRate(packet.rate),
              raw >= now - 0.5, raw <= now + 0.02, raw.isFinite else { return nil }
        let start: Double, gap: Bool
        if let end, let rawEnd {
            // Detect missing or replayed blocks on the capture clock, not on the clock
            // projected from the nominal sample rate. Correct drift by less than half a sample.
            let delta = raw - rawEnd
            let jitter = min(0.004, Double(packet.samples.count) / rate / 2)
            guard delta >= -jitter else { return nil }
            gap = delta > jitter
            let correction = min(0.25 / rate, max(-0.25 / rate, (raw - end) / 50))
            start = gap ? raw : end + correction
        } else {
            start = raw
            // Retain the usual speech break if the first frame is late after HAL cutover.
            gap = notBefore.map { raw - $0 > Double(MeetingStretcher.maxGapMs) / 1000 } ?? false
        }
        let length = Double(packet.samples.count)
        let skip = notBefore.map { Int(min(length, max(0, (($0 - start) * rate - 1e-6).rounded(.up)))) } ?? 0
        // Do not let smoothing move a sample captured after the cutoff earlier than it was.
        let stop = cutoff.map { Int(max(0, min(length, (($0 - max(raw, start)) * rate + 1e-6).rounded(.down)))) }
            ?? packet.samples.count
        guard stop > skip else { return nil }
        end = start + Double(stop) / rate
        rawEnd = raw + length / rate
        sampleRate = packet.rate
        notBefore = nil
        return (start + Double(skip) / rate, skip, stop - skip, gap)
    }
}

// The IO queue must not depend on the AppKit loop, which may be sealing a generation on Stop.
final class MeetingMicPipe: @unchecked Sendable {
    private let condition = NSCondition()
    private var generation: UUID?
    private var retiring = false
    private var packets = [MeetingMicPacket]()
    private var samples = 0
    private var peakDelivery = 0.0
    private var ended = false
    private var hostOffset = 0.0

    func start() {
        DispatchQueue.global(qos: .userInitiated).async { [self] in
            var reader = MeetingMicReader()
            var bytes = [UInt8](repeating: 0, count: 16_384)
            while !reader.invalid {
                let count = Darwin.read(3, &bytes, bytes.count)
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else { break }
                for packet in reader.append(Data(bytes.prefix(count))) { push(packet) }
            }
            condition.lock()
            ended = true
            condition.broadcast()
            condition.unlock()
        }
    }

    func activate(_ id: UUID) -> Bool {
        condition.lock()
        defer { condition.unlock() }
        guard generation == nil, !ended else { return false }
        // Node hrtime uses CLOCK_MONOTONIC_RAW on macOS (continuous across sleep).
        // Translate back to the HAL mach_absolute_time clock for this awake generation.
        let before = mach_absolute_time(), continuous = mach_continuous_time(), after = mach_absolute_time()
        hostOffset = AVAudioTime.seconds(forHostTime: before + (after - before) / 2) - AVAudioTime.seconds(forHostTime: continuous)
        generation = id
        peakDelivery = 0
        packets = []
        samples = 0
        return true
    }

    func push(_ packet: MeetingMicPacket) {
        condition.lock()
        defer { condition.unlock() }
        guard !retiring, packet.generation == generation, samples + packet.samples.count <= packet.rate / 2 else { return }
        let delivered = AVAudioTime.seconds(forHostTime: mach_continuous_time()) - packet.continuousTime
        if (0...0.25).contains(delivered) { peakDelivery = max(peakDelivery, delivered) }
        packets.append(packet)
        samples += packet.samples.count
        condition.signal()
    }

    func revoke(_ id: UUID) {
        condition.lock()
        defer { condition.unlock() }
        guard generation == id else { return }
        retiring = true
        packets = []
        samples = 0
        condition.broadcast()
    }

    // Called on command ingress, independently of AppKit. No reopening HAL across a
    // route rebuild until main confirms it tore down the old Chromium document.
    func acknowledge(_ id: UUID) {
        condition.lock()
        defer { condition.unlock() }
        guard generation == id else { return }
        generation = nil
        retiring = false
        // An unsolicited failure can mean the browser no longer proves its binding.
        // Only a helper-initiated close may drain the pipe before release.
        packets = []
        samples = 0
        condition.broadcast()
    }

    var released: Bool {
        condition.lock()
        defer { condition.unlock() }
        return generation == nil
    }

    func waitForRelease(until deadline: Date) -> Bool {
        condition.lock()
        defer { condition.unlock() }
        while generation != nil, condition.wait(until: deadline) {}
        return generation == nil
    }

    func measuredDelivery() -> Double {
        condition.lock()
        defer { condition.unlock() }
        return peakDelivery
    }

    func take(until deadline: Date? = nil) -> (frames: [MeetingMicPacket], hostOffset: Double, ended: Bool) {
        condition.lock()
        defer { condition.unlock() }
        if let deadline {
            while packets.isEmpty, !ended, !retiring, generation != nil, condition.wait(until: deadline) {}
        }
        let batch = packets
        packets = []
        samples = 0
        return (batch, hostOffset, ended || retiring || generation == nil)
    }
}

// Only the pipe lease is released on ingress. The main loop still handles commands in order.
extension MeetingCommand {
    func dispatch(micPipe: MeetingMicPipe?, handle: @escaping @MainActor @Sendable (MeetingCommand) -> Void) {
        switch self {
        case .microphone(_, let generation, let status) where status != .bound:
            micPipe?.acknowledge(generation)
            DispatchQueue.main.async { handle(self) }
        default:
            DispatchQueue.main.sync { handle(self) }
        }
    }
}
