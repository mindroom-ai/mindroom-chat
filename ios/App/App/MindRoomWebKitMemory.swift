import Foundation

struct MindRoomWebKitMemory: Codable, Equatable {
    enum Source: String, Codable {
        case current, shrink, postLoad, relief, performance, pressure, warning, critical, oom, debug
    }

    struct Reading: Codable, Equatable {
        let ageMs: Int
        let source: Source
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
    private static let otherMetrics: Set<String> = ["res_swap_before_bytes", "res_swap_after_bytes", "post_load_bytes"]
    static let metricNames = stats.union(vmTags.values).union(otherMetrics)
    static let windowSeconds: TimeInterval = 600
    private static let recentLimit = 8
    private static let bucketCount = 5

    let readings: [Reading]
    let omittedCount: Int

    var isValid: Bool {
        readings.count <= Self.recentLimit + Self.bucketCount &&
            (0...MindRoomDiagnosticsStore.maximumSafeInteger).contains(omittedCount) &&
            (!readings.isEmpty || omittedCount == 0) &&
            zip(readings, readings.dropFirst()).allSatisfy { $0.0.ageMs >= $0.1.ageMs } &&
            readings.allSatisfy { row in
                (0...Int(Self.windowSeconds * 1_000)).contains(row.ageMs) && !row.metrics.isEmpty &&
                    Self.metricNames.isSuperset(of: row.metrics.keys) &&
                    row.metrics.values.allSatisfy((0...MindRoomDiagnosticsStore.maximumSafeInteger).contains) &&
                    (row.source != .relief || Set(row.metrics.keys) == Self.otherMetrics.subtracting(["post_load_bytes"]))
            }
    }

    private static let pressureSources: [Substring: Source] = [
        "warning memory pressure notification": .warning, "critical memory pressure notification": .critical,
        "out of memory death": .oom, "debug notification": .debug
    ]

    private enum Section { case awaitingWebsam, stats, dirty }

    // Forwarded WebKit release logs only. A header and a tight time bound are required to join separate entries.
    static func parse(
        _ entries: [MindRoomDiagnosticsRecorder.WebKitLogEntry], terminatedAt: Date, through: Date, pid: Int?
    ) -> (history: Self?, summary: Reading?) {
        var active: (pid: Int, reading: Reading, anchored: Bool, section: Section)?
        var recent: [Reading] = []
        var older: [Int: Reading] = [:]
        var total = 0
        var summary: Reading?

        func keep(_ reading: Reading, headered: Bool = false) {
            guard !reading.metrics.isEmpty else { return }
            // A nearby loose heap line could belong to a dump interrupted by a footprint reading.
            let nearFootprint = summary.map { $0.footprint != nil && $0.ageMs - reading.ageMs <= 2_000 } ?? false
            if reading.footprint != nil || (reading.heap != nil && (headered || !nearFootprint)) { summary = reading }
            guard pid != nil else { return } // Uncorrelated logs may only fill the legacy summary.
            total += 1
            recent.append(reading)
            if recent.count > recentLimit {
                let row = recent.removeFirst()
                let bucket = min(bucketCount - 1, row.ageMs / 120_000)
                func rich(_ reading: Reading) -> Bool { reading.source != .current && reading.source != .shrink }
                if let previous = older[bucket], rich(previous) || !rich(row) { return }
                older[bucket] = row
            }
        }

        func finish() {
            if let active { keep(active.reading, headered: active.anchored) }
            active = nil
        }

        for (date, subsystem, category, message) in entries
        where subsystem == "com.apple.WebKit" && date <= through &&
            (category == "PerformanceLogging" || category == "MemoryPressure") {
            let seconds = terminatedAt.timeIntervalSince(date)
            guard (0...windowSeconds).contains(seconds),
                  let prefix = message.prefixMatch(of: #/^WebContent\[([0-9]+)\]:?[ \t]*/#),
                  let logPID = Int(prefix.1), logPID > 0, pid == nil || logPID == pid else { continue }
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
                    active = (logPID, Reading(ageMs: ageMs, source: .performance), true, .stats)
                } else if !performance, let header = line.wholeMatch(of:
                    #/(WebKit memory usage statistics|Dirty memory per VM tag) at time of ([a-z ]+):/#),
                    let source = pressureSources[header.2] {
                    let dirty = header.1 == "Dirty memory per VM tag"
                    if !dirty || active?.reading.source != source || active?.section == .dirty {
                        finish()
                        active = (logPID, Reading(ageMs: ageMs, source: source), true, dirty ? .dirty : .awaitingWebsam)
                    } else {
                        active?.section = .dirty
                    }
                } else if !performance && line.hasPrefix("Websam state: ") {
                    // Websam precedes the stats even if the pressure header was not forwarded.
                    if active?.section == .awaitingWebsam {
                        active?.section = .stats
                    } else {
                        finish()
                        active = (logPID, Reading(ageMs: ageMs, source: .pressure), true, .stats)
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
                    if active == nil { active = (logPID, Reading(ageMs: ageMs, source: channel), false, .stats) }
                    active?.section = .stats
                    active?.reading.metrics[key] = value
                }
            }
            if active?.anchored == false { finish() }
        }
        finish()
        let retained = older.keys.sorted(by: >).compactMap { older[$0] } + recent
        return (pid.map { _ in Self(readings: retained, omittedCount: total - retained.count) }, summary)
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
