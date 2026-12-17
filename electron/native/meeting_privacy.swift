import Foundation

/// One session's completed PCM. Neither the route nor the output writer owns private stretches.
struct MeetingPrivacyHold {
    static let windowMs = 10_000
    private static let laneSeconds = MeetingStretcher.hardCutSeconds + windowMs / 1000 + 2
    static let laneBytes = laneSeconds * MeetingStretcher.rate * MemoryLayout<Int16>.size
    static let laneItems = laneSeconds * MeetingStretcher.rate / MeetingStretcher.minimumSamples

    private struct Item {
        let source: String
        let stretch: MeetingStretch
        let eligibleAt: TimeInterval
    }
    private let now: () -> TimeInterval
    private var queue = [Item]()
    private var frozenUntil: TimeInterval?
    private(set) var overflowed = false
    var hasPending: Bool { !queue.isEmpty }
    var remainingMs: Int? { frozenUntil.map { min(Self.windowMs, Int(ceil(max(0, $0 - now()) * 1000))) } }

    init(now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) { self.now = now }

    mutating func enqueue(_ source: String, _ stretch: MeetingStretch) {
        guard !overflowed, frozenUntil == nil else { return }
        var items = 1
        var samples = stretch.samples.count
        for item in queue where item.source == source {
            items += 1
            samples += item.stretch.samples.count
        }
        guard items <= Self.laneItems, samples * MemoryLayout<Int16>.size <= Self.laneBytes else {
            discard()
            overflowed = true
            return
        }
        queue.append(Item(source: source, stretch: stretch, eligibleAt: now() + Double(Self.windowMs) / 1000))
    }

    mutating func freeze() {
        if frozenUntil == nil { frozenUntil = queue.last?.eligibleAt }
    }

    mutating func releaseReady(_ release: (String, MeetingStretch) -> Bool) {
        let time = now()
        guard time >= (frozenUntil ?? time) else { return }
        while let item = queue.first, time >= item.eligibleAt, release(item.source, item.stretch) {
            queue.removeFirst()
        }
    }

    mutating func discard() { queue = []; frozenUntil = nil }
}
