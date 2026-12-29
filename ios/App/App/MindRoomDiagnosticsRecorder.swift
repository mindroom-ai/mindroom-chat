import Capacitor
import CoreFoundation
import os
import OSLog
import UIKit
import WebKit

final class MindRoomDiagnosticsRecorder {
    typealias WebKitLogEntry = (date: Date, subsystem: String, category: String, message: String)
    struct WebContentExit {
        let date: Date
        let pid: Int?
        var overlapped = false
        var evidenceCutoff: Date? = nil

        func validated(at callback: Date) -> Self? {
            // The cutoff can legitimately be later than the next callback; validate the exit's own time.
            (0...MindRoomWebKitMemory.windowSeconds).contains(callback.timeIntervalSince(date)) ? self : nil
        }
    }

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
    private let terminationGeneration = OSAllocatedUnfairLock(initialState: 0)
    private var previousWebContentExit: WebContentExit? // Only accessed on the serial OSLog queue.
    let resourceHistory = MindRoomDiagnosticsResourceHistory()
    private var notificationTokens: [NSObjectProtocol] = []
    private var didStart = false
    private var lastMemoryWarningUptime: TimeInterval?
    private var lastWebKitMemoryRequestUptime: TimeInterval?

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
        observe(.capacitorWebViewNavigationCommitted) { [weak self] notification in
            // A provisional load can fail while the traced document remains active.
            self?.resourceHistory.clearSamples(for: notification.object as? WKWebView)
        }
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
        let generation = terminationGeneration.withLock {
            $0 &+= 1
            return $0
        }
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
        let since = max(launchedAt.addingTimeInterval(-5), terminatedAt.addingTimeInterval(-MindRoomWebKitMemory.windowSeconds))
        let group = enrichmentGroup
        group.enter()
        store.record(name: .webViewTerminationReason, data: data) { [weak self, osLogQueue] sequence in
            osLogQueue.asyncAfter(deadline: scanDeadline) { [weak self] in
                // Leave even if the recorder is gone; otherwise leave only after update is enqueued.
                defer { group.leave() }
                self?.enrichTerminationReason(sequence: sequence, since: since, terminatedAt: terminatedAt,
                                              generation: generation)
            }
        }
    }

    private func enrichTerminationReason(sequence: Int, since: Date, terminatedAt: Date, generation: Int) {
        let capture = Result { try webKitLogReader(since) }
        // A newer callback during capture makes late-only exit evidence ambiguous.
        let overlapped = terminationGeneration.withLock { $0 != generation }
        let prior = previousWebContentExit?.validated(at: terminatedAt)
        let details: MindRoomDiagnosticState
        let pid: Int?
        switch capture {
        case .success(let entries):
            (details, pid) = Self.parseTerminationDetails(
                entries, terminatedAt: terminatedAt, after: prior, overlapped: overlapped
            )
        case .failure:
            details = MindRoomDiagnosticState(osLogStatus: .unavailable)
            pid = nil
        }
        // Closing an unresolved overlap retires its entire capture window, even if the reader failed.
        let closesUnresolvedOverlap = !overlapped && pid == nil && prior?.overlapped == true
        let cutoff = terminatedAt.addingTimeInterval(closesUnresolvedOverlap ? Self.postTerminationWindow : 0)
        previousWebContentExit = WebContentExit(
            date: terminatedAt, pid: pid, overlapped: overlapped,
            evidenceCutoff: max(cutoff, prior?.evidenceCutoff ?? .distantPast)
        )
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
            data.webContentMemory = details.webContentMemory
        }
    }

    func recordResourceSample(_ options: [String: Any], from webView: WKWebView) -> Bool {
        guard resourceHistory.recordSample(options, from: webView) else { return false }
        // Reuse the Deep trace sampler's visible cadence, with no native timer to stop or restore.
        let reason = options["reason"] as? String
        guard (reason == "start" || reason == "interval"), UIApplication.shared.applicationState != .background else {
            return true
        }
        let uptime = ProcessInfo.processInfo.systemUptime
        // Allow a late bridge sample without letting reloads or toggles flood notifyd.
        guard uptime - (lastWebKitMemoryRequestUptime ?? -.infinity) >= 50 else { return true }
        lastWebKitMemoryRequestUptime = uptime
        // The Darwin notify center is system-wide. Post only WebKit's statistics request.
        CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(),
            CFNotificationName("com.apple.WebKit.logMemStats" as CFString), nil, nil, true)
        return true
    }

    func clearDeepTraceResourceSamples(completion: @escaping (Bool) -> Void) {
        resourceHistory.clearSamples(keepRecording: true)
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

    static func parseTerminationDetails(
        _ entries: [WebKitLogEntry], terminatedAt: Date, after previousExit: WebContentExit? = nil,
        overlapped: Bool = false
    ) -> (details: MindRoomDiagnosticState, pid: Int?) {
        let windowStart = terminatedAt.addingTimeInterval(-15)
        let windowEnd = terminatedAt.addingTimeInterval(postTerminationWindow)
        var details = MindRoomDiagnosticState(osLogStatus: entries.isEmpty ? .empty : .available)
        let ordered = entries.sorted { $0.date < $1.date }
        let prior = previousExit?.validated(at: terminatedAt)
        let evidenceCutoff = prior?.evidenceCutoff ?? prior?.date ?? .distantPast
        let requiresAnchor = overlapped || prior?.overlapped == true

        var markers: [TerminationMarker] = []
        var firstWebKitExitByPID: [Int: Date] = [:]
        var firstSystemExitByPID: [Int: Date] = [:]
        var extensionExits: [(pid: Int, date: Date)] = []
        let window = ordered.filter { (windowStart...windowEnd).contains($0.date) }
        for (date, subsystem, category, message) in window {
            if let exit = processExitReport(subsystem, category, message), let pid = Int(exit.1), pid > 0 {
                if firstSystemExitByPID[pid] == nil { firstSystemExitByPID[pid] = date }
                if subsystem == "com.apple.extensionkit" { extensionExits.append((pid, date)) }
            }
            guard subsystem == webKitSubsystem else { continue }
            for line in message.split(whereSeparator: \.isNewline) {
                guard let marker = terminationMarkers.first(where: { line.contains($0) }) else { continue }
                let text = String(line)
                let pid = ["terminatedPID=", "(pid ", "pid=", "[PID=", ", PID="].lazy.compactMap {
                    logDigits(after: $0, in: text).flatMap { Int($0) }
                }.first { $0 > 0 }
                if let pid, firstWebKitExitByPID[pid] == nil { firstWebKitExitByPID[pid] = date }
                let reason = logTerminationReason(line)
                let pageID = logDigits(after: "[pageProxyID=", in: text).flatMap { UInt64($0) }
                markers.append((date, marker, pageID, pid, reason))
            }
        }
        // Identify WebContent via WebKit or ExtensionKit, then date each exit by its earliest report.
        let webContentPIDs = Set(firstWebKitExitByPID.keys).union(extensionExits.map(\.pid))
        let anchors = firstWebKitExitByPID.merging(firstSystemExitByPID.filter { webContentPIDs.contains($0.key) },
                                                  uniquingKeysWith: min)
        var stalePIDs = Set(anchors.lazy.filter { $0.value <= evidenceCutoff }.map(\.key))
        if let pid = prior?.pid { stalePIDs.insert(pid) }

        // A report after an unresolved overlapping callback could still belong to that exit.
        var anchoredPID: Int?
        if requiresAnchor, prior?.overlapped != true || prior?.pid != nil {
            let fresh = anchors.filter { $0.value <= terminatedAt && !stalePIDs.contains($0.key) }
            if fresh.count == 1 { anchoredPID = fresh.first?.key }
        }
        var webKitExit: TerminationMarker?
        for current in markers where current.date > evidenceCutoff && current.pid.map(stalePIDs.contains) != true {
            let (date, marker, pageID, pid, reason) = current
            if requiresAnchor {
                guard let anchoredPID, pid == nil || pid == anchoredPID else { continue }
            }
            if let previous = webKitExit,
               continuesPageTermination(from: previous, to: current, terminatedAt: terminatedAt) {
                webKitExit = (previous.date, marker, pageID, pid ?? previous.pid, reason ?? previous.reason)
            } else if (!requiresAnchor || pid != nil || webKitExit?.pid == nil) && (date <= terminatedAt || webKitExit == nil) {
                // Prefer a pre-callback marker, without replacing an anchored PID with a PID-less marker.
                webKitExit = current
            }
        }
        if requiresAnchor && webKitExit?.pid != anchoredPID { webKitExit = nil }
        details.webkitTerminationReason = webKitExit?.reason
        // Only an isolated callback can fall back to the closest otherwise unclaimed ExtensionKit report.
        let terminatedPID = requiresAnchor ? anchoredPID : webKitExit?.pid ?? extensionExits.lazy
            .filter { !stalePIDs.contains($0.pid) && firstWebKitExitByPID[$0.pid] == nil }
            .min { abs($0.date.timeIntervalSince(terminatedAt)) < abs($1.date.timeIntervalSince(terminatedAt)) }?.pid
        let memoryCutoff = min(terminatedAt, webKitExit?.date ?? terminatedAt, terminatedPID.flatMap { anchors[$0] } ?? terminatedAt)
        for (date, subsystem, category, message) in window {
            guard subsystem == webKitSubsystem else {
                if date > evidenceCutoff, let terminatedPID,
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
        // Without an owner, even the legacy scalars can belong to the wrong exit in an overlap.
        guard terminatedPID != nil || !requiresAnchor else { return (details, nil) }
        let evidence: MindRoomWebKitMemory.Evidence = terminatedPID.map { .attributed(pid: $0) }
            ?? .legacy(after: evidenceCutoff, excluding: stalePIDs.union(firstWebKitExitByPID.keys))
        let memory = MindRoomWebKitMemory.parse(ordered, terminatedAt: terminatedAt, through: memoryCutoff, evidence: evidence)
        details.webContentMemory = memory.history
        if let summary = memory.summary {
            details.webContentFootprintMb = summary.footprint
            details.webContentJsHeapMb = summary.heap
            details.webContentFootprintAgeMs = summary.ageMs
        }
        return (details, terminatedPID)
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

    private static func processExitReport(_ subsystem: String, _ category: String, _ message: String)
        -> Regex<(Substring, Substring)>.Match? {
        switch (subsystem, category) {
        case ("com.apple.runningboard", "process"):
            return message.firstMatch(of: #/Firing exit handlers for ([0-9]+) /#)
        case ("com.apple.extensionkit", "launch"):
            return message.firstMatch(of: #/extension<com\.apple\.WebKit\.WebContent(?![A-Za-z0-9])(?:(?!extension<)[^\r\n])*?:([0-9]+)\] terminated with /#)
        default:
            return nil
        }
    }

    private static func webContentExitStatus(_ subsystem: String, _ category: String, _ message: String, terminatedPID: Int)
        -> (domain: String?, code: Int?)? {
        guard let report = processExitReport(subsystem, category, message), Int(report.1) == terminatedPID,
              let status = message[report.range.upperBound...].firstMatch(of: #/^[^\r\n]*?<RBSProcessExitStatus\|([^>\r\n]*)>/#)?.1 else {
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

    private static func logDigits(after marker: String, in message: String) -> Substring? {
        guard let start = message.range(of: marker)?.upperBound else { return nil }
        let digits = message[start...].prefix { $0.isASCII && $0.isNumber }
        return digits.isEmpty ? nil : digits
    }

    private static func logInteger(after marker: String, in message: String) -> Int? {
        logDigits(after: marker, in: message).flatMap { clampedLogInteger($0, radix: 10) }
    }

    static func clampedLogInteger(_ digits: Substring, radix: Int) -> Int? {
        guard !digits.isEmpty else { return nil }
        var value = 0
        for char in digits {
            guard char.isASCII, let digit = char.hexDigitValue, digit < radix else { return nil }
            value = min(value * radix + digit, MindRoomDiagnosticsStore.maximumSafeInteger)
        }
        return value
    }

    private func observe(_ notificationName: Notification.Name, as eventName: MindRoomDiagnosticEventName) {
        observe(notificationName) { [weak self] notification in
            self?.recordNavigation(eventName, notification: notification)
        }
    }

    private func observe(_ name: Notification.Name, using observer: @escaping @Sendable (Notification) -> Void) {
        notificationTokens.append(
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main, using: observer)
        )
    }

    private func recordNavigation(_ name: MindRoomDiagnosticEventName, notification: Notification) {
        onMain { [self] in
            let webView = notification.object as? WKWebView
            var data = webViewState(webView)
            if name == .webViewTerminated {
                (data.preExitResources, data.preExitActivity) = resourceHistory.freeze(for: webView)
            }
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
