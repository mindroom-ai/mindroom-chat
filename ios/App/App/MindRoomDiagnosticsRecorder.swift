import Capacitor
import os
import OSLog
import UIKit
import WebKit

final class MindRoomDiagnosticsRecorder {
    typealias WebKitLogEntry = (date: Date, category: String, message: String)

    static let shared = MindRoomDiagnosticsRecorder(store: .shared)

    private let store: MindRoomDiagnosticsStore
    private let osLogQueue = DispatchQueue(label: "chat.mindroom.native-diagnostics-oslog", qos: .utility)
    private let webKitLogReader: (Date) throws -> [WebKitLogEntry]
    private let now: () -> Date
    private let launchedAt: Date
    private var notificationTokens: [NSObjectProtocol] = []
    private var didStart = false
    private var lastMemoryWarningUptime: TimeInterval?

    init(
        store: MindRoomDiagnosticsStore,
        webKitLogReader: ((Date) throws -> [WebKitLogEntry])? = nil,
        now: @escaping () -> Date = Date.init
    ) {
        self.store = store
        self.webKitLogReader = webKitLogReader ?? Self.readWebKitLog
        self.now = now
        launchedAt = now()
    }

    func start(application: UIApplication) {
        guard Thread.isMainThread else {
            DispatchQueue.main.sync { self.start(application: application) }
            return
        }
        guard !didStart else { return }
        didStart = true

        observe(.capacitorWebViewNavigationStarted, as: .navigationStarted)
        observe(.capacitorWebViewNavigationFinished, as: .navigationFinished)
        observe(.capacitorWebViewNavigationFailed, as: .navigationFailed)
        observe(.capacitorWebViewNavigationProvisionalFailed, as: .navigationProvisionalFailed)
        observe(.capacitorWebViewTerminated, as: .webViewTerminated)
        store.record(
            name: .appLaunch,
            data: MindRoomDiagnosticState(applicationState: application.applicationState.rawValue)
        )
    }

    func recordMemoryWarning(application: UIApplication) {
        onMain { [self] in
            lastMemoryWarningUptime = ProcessInfo.processInfo.systemUptime
            store.record(
                name: .memoryWarning,
                data: MindRoomDiagnosticState(applicationState: application.applicationState.rawValue)
            )
        }
    }

    func recordScene(_ name: MindRoomDiagnosticEventName, scene: UIScene) {
        onMain { [self] in
            store.record(name: name, data: webViewState(bridgeWebView(in: scene), scene: scene))
        }
    }

    // WebKit invokes _webView:webContentProcessDidTerminateWithReason: on the main thread,
    // matching recordMemoryWarning's access to lastMemoryWarningUptime.
    func recordTerminationReason(_ reason: Int, webView: WKWebView) {
        let names = ["memory", "cpu", "client", "crash", "shared_process_crash_limit"]
        var data = webViewState(webView)
        data.terminationReason = names.indices.contains(reason) ? names[reason] : "unknown(\(reason))"
        // os_proc_available_memory() measures host UIProcess headroom, not WebContent's separate XPC limit.
        data.availableMemoryBytes = min(
            Int(clamping: os_proc_available_memory()),
            MindRoomDiagnosticsStore.maximumSafeInteger
        )
        data.msSinceMemoryWarning = lastMemoryWarningUptime.map {
            min(
                max(0, Int((ProcessInfo.processInfo.systemUptime - $0) * 1_000)),
                MindRoomDiagnosticsStore.maximumSafeInteger
            )
        }
        data.osLogStatus = .pending
        let terminatedAt = now()
        let since = max(launchedAt.addingTimeInterval(-5), terminatedAt.addingTimeInterval(-600))
        store.record(name: .webViewTerminationReason, data: data) { [weak self] sequence in
            self?.osLogQueue.async { [weak self] in
                self?.enrichTerminationReason(sequence: sequence, since: since, terminatedAt: terminatedAt)
            }
        }
    }

    private func enrichTerminationReason(sequence: Int, since: Date, terminatedAt: Date) {
        let details: MindRoomDiagnosticState
        do {
            details = Self.parseTerminationDetails(try webKitLogReader(since), terminatedAt: terminatedAt)
        } catch {
            details = MindRoomDiagnosticState(osLogStatus: .unavailable)
        }
        store.update(sequence: sequence) { data in
            data.osLogStatus = details.osLogStatus
            data.webkitTerminationReason = details.webkitTerminationReason
            data.gpuProcessExited = details.gpuProcessExited
            data.networkProcessExited = details.networkProcessExited
            data.invalidMessage = details.invalidMessage
            data.rbsInvalidationReason = details.rbsInvalidationReason
            data.webContentFootprintMb = details.webContentFootprintMb
            data.webContentJsHeapMb = details.webContentJsHeapMb
            data.webContentFootprintAgeMs = details.webContentFootprintAgeMs
        }
    }

    func read(completion: @escaping (MindRoomDiagnosticsSnapshot) -> Void) {
        store.read(completion: completion)
    }

    private static func readWebKitLog(since: Date) throws -> [WebKitLogEntry] {
        let logStore = try OSLogStore(scope: .currentProcessIdentifier)
        let predicate = NSPredicate(
            format: "subsystem == %@ AND category IN %@",
            "com.apple.WebKit", ["Process", "Loading", "ProcessSuspension", "PerformanceLogging", "IPC", "Memory"]
        )
        let position = logStore.position(date: since)
        return try logStore.getEntries(at: position, matching: predicate).compactMap { entry in
            guard let log = entry as? OSLogEntryLog else { return nil }
            return (log.date, log.category, log.composedMessage)
        }
    }

    private static let terminationMarkers = [
        "WebProcessProxy::processDidTerminateOrFailedToLaunch:",
        "WebPageProxy::processDidTerminate:",
        "WebPageProxy::dispatchProcessDidTerminate:"
    ]

    private static let terminationReasons: [String: MindRoomWebKitTerminationReason] = [
        "ExceededMemoryLimit": .exceededMemoryLimit,
        "ExceededCPULimit": .exceededCPULimit,
        "RequestedByClient": .requestedByClient,
        "IdleExit": .idleExit,
        "Unresponsive": .unresponsive,
        "Crash": .crash,
        "ExceededProcessCountLimit": .exceededProcessCountLimit,
        "NavigationSwap": .navigationSwap,
        "RequestedByNetworkProcess": .requestedByNetworkProcess,
        "RequestedByGPUProcess": .requestedByGPUProcess,
        "RequestedByModelProcess": .requestedByModelProcess,
        "InvalidMessageToUIProcess": .invalidMessageToUIProcess,
        "GPUProcessCrashedTooManyTimes": .gpuProcessCrashedTooManyTimes,
        "ModelProcessCrashedTooManyTimes": .modelProcessCrashedTooManyTimes,
        "NonMainFrameWebContentProcessCrash": .nonMainFrameWebContentProcessCrash
    ]

    static func parseTerminationDetails(_ entries: [WebKitLogEntry], terminatedAt: Date) -> MindRoomDiagnosticState {
        let windowStart = terminatedAt.addingTimeInterval(-15)
        let windowEnd = terminatedAt.addingTimeInterval(2)
        var details = MindRoomDiagnosticState(osLogStatus: entries.isEmpty ? .empty : .available)
        var terminatedPID: Int?
        let ordered = entries.sorted { $0.date < $1.date }
        for (date, category, message) in ordered where (windowStart...windowEnd).contains(date) {
            for line in message.split(whereSeparator: \.isNewline)
            where terminationMarkers.contains(where: { line.contains($0) }) {
                guard let reasonStart = line.range(of: "reason=")?.upperBound else { continue }
                let token = line[reasonStart...].prefix { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_") }
                guard !token.isEmpty else { continue }
                details.webkitTerminationReason = terminationReasons[String(token)] ?? .other
                let pid = ["terminatedPID=", "(pid ", "pid=", "[PID="].lazy.compactMap {
                    logDigits(after: $0, in: String(line)).flatMap { Int($0) }
                }.first { $0 > 0 }
                if let pid { terminatedPID = pid }
            }
            if message.contains("GPUProcessProxy::gpuProcessExited") || message.contains("GPUProcessProxy::didClose") {
                details.gpuProcessExited = true
            }
            if message.contains("NetworkProcessProxy::didClose") || message.contains("NetworkProcessProxy::networkProcessDidClose") {
                details.networkProcessExited = true
            }
            if message.contains("didReceiveInvalidMessage") || message.contains("Received an invalid message") {
                details.invalidMessage = true
            }
            if category == "ProcessSuspension", let reason = logInteger(after: "invalidation reason: ", in: message) {
                details.rbsInvalidationReason = reason
            }
        }
        if let dump = latestMemoryDump(ordered, terminatedAt: terminatedAt, terminatedPID: terminatedPID) {
            details.webContentFootprintMb = dump.footprint
            details.webContentJsHeapMb = dump.heap
            let ageMs = terminatedAt.timeIntervalSince(dump.date) * 1_000
            details.webContentFootprintAgeMs = Int(min(ageMs, Double(MindRoomDiagnosticsStore.maximumSafeInteger)))
        }
        return details
    }

    private struct MemoryDump {
        let index: Int
        let date: Date
        var footprint: Int?
        var heap: Int?
    }

    private static func latestMemoryDump(_ ordered: [WebKitLogEntry], terminatedAt: Date, terminatedPID: Int?)
        -> MemoryDump? {
        var active: [Int: MemoryDump] = [:]
        var latest: MemoryDump?
        var matching: MemoryDump?
        for (index, (date, category, message)) in ordered.enumerated()
        where date <= terminatedAt && category == "PerformanceLogging" {
            guard let marker = message.range(of: "WebContent["),
                  let end = message[marker.upperBound...].firstIndex(of: "]"),
                  let pid = Int(message[marker.upperBound..<end]) else { continue }
            let footprint = logInteger(after: "phys_footprint_mb: ", in: message)
            let heap = logInteger(after: "javascript_gc_heap_capacity_mb: ", in: message)
            let isHeader = message.contains("Memory usage info dump")
            guard isHeader || footprint != nil || heap != nil else { continue }
            var dump = active[pid] ?? MemoryDump(index: index, date: date)
            if isHeader || date.timeIntervalSince(dump.date) > 2 {
                dump = MemoryDump(index: index, date: date)
            }
            dump.footprint = footprint ?? dump.footprint
            dump.heap = heap ?? dump.heap
            active[pid] = dump
            if dump.footprint != nil || dump.heap != nil {
                if dump.index >= (latest?.index ?? -1) { latest = dump }
                if pid == terminatedPID, dump.index >= (matching?.index ?? -1) { matching = dump }
            }
        }
        return terminatedPID != nil ? matching : latest
    }

    private static func logDigits(after marker: String, in message: String) -> Substring? {
        guard let start = message.range(of: marker)?.upperBound else { return nil }
        let digits = message[start...].prefix { $0.isASCII && $0.isNumber }
        return digits.isEmpty ? nil : digits
    }

    private static func logInteger(after marker: String, in message: String) -> Int? {
        logDigits(after: marker, in: message)?.utf8.reduce(0) {
            min($0 * 10 + Int($1) - 48, MindRoomDiagnosticsStore.maximumSafeInteger)
        }
    }

    private func observe(_ notificationName: Notification.Name, as eventName: MindRoomDiagnosticEventName) {
        notificationTokens.append(
            NotificationCenter.default.addObserver(
                forName: notificationName,
                object: nil,
                queue: .main
            ) { [weak self] notification in
                self?.recordNavigation(eventName, notification: notification)
            }
        )
    }

    private func recordNavigation(_ name: MindRoomDiagnosticEventName, notification: Notification) {
        onMain { [self] in
            let webView = notification.object as? WKWebView
            var data = webViewState(webView)
            if let error = notification.userInfo?["error"] as? Error {
                let safeError = MindRoomDiagnosticState(error: error)
                data.errorDomain = safeError.errorDomain
                data.errorCode = safeError.errorCode
            }
            store.record(name: name, data: data)
        }
    }

    private func bridgeWebView(in scene: UIScene) -> WKWebView? {
        guard let windowScene = scene as? UIWindowScene else { return nil }
        return windowScene.windows
            .compactMap { $0.rootViewController as? MindRoomBridgeViewController }
            .compactMap(\.webView)
            .first
    }

    private func webViewState(_ webView: WKWebView?, scene: UIScene? = nil) -> MindRoomDiagnosticState {
        guard let webView else {
            return MindRoomDiagnosticState(
                applicationState: UIApplication.shared.applicationState.rawValue,
                sceneState: scene?.activationState.rawValue
            )
        }
        let backgroundAlpha = webView.backgroundColor?.cgColor.alpha ?? 0
        return MindRoomDiagnosticState(
            applicationState: UIApplication.shared.applicationState.rawValue,
            sceneState: scene?.activationState.rawValue ?? webView.window?.windowScene?.activationState.rawValue,
            loading: webView.isLoading,
            progress: webView.estimatedProgress,
            attached: webView.window != nil,
            hidden: webView.isHidden,
            opaque: webView.isOpaque,
            transparent: !webView.isOpaque || webView.alpha < 1 || backgroundAlpha < 1,
            emptyBounds: webView.bounds.isEmpty
        )
    }

    private func onMain(_ action: @escaping () -> Void) {
        if Thread.isMainThread {
            action()
        } else {
            DispatchQueue.main.async(execute: action)
        }
    }
}

// WebKit's WKNavigationDelegatePrivate callback, added to Capacitor's delegate class so we capture
// _WKProcessTerminationReason before reload. When a delegate implements this selector, WebKit invokes
// it instead of webViewWebContentProcessDidTerminate: (NavigationState::processDidTerminate), so
// forward to Capacitor's handler to preserve its bridge reset, reload, and webview.terminated event.
// Re-check when upgrading Capacitor in case WebViewDelegationHandler implements this selector itself.
extension WebViewDelegationHandler {
    @objc(_webView:webContentProcessDidTerminateWithReason:)
    func mindRoomWebView(_ webView: WKWebView, webContentProcessDidTerminateWithReason reason: Int) {
        MindRoomDiagnosticsRecorder.shared.recordTerminationReason(reason, webView: webView)
        webViewWebContentProcessDidTerminate(webView)
    }
}
