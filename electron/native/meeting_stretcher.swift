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
    private static let frameSize = rate / 50
    private var pending = [Int16]()
    private var pendingAt: Int64 = 0
    private var nextAt: Int64?
    private var preroll = [Int16]()
    private var samples = [Int16]()
    private var start: Int64 = 0
    private var speechFrames = 0
    private var quietFrames = 0
    var hasPendingSpeech: Bool { speechFrames >= 20 }

    mutating func append(_ input: [Int16], atMs: Int64?) -> [MeetingStretch] {
        guard let atMs = atMs ?? nextAt else { return [] }
        var ready = [MeetingStretch]()
        if let nextAt, abs(nextAt - atMs) > 100 {
            if let prior = finish() { ready.append(prior) }
        }
        let at = nextAt.map { max($0, min($0 + 1, atMs)) } ?? atMs
        nextAt = at + Int64(input.count * 1000 / Self.rate)
        var offset = 0
        while offset < input.count {
            if pending.isEmpty { pendingAt = at + Int64(offset * 1000 / Self.rate) }
            let count = min(Self.frameSize - pending.count, input.count - offset)
            pending.append(contentsOf: input[offset..<offset + count])
            offset += count
            if pending.count == Self.frameSize {
                if let stretch = frame(pending, at: pendingAt) { ready.append(stretch) }
                pending.removeAll(keepingCapacity: true)
            }
        }
        return ready
    }

    private mutating func frame(_ pcm: [Int16], at: Int64) -> MeetingStretch? {
        let energy = pcm.reduce(Int64(0)) { $0 + Int64($1) * Int64($1) }
        // An RMS of 1% full scale is roughly -40 dBFS.
        let voiced = energy >= Int64(pcm.count * 328 * 328)
        if samples.isEmpty {
            if !voiced {
                preroll.append(contentsOf: pcm)
                if preroll.count > 15 * Self.frameSize { preroll.removeFirst(Self.frameSize) }
                return nil
            }
            start = at - Int64(preroll.count * 1000 / Self.rate)
            samples = preroll
            preroll.removeAll(keepingCapacity: true)
        }
        samples.append(contentsOf: pcm)
        if voiced { speechFrames += 1; quietFrames = 0 }
        else { quietFrames += 1 }
        return quietFrames >= 75 || samples.count >= 25 * Self.rate ? cut() : nil
    }

    mutating func finish() -> MeetingStretch? {
        let result = cut()
        self = MeetingStretcher()
        return result
    }

    private mutating func cut() -> MeetingStretch? {
        defer { samples.removeAll(keepingCapacity: true); speechFrames = 0; quietFrames = 0 }
        guard hasPendingSpeech else { return nil }
        samples.removeLast(quietFrames * Self.frameSize)
        return MeetingStretch(startedAtMs: start, samples: samples)
    }
}
