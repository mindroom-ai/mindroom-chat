import CoreFoundation
import Foundation
import WebKit

struct MindRoomPreExitResources: Codable, Equatable {
    enum SampleReason: String, Codable {
        case start, interval, hidden
        case threadOpen = "thread_open"
        case pluginPanelOpen = "plugin_panel_open"
        case pluginPanelClose = "plugin_panel_close"
    }

    enum PressureLevel: String, Codable { case normal, warning, critical }

    struct Sample: Codable, Equatable {
        let ageMs: Int
        let reason: SampleReason
        let gauges: [String: Int]
    }

    struct Pressure: Codable, Equatable {
        let ageMs: Int
        let level: PressureLevel
    }

    static let sampleLimit = 24
    static let pressureLimit = 16
    static let gaugeRange = 0...1_000_000_000
    // Keep this v1 field readable by older shells with a strict gauge allowlist.
    static let gaugeNames: Set<String> = [
        "room_live_events", "thread_events", "sdk_non_live_timelines", "sdk_non_live_events",
        "sdk_pending_pagination", "thread_seed_events", "cache_open_transactions", "avatar_cache_entries",
        "dom_nodes", "shadow_dom_nodes", "wasm_memory_mb", "object_url_mb", "image_decoded_mb", "canvas_mb"
    ]

    let samples: [Sample]
    let hostPressure: [Pressure]

    static func validAges(_ ages: [Int]) -> Bool {
        ages.allSatisfy((0...MindRoomDiagnosticsStore.maximumSafeInteger).contains) &&
            zip(ages, ages.dropFirst()).allSatisfy { $0.0 >= $0.1 }
    }

    static func validSamples(_ samples: [Sample], limit: Int, gauges: Set<String>) -> Bool {
        samples.count <= limit && validAges(samples.map(\.ageMs)) && samples.allSatisfy { sample in
            !sample.gauges.isEmpty && gauges.isSuperset(of: sample.gauges.keys) &&
                sample.gauges.values.allSatisfy(gaugeRange.contains)
        }
    }

    var isValid: Bool {
        (!samples.isEmpty || !hostPressure.isEmpty) &&
            Self.validSamples(samples, limit: Self.sampleLimit, gauges: Self.gaugeNames) &&
            hostPressure.count <= Self.pressureLimit && Self.validAges(hostPressure.map(\.ageMs))
    }
}

struct MindRoomPreExitActivity: Codable, Equatable {
    typealias Trail = MindRoomPreExitResources

    struct Milestone: Codable, Equatable {
        enum Phase: String, Codable {
            case start = "thread.open.start"
            case cacheApplied = "thread.cache.applied"
            case sdkReady = "thread.sdk.ready"
            case render = "thread.render"
            case reveal = "thread.viewport.reveal"
            case complete = "thread.open.complete"
            case settled = "thread.open.settled"
            case close = "thread.open.close"
            case error = "thread.open.error"
            case reconciled = "thread.reconcile.settled"

            var hasCount: Bool {
                self == .cacheApplied || self == .sdkReady || self == .render || self == .reveal || self == .reconciled
            }
        }

        let ageMs: Int
        let phase: Phase
        let open: Int
        let count: Int?

        var isValid: Bool {
            (1...MindRoomDiagnosticsStore.maximumSafeInteger).contains(open) &&
                (count.map { phase.hasCount && Trail.gaugeRange.contains($0) } ?? true)
        }
    }

    static let checkpointLimit = 7
    static let milestoneLimit = 32
    static let gaugeNames: Set<String> = [
        "threads", "thread_seed_body_utf16", "thread_opens", "distinct_threads_capped", "images_loading",
        "media_elements", "plugin_panel_opens", "plugin_panel_closes"
    ]
    static let allGaugeNames = Trail.gaugeNames.union(gaugeNames)

    let samples: [Trail.Sample]
    let checkpoints: [Trail.Sample]
    let milestones: [Milestone]

    var isValid: Bool {
        (!samples.isEmpty || !checkpoints.isEmpty || !milestones.isEmpty) &&
            Trail.validSamples(samples, limit: Trail.sampleLimit, gauges: Self.gaugeNames) &&
            Trail.validSamples(checkpoints, limit: Self.checkpointLimit, gauges: Self.allGaugeNames) &&
            milestones.count <= Self.milestoneLimit && milestones.allSatisfy(\.isValid) &&
            Trail.validAges(milestones.map(\.ageMs))
    }
}

// Main-thread only, like Capacitor's navigation notifications. Nothing is written until an exit.
final class MindRoomDiagnosticsResourceHistory {
    private typealias Trail = MindRoomPreExitResources
    private typealias Activity = MindRoomPreExitActivity
    private let uptime: () -> TimeInterval
    private var pressureSource: DispatchSourceMemoryPressure?
    private var lastPressure: Trail.PressureLevel?
    private weak var sampleWebView: WKWebView?
    private var samples: [(TimeInterval, Trail.Sample)] = []
    private var pressure: [(TimeInterval, Trail.Pressure)] = []
    private var checkpoints: [(TimeInterval, Trail.Sample)] = []
    private var checkpointSpacing: TimeInterval = 60
    private var milestones: [(TimeInterval, Activity.Milestone)] = []

    init(uptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.uptime = uptime
    }

    func startPressureMonitoring() {
        let source = DispatchSource.makeMemoryPressureSource(eventMask: [.normal, .warning, .critical], queue: .main)
        source.setEventHandler { [weak source, weak self] in
            if let source { self?.recordPressure(source.data) }
        }
        pressureSource = source
        source.resume()
    }

    func recordPressure(_ event: DispatchSource.MemoryPressureEvent) {
        let level: Trail.PressureLevel
        if event.contains(.critical) { level = .critical }
        else if event.contains(.warning) { level = .warning }
        else if event.contains(.normal), lastPressure != nil { level = .normal }
        else { return }
        guard level != lastPressure else { return }
        lastPressure = level
        if pressure.count == Trail.pressureLimit { pressure.removeFirst() }
        pressure.append((uptime(), .init(ageMs: 0, level: level)))
    }

    func recordSample(_ options: [String: Any], from webView: WKWebView) -> Bool {
        guard options.count == 2, let rawReason = options["reason"] as? String,
              let reason = Trail.SampleReason(rawValue: rawReason),
              let rawGauges = options["gauges"] as? [String: Any], !rawGauges.isEmpty,
              Activity.allGaugeNames.isSuperset(of: rawGauges.keys) else { return false }
        var gauges: [String: Int] = [:]
        for (key, value) in rawGauges {
            guard let count = Self.safeInteger(value, max: Trail.gaugeRange.upperBound) else { return false }
            gauges[key] = count
        }
        if reason == .start {
            clearSamples()
            sampleWebView = webView
        }
        // A new page must start capture before delayed ordinary writes can enter its trail.
        guard sampleWebView === webView else { return false }
        let point = (uptime(), Trail.Sample(ageMs: 0, reason: reason, gauges: gauges))
        if samples.count == Trail.sampleLimit { samples.removeFirst() }
        samples.append(point)
        if point.0 - (checkpoints.last?.0 ?? -.infinity) >= checkpointSpacing {
            // Keep the baseline and double the span of the coarse trail when it fills.
            if checkpoints.count == Activity.checkpointLimit {
                checkpoints = checkpoints.enumerated().compactMap { $0.offset.isMultiple(of: 2) ? $0.element : nil }
                checkpointSpacing *= 2
            }
            if point.0 - (checkpoints.last?.0 ?? -.infinity) >= checkpointSpacing { checkpoints.append(point) }
        }
        return true
    }

    func recordMilestone(_ options: [String: Any], from webView: WKWebView) -> Bool {
        guard sampleWebView === webView, let rawPhase = options["phase"] as? String,
              let phase = Activity.Milestone.Phase(rawValue: rawPhase),
              let open = Self.safeInteger(options["open"], max: MindRoomDiagnosticsStore.maximumSafeInteger),
              Set(options.keys).isSubset(of: ["phase", "open", "count"]) else { return false }
        let count = Self.safeInteger(options["count"], max: Trail.gaugeRange.upperBound)
        guard options["count"] == nil || count != nil else { return false }
        let step = Activity.Milestone(ageMs: 0, phase: phase, open: open, count: count)
        guard step.isValid else { return false }
        if milestones.count == Activity.milestoneLimit { milestones.removeFirst() }
        milestones.append((uptime(), step))
        return true
    }

    private static func safeInteger(_ raw: Any?, max: Int) -> Int? {
        guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        let value = number.doubleValue
        guard value >= 0, value <= Double(max), value.rounded(.towardZero) == value else { return nil }
        return Int(value)
    }

    func clearSamples(for webView: WKWebView?) {
        guard sampleWebView === webView else { return }
        clearSamples()
    }

    func clearSamples(keepRecording: Bool = false) {
        samples.removeAll()
        checkpoints.removeAll()
        milestones.removeAll()
        checkpointSpacing = 60
        if !keepRecording { sampleWebView = nil }
    }

    func freeze(for webView: WKWebView?) -> (resources: MindRoomPreExitResources?, activity: MindRoomPreExitActivity?) {
        let now = uptime()
        func age(_ at: TimeInterval) -> Int {
            Int(min(Double(MindRoomDiagnosticsStore.maximumSafeInteger), max(0, (now - at) * 1_000)))
        }
        func stampedSamples(_ points: [(TimeInterval, Trail.Sample)], gauges: Set<String>) -> [Trail.Sample] {
            points.compactMap { at, sample in
                let selected = sample.gauges.filter { gauges.contains($0.key) }
                guard !selected.isEmpty else { return nil }
                return .init(ageMs: age(at), reason: sample.reason, gauges: selected)
            }
        }
        let matches = webView != nil && sampleWebView === webView
        let recent = matches ? samples : []
        let resources = Trail(
            samples: stampedSamples(recent, gauges: Trail.gaugeNames),
            hostPressure: pressure.map { at, observation in .init(ageMs: age(at), level: observation.level) }
        )
        let activity = Activity(
            samples: stampedSamples(recent, gauges: Activity.gaugeNames),
            checkpoints: matches ? stampedSamples(checkpoints, gauges: Activity.allGaugeNames) : [],
            milestones: matches ? milestones.map { at, step in
                .init(ageMs: age(at), phase: step.phase, open: step.open, count: step.count)
            } : []
        )
        clearSamples(for: webView)
        pressure.removeAll()
        return (resources.isValid ? resources : nil, activity.isValid ? activity : nil)
    }
}
