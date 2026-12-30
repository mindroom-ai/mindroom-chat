import Foundation

struct MeetingStretch {
    let startedAtMs: Int64
    let samples: [Int16]
    var durationMs: Int { samples.count * 1000 / MeetingStretcher.rate }

    var wav: Data {
        let size = UInt32(samples.count * MemoryLayout<Int16>.size)
        var data = Data(capacity: 44 + Int(size))
        func ascii(_ value: String) { data.append(contentsOf: value.utf8) }
        func number<T: FixedWidthInteger>(_ value: T) {
            withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
        }
        ascii("RIFF"); number(size + 36); ascii("WAVEfmt ")
        number(UInt32(16)); number(UInt16(1)); number(UInt16(1))
        number(UInt32(MeetingStretcher.rate)); number(UInt32(MeetingStretcher.rate * 2))
        number(UInt16(2)); number(UInt16(16)); ascii("data"); number(size)
        // Both supported macOS architectures are little endian.
        samples.withUnsafeBytes { data.append(contentsOf: $0) }
        return data
    }
}

// One independent gate per source. Work in 20-ms PCM frames regardless of callback size.
struct MeetingStretcher {
    static let rate = 16_000
    static let frameSize = rate / 50
    static let voiceRMS = 328
    static let maxGapMs: Int64 = 100
    enum FrameDisposition { case pass, suppress, echoCandidate }
    typealias Preprocess = ([Int16], Double?) -> (pcm: [Int16], disposition: FrameDisposition)
    private static let zeroFrame = [Int16](repeating: 0, count: frameSize)
    private static let minFrames = 20 // 400 ms on the wire.
    private static let prerollFrames = 15
    private var pending = [Int16]()
    private var pendingAt: Int64 = 0
    private var pendingHost: Double?
    private var nextAt: Int64?
    private var preroll = [Int16]()
    private var samples = [Int16]()
    private var start: Int64 = 0
    private var speechFrames = 0
    private var quietFrames = 0
    private var tailFrames = 0
    private var peakEnergy: Int64 = 0

    mutating func takeEnergy() -> Int64 {
        defer { peakEnergy = 0 }
        return peakEnergy
    }

    var hasPendingSpeech: Bool { speechFrames >= Self.minFrames }

    mutating func append(_ input: [Int16], atMs: Int64?, hostTimeSec: Double? = nil,
                         inferGaps: Bool = true, preprocess: Preprocess? = nil) -> [MeetingStretch] {
        guard let atMs = atMs ?? nextAt else { return [] }
        var ready = [MeetingStretch]()
        if inferGaps, let nextAt, abs(nextAt - atMs) > Self.maxGapMs {
            if let prior = finish() { ready.append(prior) }
        }
        let at = inferGaps ? (nextAt.map { max($0, min($0 + 1, atMs)) } ?? atMs) : atMs
        nextAt = at + Int64(input.count * 1000 / Self.rate)
        var offset = 0
        while offset < input.count {
            if pending.isEmpty {
                pendingAt = at + Int64(offset * 1000 / Self.rate)
                pendingHost = hostTimeSec.map { $0 + Double(offset) / Double(Self.rate) }
            } else if let host = pendingHost,
                      hostTimeSec.map({ abs($0 - host - Double(pending.count) / Double(Self.rate)) < 0.5 / Double(Self.rate) }) != true {
                pendingHost = nil // A frame assembled across a missing stamp or gap cannot be correlated.
            }
            let count = min(Self.frameSize - pending.count, input.count - offset)
            pending.append(contentsOf: input[offset..<offset + count])
            offset += count
            if pending.count == Self.frameSize {
                if let stretch = processFrame(preprocess) { ready.append(stretch) }
                pending.removeAll(keepingCapacity: true)
            }
        }
        return ready
    }

    private mutating func processFrame(_ preprocess: Preprocess?) -> MeetingStretch? {
        let result = preprocess?(pending, pendingHost) ?? (pcm: pending, disposition: .pass)
        precondition(result.pcm.count == Self.frameSize, "A frame transform must preserve time")
        let suppressed = result.disposition == .suppress
        let pcm = suppressed ? Self.zeroFrame : result.pcm
        let energy = suppressed ? 0 : pcm.reduce(Int64(0)) { $0 + Int64($1) * Int64($1) }
        peakEnergy = max(peakEnergy, energy)
        // An RMS of 1% full scale is roughly -40 dBFS.
        let voiceFloor = Int64(Self.frameSize * Self.voiceRMS * Self.voiceRMS)
        let voiced = result.disposition == .pass && energy >= voiceFloor
        if samples.isEmpty {
            if !voiced {
                preroll.append(contentsOf: pcm)
                if preroll.count > Self.prerollFrames * Self.frameSize { preroll.removeFirst(Self.frameSize) }
                return nil
            }
            start = pendingAt - Int64(preroll.count * 1000 / Self.rate)
            samples = preroll
            preroll.removeAll(keepingCapacity: true)
        }
        samples.append(contentsOf: pcm)
        if voiced {
            speechFrames += 1; quietFrames = 0; tailFrames = 0
        } else {
            // Keep one preroll's worth of contiguous quiet PCM, never reaching past silence or bleed.
            if result.disposition == .pass && energy > 0 && tailFrames == quietFrames && tailFrames < Self.prerollFrames {
                tailFrames += 1
            }
            quietFrames += 1
        }
        return quietFrames >= 75 || samples.count >= 25 * Self.rate ? cut() : nil
    }

    mutating func finish(includePartial: Bool = false) -> MeetingStretch? {
        let contiguousSpeech = quietFrames == 0
        var result = cut()
        if includePartial, !pending.isEmpty, contiguousSpeech, let stretch = result {
            result = MeetingStretch(startedAtMs: stretch.startedAtMs, samples: stretch.samples + pending)
        }
        let energy = peakEnergy
        self = MeetingStretcher()
        peakEnergy = energy
        return result
    }

    private mutating func cut() -> MeetingStretch? {
        defer { samples.removeAll(keepingCapacity: true); speechFrames = 0; quietFrames = 0; tailFrames = 0 }
        guard hasPendingSpeech else { return nil }
        samples.removeLast((quietFrames - tailFrames) * Self.frameSize)
        return MeetingStretch(startedAtMs: start, samples: samples)
    }
}

struct MeetingLane {
    var level = 0.0
    var silent = false
}

struct MeetingMeter {
    private var quietSince: TimeInterval
    private var last: TimeInterval
    private var level = 0.0
    private(set) var hasSignal = false

    init(now: TimeInterval) { quietSince = now; last = now }

    mutating func take(energy: Int64, now: TimeInterval) -> MeetingLane {
        let db = 20 * log10(max(sqrt(Double(energy) / 320) / 32768, 1e-8))
        let signal = db >= -75
        hasSignal = hasSignal || signal
        let dt = max(0, now - last)
        if signal || dt > 1 { quietSince = now }
        let instant = max(0, min(1, (db + 60) / 54))
        level = max(instant, level - dt / 0.2)
        last = now
        return MeetingLane(level: level, silent: !signal && now - quietSince >= 18)
    }
}
