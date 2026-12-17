import CoreFoundation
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
    static let gaugeNames: Set<String> = [
        "room_live_events", "thread_events", "sdk_non_live_timelines", "sdk_non_live_events",
        "sdk_pending_pagination", "thread_seed_events", "cache_open_transactions", "avatar_cache_entries",
        "dom_nodes", "shadow_dom_nodes", "wasm_memory_mb", "object_url_mb", "image_decoded_mb", "canvas_mb"
    ]

    let samples: [Sample]
    let hostPressure: [Pressure]

    var isValid: Bool {
        func validAges(_ ages: [Int]) -> Bool {
            ages.allSatisfy((0...MindRoomDiagnosticsStore.maximumSafeInteger).contains) &&
                zip(ages, ages.dropFirst()).allSatisfy { $0.0 >= $0.1 }
        }
        return samples.count <= Self.sampleLimit && hostPressure.count <= Self.pressureLimit &&
            (!samples.isEmpty || !hostPressure.isEmpty) &&
            validAges(samples.map(\.ageMs)) && validAges(hostPressure.map(\.ageMs)) &&
            samples.allSatisfy { sample in
                !sample.gauges.isEmpty && Self.gaugeNames.isSuperset(of: sample.gauges.keys) &&
                    sample.gauges.values.allSatisfy(Self.gaugeRange.contains)
            }
    }
}

// Main-thread only, like Capacitor's navigation notifications. Nothing is written until an exit.
final class MindRoomDiagnosticsResourceHistory {
    private typealias Trail = MindRoomPreExitResources
    private let uptime: () -> TimeInterval
    private var pressureSource: DispatchSourceMemoryPressure?
    private var lastPressure: Trail.PressureLevel?
    private weak var sampleWebView: WKWebView?
    private var samples: [(TimeInterval, Trail.Sample)] = []
    private var pressure: [(TimeInterval, Trail.Pressure)] = []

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
              Trail.gaugeNames.isSuperset(of: rawGauges.keys) else { return false }
        var gauges: [String: Int] = [:]
        for (key, value) in rawGauges {
            guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return false }
            let numeric = number.doubleValue
            guard numeric >= 0, numeric <= Double(Trail.gaugeRange.upperBound),
                  numeric.rounded(.towardZero) == numeric else { return false }
            gauges[key] = Int(numeric)
        }
        if sampleWebView !== webView || reason == .start { samples.removeAll() }
        sampleWebView = webView
        if samples.count == Trail.sampleLimit { samples.removeFirst() }
        samples.append((uptime(), .init(ageMs: 0, reason: reason, gauges: gauges)))
        return true
    }

    func clearSamples(for webView: WKWebView?) {
        guard sampleWebView === webView else { return }
        clearSamples()
    }

    func clearSamples() {
        samples.removeAll()
        sampleWebView = nil
    }

    func freeze(for webView: WKWebView?) -> MindRoomPreExitResources? {
        let now = uptime()
        func age(_ at: TimeInterval) -> Int {
            Int(min(Double(MindRoomDiagnosticsStore.maximumSafeInteger), max(0, (now - at) * 1_000)))
        }
        let trail = Trail(
            samples: sampleWebView === webView ? samples.map { at, sample in
                .init(ageMs: age(at), reason: sample.reason, gauges: sample.gauges)
            } : [],
            hostPressure: pressure.map { at, observation in
                .init(ageMs: age(at), level: observation.level)
            }
        )
        clearSamples(for: webView)
        pressure.removeAll()
        return trail.samples.isEmpty && trail.hostPressure.isEmpty ? nil : trail
    }
}
