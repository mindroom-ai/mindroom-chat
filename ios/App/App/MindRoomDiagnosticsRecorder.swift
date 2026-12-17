import Capacitor
import os
import OSLog
import UIKit
import WebKit

final class MindRoomDiagnosticsRecorder {
    typealias WebKitLogEntry = (date: Date, subsystem: String, category: String, message: String)

    static let shared = MindRoomDiagnosticsRecorder(store: .shared)

    private static let postTerminationWindow: TimeInterval = 2

    private let store: MindRoomDiagnosticsStore
    private let osLogQueue = DispatchQueue(label: "chat.mindroom.native-diagnostics-oslog", qos: .utility)
    private let enrichmentGroup = DispatchGroup()
    private let readWaitQueue = DispatchQueue(label: "chat.mindroom.native-diagnostics-read-wait", qos: .utility)
    private let enrichmentDelay: TimeInterval
    private let readWaitTimeout: TimeInterval
    private let webKitLogReader: (Date) throws -> [WebKitLogEntry]
    private let now: () -> Date
    private let launchedAt: Date
    let resourceHistory = MindRoomDiagnosticsResourceHistory()
    private var notificationTokens: [NSObjectProtocol] = []
    private var didStart = false
    private var lastMemoryWarningUptime: TimeInterval?

    init(
        store: MindRoomDiagnosticsStore,
        webKitLogReader: ((Date) throws -> [WebKitLogEntry])? = nil,
        now: @escaping () -> Date = Date.init,
        enrichmentDelay: TimeInterval = MindRoomDiagnosticsRecorder.postTerminationWindow,
        readWaitTimeout: TimeInterval = 4 // Leave headroom under the JS collector's 5 s deadline.
    ) {
        self.store = store
        self.enrichmentDelay = enrichmentDelay
        self.readWaitTimeout = readWaitTimeout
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
        resourceHistory.startPressureMonitoring()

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
        // Let late OSLog entries arrive without blocking Capacitor's reload.
        let scanDeadline = DispatchTime.now() + enrichmentDelay
        let since = max(launchedAt.addingTimeInterval(-5), terminatedAt.addingTimeInterval(-600))
        let group = enrichmentGroup
        group.enter()
        store.record(name: .webViewTerminationReason, data: data) { [weak self, osLogQueue] sequence in
            osLogQueue.asyncAfter(deadline: scanDeadline) { [weak self] in
                // Leave even if the recorder is gone; otherwise leave only after update is enqueued.
                defer { group.leave() }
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
            data.gpuProcessExitReason = details.gpuProcessExitReason
            data.gpuProcessExitDeltaMs = details.gpuProcessExitDeltaMs
            data.networkProcessExited = details.networkProcessExited
            data.invalidMessage = details.invalidMessage
            data.rbsInvalidationReason = details.rbsInvalidationReason
            data.webContentExitDomain = details.webContentExitDomain
            data.webContentExitCode = details.webContentExitCode
            data.webContentFootprintMb = details.webContentFootprintMb
            data.webContentJsHeapMb = details.webContentJsHeapMb
            data.webContentFootprintAgeMs = details.webContentFootprintAgeMs
        }
    }

    func clearDeepTraceResourceSamples(completion: @escaping (Bool) -> Void) {
        resourceHistory.clearSamples()
        store.clearArchivedResourceSamples(completion: completion)
    }

    func read(completion: @escaping (MindRoomDiagnosticsSnapshot) -> Void) {
        let deadline = DispatchTime.now() + readWaitTimeout
        readWaitQueue.async { [enrichmentGroup, store] in
            _ = enrichmentGroup.wait(timeout: deadline)
            // Completed enrichments have enqueued their updates ahead of this read on the store queue.
            store.read(completion: completion)
        }
    }

    private static let webKitSubsystem = "com.apple.WebKit"

    private static func readWebKitLog(since: Date) throws -> [WebKitLogEntry] {
        let logStore = try OSLogStore(scope: .currentProcessIdentifier)
        let predicate = NSPredicate(
            format: "(subsystem == %@ AND category IN %@) OR (subsystem == %@ AND category == %@) OR (subsystem == %@ AND category == %@)",
            webKitSubsystem, ["Process", "Loading", "ProcessSuspension", "PerformanceLogging", "IPC", "Memory", "MemoryPressure"],
            "com.apple.runningboard", "process", "com.apple.extensionkit", "launch"
        )
        let position = logStore.position(date: since)
        return try logStore.getEntries(at: position, matching: predicate).compactMap { entry in
            guard let log = entry as? OSLogEntryLog else { return nil }
            return (log.date, log.subsystem, log.category, log.composedMessage)
        }
    }

    private static let pageTerminationMarker = "WebPageProxy::processDidTerminate:"
    private static let pageTerminationDispatchMarker = "WebPageProxy::dispatchProcessDidTerminate:"
    private static let terminationMarkers = [
        "WebProcessProxy::processDidTerminateOrFailedToLaunch:",
        pageTerminationMarker,
        pageTerminationDispatchMarker
    ]

    private typealias TerminationMarker = (
        date: Date, marker: String, pageID: UInt64?, pid: Int?, reason: MindRoomWebKitTerminationReason?
    )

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
        let windowEnd = terminatedAt.addingTimeInterval(postTerminationWindow)
        var details = MindRoomDiagnosticState(osLogStatus: entries.isEmpty ? .empty : .available)
        var webKitExit: TerminationMarker?
        var loggedWebKitPIDs: Set<Int> = []
        var extensionExits: [(pid: Int, distance: TimeInterval)] = []
        let ordered = entries.sorted { $0.date < $1.date }
        let window = ordered.filter { (windowStart...windowEnd).contains($0.date) }
        // Resolve the WebContent PID before correlating exits, regardless of subsystem log order.
        for (date, subsystem, category, message) in window {
            if subsystem == "com.apple.extensionkit", category == "launch",
               let exit = webContentExtensionExit(in: message), let pid = Int(exit.1), pid > 0 {
                extensionExits.append((pid, abs(date.timeIntervalSince(terminatedAt))))
            }
            guard subsystem == webKitSubsystem else { continue }
            for line in message.split(whereSeparator: \.isNewline) {
                guard let marker = terminationMarkers.first(where: { line.contains($0) }) else { continue }
                let reason = logTerminationReason(line)
                let text = String(line)
                let pageID = logDigits(after: "[pageProxyID=", in: text).flatMap { UInt64($0) }
                let pid = ["terminatedPID=", "(pid ", "pid=", "[PID=", ", PID="].lazy.compactMap {
                    logDigits(after: $0, in: text).flatMap { Int($0) }
                }.first { $0 > 0 }
                let current: TerminationMarker = (date, marker, pageID, pid, reason)
                if let previous = webKitExit,
                   continuesPageTermination(from: previous, to: current, terminatedAt: terminatedAt) {
                    webKitExit = (date, marker, pageID, pid ?? previous.pid, reason ?? previous.reason)
                } else if date <= terminatedAt || webKitExit == nil {
                    // Prefer the last marker before the delegate callback. A later
                    // marker is only a fallback, not a replacement for an identified exit.
                    webKitExit = current
                } else {
                    continue
                }
                if let pid { loggedWebKitPIDs.insert(pid) }
            }
        }
        details.webkitTerminationReason = webKitExit?.reason
        // If the latest marker lacks a PID, an ExtensionKit exit for an earlier
        // marker's PID does not identify this process, even if it was logged late.
        let terminatedPID = webKitExit?.pid ?? extensionExits.lazy
            .filter { !loggedWebKitPIDs.contains($0.pid) }
            .min { $0.distance < $1.distance }?.pid

        for (date, subsystem, category, message) in window {
            guard subsystem == webKitSubsystem else {
                if let terminatedPID,
                   let status = webContentExitStatus(subsystem, category, message, terminatedPID: terminatedPID) {
                    details.webContentExitDomain = status.domain
                    details.webContentExitCode = status.code
                }
                continue
            }
            if let exit = gpuExit(in: message), exit.abnormal || details.gpuProcessExited != true {
                let limit = Double(MindRoomDiagnosticsStore.maximumSafeInteger)
                let delta = (date.timeIntervalSince(terminatedAt) * 1_000).rounded()
                details.gpuProcessExited = exit.abnormal ? true : nil
                details.gpuProcessExitReason = exit.reason
                details.gpuProcessExitDeltaMs = Int(max(-limit, min(limit, delta)))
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
        // Keep the best-effort memory fallback only when no older marker named a PID.
        if terminatedPID != nil || loggedWebKitPIDs.isEmpty,
           let dump = latestMemoryDump(ordered, terminatedAt: terminatedAt, terminatedPID: terminatedPID) {
            details.webContentFootprintMb = dump.footprint
            details.webContentJsHeapMb = dump.heap
            let ageMs = terminatedAt.timeIntervalSince(dump.date) * 1_000
            details.webContentFootprintAgeMs = Int(min(ageMs, Double(MindRoomDiagnosticsStore.maximumSafeInteger)))
        }
        return details
    }

    private static func continuesPageTermination(
        from previous: TerminationMarker, to current: TerminationMarker, terminatedAt: Date
    ) -> Bool {
        guard previous.marker == pageTerminationMarker, current.marker == pageTerminationDispatchMarker,
              current.pageID == nil || previous.pageID == nil || current.pageID == previous.pageID,
              current.pid == nil || previous.pid == nil || current.pid == previous.pid,
              current.reason == nil || previous.reason == nil || current.reason == previous.reason else { return false }

        // Cleanup can delay dispatch. Keep the time limit across the callback or without a shared page ID.
        let samePage = current.pageID != nil && current.pageID == previous.pageID
        let sameSideOfCallback = (current.date <= terminatedAt) == (previous.date <= terminatedAt)
        return (samePage && sameSideOfCallback) || current.date.timeIntervalSince(previous.date) <= 0.01
    }

    private static func logTerminationReason(_ line: Substring) -> MindRoomWebKitTerminationReason? {
        guard let start = line.range(of: "reason=")?.upperBound else { return nil }
        let token = line[start...].prefix { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_") }
        return token.isEmpty ? nil : terminationReasons[String(token)] ?? .other
    }

    private static let gpuExitMarkers = [
        "GPUProcessProxy::gpuProcessExited", "WebProcessPool::gpuProcessDidExit", "WebProcessProxy::gpuProcessExited"
    ]

    private static func gpuExit(in message: String) -> (abnormal: Bool, reason: MindRoomWebKitTerminationReason?)? {
        var exit: (abnormal: Bool, reason: MindRoomWebKitTerminationReason?)?
        for line in message.split(whereSeparator: \.isNewline) {
            if let end = gpuExitMarkers.lazy.compactMap({ line.range(of: $0)?.upperBound }).first,
               !line[end...].hasPrefix(": GPU Process has crashed more than ") {
                let reason = logTerminationReason(line[end...])
                let abnormal = reason != .idleExit && reason != .requestedByClient
                if abnormal || exit?.abnormal != true { exit = (abnormal, reason) }
            }
            if line.contains("GPUProcessProxy::didClose"), exit?.abnormal != true { exit = (true, nil) }
        }
        return exit
    }

    private static func webContentExtensionExit(in message: String) -> Regex<(Substring, Substring)>.Match? {
        message.firstMatch(of: #/extension<com\.apple\.WebKit\.WebContent(?![A-Za-z0-9])(?:(?!extension<)[^\r\n])*?:([0-9]+)\] terminated with /#)
    }

    private static func webContentExitStatus(_ subsystem: String, _ category: String, _ message: String, terminatedPID: Int)
        -> (domain: String?, code: Int?)? {
        let start: String.Index
        switch (subsystem, category) {
        case ("com.apple.runningboard", "process"):
            guard let match = message.range(of: "Firing exit handlers for \(terminatedPID) ") else { return nil }
            start = match.upperBound
        case ("com.apple.extensionkit", "launch"):
            guard let match = webContentExtensionExit(in: message), Int(match.1) == terminatedPID else { return nil }
            start = match.range.upperBound
        default:
            return nil
        }
        guard let status = message[start...].firstMatch(of: #/^[^\r\n]*?<RBSProcessExitStatus\|([^>\r\n]*)>/#)?.1 else {
            return nil
        }
        let domain = status.firstMatch(of: #/(?:^|[\s,;])domain:\s*([^\s,;]+)/#)?.1
        let code = status.firstMatch(of: #/(?:^|[\s,;])code:\s*([^\s,;]+)/#)?.1
        return (domain.map(exitDomain), code.flatMap(exitCode))
    }

    private static func exitDomain(_ token: Substring) -> String {
        let name = String(token.prefix { $0 != "(" })
        if MindRoomDiagnosticState.webContentExitDomains.contains(name) { return name }
        let id = token.firstMatch(of: #/\(([0-9]+)\)$/#)?.1 ?? token
        let unknown = "unknown(\(id))"
        return MindRoomDiagnosticState.isValidWebContentExitDomain(unknown) ? unknown : "other"
    }

    private static func exitCode(_ token: Substring) -> Int? {
        let number = token.firstMatch(of: #/\(([^()]*)\)$/#)?.1 ?? token
        let hex = number.hasPrefix("0x") || number.hasPrefix("0X")
        return clampedLogInteger(hex ? number.dropFirst(2) : number, radix: hex ? 16 : 10)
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
        for (index, (date, subsystem, category, message)) in ordered.enumerated()
        where date <= terminatedAt && subsystem == webKitSubsystem &&
              (category == "PerformanceLogging" || category == "MemoryPressure") {
            guard let marker = message.range(of: "WebContent["),
                  let end = message[marker.upperBound...].firstIndex(of: "]"),
                  let pid = Int(message[marker.upperBound..<end]) else { continue }
            var dump = MemoryDump(index: index, date: date)
            if let footprint = standaloneFootprintMb(category, message) {
                dump.footprint = footprint
            } else if category == "PerformanceLogging" {
                let footprint = logInteger(after: "phys_footprint_mb: ", in: message)
                let heap = logInteger(after: "javascript_gc_heap_capacity_mb: ", in: message)
                let isHeader = message.contains("Memory usage info dump")
                guard isHeader || footprint != nil || heap != nil else { continue }
                if !isHeader, let previous = active[pid], date.timeIntervalSince(previous.date) <= 2 { dump = previous }
                dump.footprint = footprint ?? dump.footprint
                dump.heap = heap ?? dump.heap
                active[pid] = dump
            }
            if dump.footprint != nil || dump.heap != nil {
                if dump.index >= (latest?.index ?? -1) { latest = dump }
                if pid == terminatedPID, dump.index >= (matching?.index ?? -1) { matching = dump }
            }
        }
        return terminatedPID != nil ? matching : latest
    }

    private static func standaloneFootprintMb(_ category: String, _ message: String) -> Int? {
        switch category {
        case "PerformanceLogging":
            let bytes = message.firstMatch(of: #/PerformanceMonitor::measurePostLoadMemoryUsage: Process was using ([0-9]+) bytes/#)?.1
            return bytes.flatMap { UInt64($0) }.map { Int($0 / 1_048_576) }
        case "MemoryPressure":
            if message.contains("Memory pressure relief: Total:"),
               let after = message.firstMatch(of: #/res\+swap = [0-9]+\/([0-9]+)\//#)?.1,
               let bytes = UInt64(after) {
                return Int(bytes / 1_048_576)
            }
            let mb = message.firstMatch(of: #/(?:Current|New) memory footprint: ([0-9]+) MB/#)?.1
            return mb.flatMap { clampedLogInteger($0, radix: 10) }
        default:
            return nil
        }
    }

    private static func logDigits(after marker: String, in message: String) -> Substring? {
        guard let start = message.range(of: marker)?.upperBound else { return nil }
        let digits = message[start...].prefix { $0.isASCII && $0.isNumber }
        return digits.isEmpty ? nil : digits
    }

    private static func logInteger(after marker: String, in message: String) -> Int? {
        logDigits(after: marker, in: message).flatMap { clampedLogInteger($0, radix: 10) }
    }

    private static func clampedLogInteger(_ digits: Substring, radix: Int) -> Int? {
        guard !digits.isEmpty else { return nil }
        var value = 0
        for char in digits {
            guard char.isASCII, let digit = char.hexDigitValue, digit < radix else { return nil }
            value = min(value * radix + digit, MindRoomDiagnosticsStore.maximumSafeInteger)
        }
        return value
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
            if name == .navigationStarted { resourceHistory.clearSamples(for: webView) }
            if name == .webViewTerminated { data.preExitResources = resourceHistory.freeze(for: webView) }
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
