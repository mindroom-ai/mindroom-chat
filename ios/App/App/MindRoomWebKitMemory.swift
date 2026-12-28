import Foundation

struct MindRoomWebKitMemory: Codable, Equatable {
    enum Source: String, Codable {
        case current, shrink, postLoad, relief, performance, pressure, warning, critical, oom, debug
    }

    struct Reading: Codable, Equatable {
        let ageMs: Int
        var source: Source
        var metrics: [String: Int] = [:]

        var footprint: Int? {
            metrics["phys_footprint_mb"] ?? (metrics["res_swap_after_bytes"] ?? metrics["post_load_bytes"]).map { $0 / 1_048_576 }
        }
        var heap: Int? { metrics["javascript_gc_heap_capacity_mb"] }
    }

    private static let stats: Set<String> = [
        "phys_footprint_mb", "javascript_gc_heap_capacity_mb", "javascript_gc_heap_size_mb",
        "javascript_gc_heap_extra_memory_size_mb", "javascript_gc_object_count",
        "javascript_gc_protected_object_count", "javascript_gc_protected_global_object_count",
        "document_count", "compressed_mb"
    ]
    private static let vmTags = [
        "bmalloc": "dirty_bmalloc_mb", "Gigacage": "dirty_gigacage_mb", "IsoHeap": "dirty_isoheap_mb",
        "JSC JIT": "dirty_jsc_jit_mb", "IOSurface": "dirty_iosurface_mb", "ImageIO": "dirty_imageio_mb",
        "CG image": "dirty_cg_image_mb", "CG raster data": "dirty_cg_raster_mb",
        "CoreAnimation": "dirty_coreanimation_mb", "malloc (large)": "dirty_malloc_large_mb"
    ]
    private static let reliefMetrics: Set<String> = ["res_swap_before_bytes", "res_swap_after_bytes"]
    private static let totalMetrics = reliefMetrics.union(["phys_footprint_mb", "post_load_bytes"])
    static let metricNames = stats.union(vmTags.values).union(totalMetrics)
    static let windowSeconds: TimeInterval = 600
    private static let nonDebugLimit = 13
    private static let olderBucketLag = 8
    private static let bucketCount = 5
    private static let debugBucketCount = 10
    private static let debugBucketMs = Int(windowSeconds * 1_000) / debugBucketCount

    let readings: [Reading]
    let omittedCount: Int

    var isValid: Bool {
        readings.count <= Self.nonDebugLimit + Self.debugBucketCount &&
            (0...MindRoomDiagnosticsStore.maximumSafeInteger).contains(omittedCount) &&
            (!readings.isEmpty || omittedCount == 0) &&
            zip(readings, readings.dropFirst()).allSatisfy { $0.0.ageMs >= $0.1.ageMs } &&
            readings.allSatisfy { row in
                (0...Int(Self.windowSeconds * 1_000)).contains(row.ageMs) && !row.metrics.isEmpty &&
                    Self.metricNames.isSuperset(of: row.metrics.keys) &&
                    row.metrics.values.allSatisfy((0...MindRoomDiagnosticsStore.maximumSafeInteger).contains) &&
                    (row.source != .relief || Set(row.metrics.keys) == Self.reliefMetrics)
            }
    }

    private static let pressureSources: [Substring: Source] = [
        "warning memory pressure notification": .warning, "critical memory pressure notification": .critical,
        "out of memory death": .oom, "debug notification": .debug
    ]

    private enum Section { case awaitingWebsam, stats, dirty }
    private enum Anchor { case entry, websam, header }
    private enum Highlight { case firstWarning, severity, breakdown, footprint, beforeRelief, afterRelief }

    enum Evidence {
        case attributed(pid: Int)
        case legacy(after: Date, excluding: Set<Int>)

        var isAttributed: Bool {
            if case .attributed = self { return true }
            return false
        }
    }

    // Only an anchor and a tight time bound let us join separate forwarded WebKit entries.
    static func parse(
        _ entries: [MindRoomDiagnosticsRecorder.WebKitLogEntry], terminatedAt: Date, through: Date, evidence: Evidence
    ) -> (history: Self?, summary: Reading?) {
        var active: (pid: Int, reading: Reading, anchor: Anchor, section: Section)?
        typealias Observation = (id: Int, reading: Reading)
        var recent: [Observation] = []
        var older: [Int: Observation] = [:]
        var highlights: [Highlight: (row: Observation, score: Int)] = [:]
        var debug: [Int: Reading] = [:]
        var total = 0
        var summary: Reading?

        func keep(_ reading: Reading, headered: Bool = false) {
            guard !reading.metrics.isEmpty, reading.source != .debug || evidence.isAttributed else { return }
            // Partial debug and Websam-only dumps cannot replace a nearby footprint.
            let nearFootprint = summary.map { $0.footprint != nil && $0.ageMs - reading.ageMs <= 2_000 } ?? false
            let canUseHeap = !nearFootprint || (headered && reading.source != .debug)
            if reading.footprint != nil || (reading.heap != nil && canUseHeap) { summary = reading }
            guard evidence.isAttributed else { return }
            total += 1
            if reading.source == .debug {
                // Keep the closest debug dump to exit in band zero, and the earliest in older bands.
                let bucket = min(debugBucketCount - 1, reading.ageMs / debugBucketMs)
                if bucket == 0 || debug[bucket] == nil { debug[bucket] = reading }
                return
            }
            let row = (id: total, reading: reading)
            func consider(_ highlight: Highlight, score: Int?) {
                guard let score, score > (highlights[highlight]?.score ?? Int.min) else { return }
                highlights[highlight] = (row, score)
            }

            if reading.source == .warning { consider(.firstWarning, score: 0) }
            let severity = pressureSeverity(reading.source)
            if severity > 0 { consider(.severity, score: severity) }
            if (severity > 0 || reading.source == .pressure), hasBreakdown(reading) {
                consider(.breakdown, score: reading.metrics.count)
            }
            // Compare these metrics independently, in their original units.
            consider(.footprint, score: reading.metrics["phys_footprint_mb"])
            consider(.beforeRelief, score: reading.metrics["res_swap_before_bytes"])
            consider(.afterRelief, score: reading.metrics["res_swap_after_bytes"])

            recent.append(row)
            if recent.count > nonDebugLimit { recent.removeFirst() }
            if recent.count > olderBucketLag {
                // As before, only readings outside the newest eight compete for older buckets.
                let candidate = recent[recent.count - olderBucketLag - 1]
                let bucket = min(bucketCount - 1, candidate.reading.ageMs / 120_000)
                // Keep the oldest reading on ties.
                if let previous = older[bucket],
                   bucketPriority(candidate.reading) <= bucketPriority(previous.reading) { return }
                older[bucket] = candidate
            }
        }

        func finish() {
            if let active { keep(active.reading, headered: active.anchor == .header) }
            active = nil
        }

        for (date, subsystem, category, message) in entries
        where subsystem == "com.apple.WebKit" && date <= through &&
            (category == "PerformanceLogging" || category == "MemoryPressure") {
            let seconds = terminatedAt.timeIntervalSince(date)
            guard (0...windowSeconds).contains(seconds),
                  let prefix = message.prefixMatch(of: #/^WebContent\[([0-9]+)\]:?[ \t]*/#),
                  let logPID = Int(prefix.1), logPID > 0 else { continue }
            switch evidence {
            case let .attributed(pid):
                guard logPID == pid else { continue }
            case let .legacy(after, excluding):
                guard date > after, !excluding.contains(logPID) else { continue }
            }
            let ageMs = Int(seconds * 1_000)
            let performance = category == "PerformanceLogging"
            let channel: Source = performance ? .performance : .pressure
            if let previous = active,
               previous.pid != logPID || previous.reading.ageMs - ageMs > 2_000 ||
               (previous.reading.source == .performance) != performance { finish() }
            for raw in message[prefix.range.upperBound...].split(whereSeparator: \.isNewline) {
                let line = raw.drop(while: \.isWhitespace)[...]
                if let reading = standalone(line, ageMs: ageMs, performance: performance) {
                    finish()
                    keep(reading)
                } else if performance && line.hasPrefix("Memory usage info dump") {
                    finish()
                    active = (logPID, Reading(ageMs: ageMs, source: .performance), .header, .stats)
                } else if !performance, let header = line.wholeMatch(of:
                    #/(WebKit memory usage statistics|Dirty memory per VM tag) at time of ([a-z ]+):/#),
                    let source = pressureSources[header.2] {
                    let dirty = header.1 == "Dirty memory per VM tag"
                    if dirty, active?.anchor == .websam, active?.reading.source == .pressure, active?.section == .stats {
                        active?.reading.source = source
                        active?.section = .dirty
                    } else if !dirty || active?.reading.source != source || active?.section == .dirty {
                        finish()
                        active = (logPID, Reading(ageMs: ageMs, source: source), .header, dirty ? .dirty : .awaitingWebsam)
                    } else {
                        active?.section = .dirty
                    }
                } else if !performance && line.hasPrefix("Websam state: ") {
                    // Websam precedes the stats even if the pressure header was not forwarded.
                    if active?.section == .awaitingWebsam {
                        active?.section = .stats
                    } else {
                        finish()
                        active = (logPID, Reading(ageMs: ageMs, source: .pressure), .websam, .stats)
                    }
                } else if line.hasPrefix("Live JavaScript objects at time of ") {
                    finish() // The following object-type labels are not stats or VM tags.
                } else if active?.section == .dirty,
                          let tag = line.wholeMatch(of: #/([^:]+): ([0-9]+) MB in [0-9]+ regions/#),
                          let key = vmTags[String(tag.1)], let value = number(tag.2) {
                    active?.reading.metrics[key] = value
                } else if active?.section != .dirty, let stat = line.wholeMatch(of: #/([a-z_]+): ([0-9]+)/#),
                          stats.contains(String(stat.1)), let value = number(stat.2) {
                    let key = String(stat.1)
                    // A duplicate stat without a new header may start another dump. Never merge it.
                    if active?.reading.metrics[key] != nil { finish() }
                    if active == nil { active = (logPID, Reading(ageMs: ageMs, source: channel), .entry, .stats) }
                    active?.section = .stats
                    active?.reading.metrics[key] = value
                }
            }
            if active?.anchor == .entry { finish() }
        }
        finish()
        // A reading may win more than one priority. Use its observation ID, not its contents.
        let priority = older.values + recent.suffix(2) + highlights.values.map(\.row)
        var selected: [Int: Reading] = [:]
        for row in priority + recent.reversed() where selected.count < nonDebugLimit {
            selected[row.id] = row.reading
        }
        let nonDebug = selected.sorted { $0.key < $1.key }.map(\.value)
        let retained = (nonDebug + debug.values).sorted { $0.ageMs > $1.ageMs }
        return (evidence.isAttributed ? Self(readings: retained, omittedCount: total - retained.count) : nil, summary)
    }

    private static func pressureSeverity(_ source: Source) -> Int {
        switch source {
        case .oom: return 3
        case .critical: return 2
        case .warning: return 1
        default: return 0
        }
    }

    private static func hasBreakdown(_ reading: Reading) -> Bool {
        !totalMetrics.isSuperset(of: reading.metrics.keys)
    }

    private static func bucketPriority(_ reading: Reading) -> Int {
        if hasBreakdown(reading) { return 3 }
        if pressureSeverity(reading.source) > 0 { return 2 }
        return reading.source == .current || reading.source == .shrink ? 0 : 1
    }

    private static func standalone(_ line: Substring, ageMs: Int, performance: Bool) -> Reading? {
        if performance {
            guard let bytes = line.prefixMatch(of: #/PerformanceMonitor::measurePostLoadMemoryUsage: Process was using ([0-9]+) bytes\b/#),
                  let value = number(bytes.1) else { return nil }
            return Reading(ageMs: ageMs, source: .postLoad, metrics: ["post_load_bytes": value])
        }
        if let total = line.wholeMatch(of: #/Memory pressure relief: Total: res = [0-9]+\/[0-9]+\/-?[0-9]+, res\+swap = ([0-9]+)\/([0-9]+)\/-?[0-9]+/#),
           let before = number(total.1), let after = number(total.2) {
            return Reading(ageMs: ageMs, source: .relief, metrics: ["res_swap_before_bytes": before, "res_swap_after_bytes": after])
        }
        guard let mb = line.wholeMatch(of: #/(Current|New) memory footprint: ([0-9]+) MB/#),
              let value = number(mb.2) else { return nil }
        return Reading(ageMs: ageMs, source: mb.1 == "Current" ? .current : .shrink, metrics: ["phys_footprint_mb": value])
    }

    private static func number(_ digits: Substring) -> Int? {
        MindRoomDiagnosticsRecorder.clampedLogInteger(digits, radix: 10)
    }
}
