import Foundation

enum MindRoomDiagnosticStatus: String, Codable {
    case available
    case unavailable
    case corrupt
}

enum MindRoomDiagnosticEventName: String, Codable {
    case appLaunch = "app.launch"
    case sceneForeground = "scene.foreground"
    case sceneActive = "scene.active"
    case sceneInactive = "scene.inactive"
    case sceneBackground = "scene.background"
    case sceneDisconnected = "scene.disconnected"
    case memoryWarning = "memory.warning"
    case navigationStarted = "navigation.started"
    case navigationFinished = "navigation.finished"
    case navigationFailed = "navigation.failed"
    case navigationProvisionalFailed = "navigation.provisional_failed"
    case webViewTerminated = "webview.terminated"
    case webViewTerminationReason = "webview.termination_reason"
}

enum MindRoomDiagnosticErrorDomain: String, Codable {
    case url
    case webkit
    case cocoa
    case other
}

enum MindRoomDiagnosticOSLogStatus: String, Codable {
    case pending
    case available
    case empty
    case unavailable
}

enum MindRoomWebKitTerminationReason: String, Codable {
    case exceededMemoryLimit = "exceeded_memory_limit"
    case exceededCPULimit = "exceeded_cpu_limit"
    case requestedByClient = "requested_by_client"
    case idleExit = "idle_exit"
    case unresponsive
    case crash
    case exceededProcessCountLimit = "exceeded_process_count_limit"
    case navigationSwap = "navigation_swap"
    case requestedByNetworkProcess = "requested_by_network_process"
    case requestedByGPUProcess = "requested_by_gpu_process"
    case requestedByModelProcess = "requested_by_model_process"
    case invalidMessageToUIProcess = "invalid_message_to_ui_process"
    case gpuProcessCrashedTooManyTimes = "gpu_process_crashed_too_many_times"
    case modelProcessCrashedTooManyTimes = "model_process_crashed_too_many_times"
    case nonMainFrameWebContentProcessCrash = "non_main_frame_web_content_process_crash"
    case other
}

struct MindRoomDiagnosticState: Codable, Equatable {
    var applicationState: Int?
    var sceneState: Int?
    var loading: Bool?
    var progress: Double?
    var attached: Bool?
    var hidden: Bool?
    var opaque: Bool?
    var transparent: Bool?
    var emptyBounds: Bool?
    var errorDomain: MindRoomDiagnosticErrorDomain?
    var errorCode: Int?
    var terminationReason: String?
    var availableMemoryBytes: Int?
    var msSinceMemoryWarning: Int?
    var osLogStatus: MindRoomDiagnosticOSLogStatus?
    var webkitTerminationReason: MindRoomWebKitTerminationReason?
    var gpuProcessExited: Bool?
    var gpuProcessExitReason: MindRoomWebKitTerminationReason?
    var gpuProcessExitDeltaMs: Int?
    var networkProcessExited: Bool?
    var invalidMessage: Bool?
    var rbsInvalidationReason: Int?
    var webContentExitDomain: String?
    var webContentExitCode: Int?
    var webContentFootprintMb: Int?
    var webContentJsHeapMb: Int?
    var webContentFootprintAgeMs: Int?
    var webContentMemory: MindRoomWebKitMemory?
    var preExitResources: MindRoomPreExitResources?
    var preExitActivity: MindRoomPreExitActivity?

    var isEmpty: Bool {
        applicationState == nil && sceneState == nil && loading == nil && progress == nil &&
            attached == nil && hidden == nil && opaque == nil && transparent == nil &&
            emptyBounds == nil && errorDomain == nil && errorCode == nil &&
            terminationReason == nil && availableMemoryBytes == nil && msSinceMemoryWarning == nil &&
            osLogStatus == nil && webkitTerminationReason == nil && gpuProcessExited == nil &&
            gpuProcessExitReason == nil && gpuProcessExitDeltaMs == nil &&
            networkProcessExited == nil && invalidMessage == nil && rbsInvalidationReason == nil &&
            webContentExitDomain == nil && webContentExitCode == nil &&
            webContentFootprintMb == nil && webContentJsHeapMb == nil && webContentFootprintAgeMs == nil &&
            webContentMemory == nil && preExitResources == nil && preExitActivity == nil
    }

    static func isValidTerminationReason(_ value: String) -> Bool {
        switch value {
        case "memory", "cpu", "client", "crash", "shared_process_crash_limit":
            return true
        default:
            return isUnknownNumber(value, allowNegative: true)
        }
    }

    static let webContentExitDomains: Set<String> = [
        "jetsam", "signal", "runningboard", "guard", "codesigning", "dyld", "libxpc",
        "springboard", "watchdog", "none", "other"
    ]

    static func isValidWebContentExitDomain(_ value: String) -> Bool {
        webContentExitDomains.contains(value) || isUnknownNumber(value, allowNegative: false)
    }

    private static func isUnknownNumber(_ value: String, allowNegative: Bool) -> Bool {
        guard value.hasPrefix("unknown("), value.hasSuffix(")") else { return false }
        var digits = value.dropFirst("unknown(".count).dropLast()
        if allowNegative && digits.first == "-" { digits = digits.dropFirst() }
        return (1...19).contains(digits.count) && digits.allSatisfy { $0.isASCII && $0.isNumber }
    }

    var isValid: Bool {
        let limit = MindRoomDiagnosticsStore.maximumSafeInteger
        let safeRange = 0...limit
        return (progress?.isFinite ?? true) &&
            (terminationReason.map(Self.isValidTerminationReason) ?? true) &&
            (availableMemoryBytes.map(safeRange.contains) ?? true) &&
            (msSinceMemoryWarning.map(safeRange.contains) ?? true) &&
            gpuProcessExited != false && networkProcessExited != false && invalidMessage != false &&
            (gpuProcessExitDeltaMs.map { (-limit...limit).contains($0) } ?? true) &&
            (rbsInvalidationReason.map(safeRange.contains) ?? true) &&
            (webContentExitDomain.map(Self.isValidWebContentExitDomain) ?? true) &&
            (webContentExitCode.map(safeRange.contains) ?? true) &&
            (webContentFootprintMb.map(safeRange.contains) ?? true) &&
            (webContentJsHeapMb.map(safeRange.contains) ?? true) &&
            (webContentFootprintAgeMs.map(safeRange.contains) ?? true) &&
            (webContentMemory?.isValid ?? true) && (preExitResources?.isValid ?? true) && (preExitActivity?.isValid ?? true)
    }
}

extension MindRoomDiagnosticState {
    init(error: Error) {
        let nativeError = error as NSError
        switch nativeError.domain {
        case NSURLErrorDomain:
            errorDomain = .url
        case "WKErrorDomain":
            errorDomain = .webkit
        case NSCocoaErrorDomain:
            errorDomain = .cocoa
        default:
            errorDomain = .other
        }
        errorCode = nativeError.code
    }
}

struct MindRoomDiagnosticEvent: Codable, Equatable {
    let at: Double
    let monotonicMs: Double
    let sequence: Int
    let sessionId: UUID
    let name: MindRoomDiagnosticEventName
    let data: MindRoomDiagnosticState?

    func withData(_ data: MindRoomDiagnosticState?) -> Self {
        Self(at: at, monotonicMs: monotonicMs, sequence: sequence, sessionId: sessionId,
             name: name, data: data?.isEmpty == false ? data : nil)
    }

    var isValid: Bool {
        at.isFinite && at >= 0 && monotonicMs.isFinite && monotonicMs >= 0 && sequence >= 0 &&
            sequence <= MindRoomDiagnosticsStore.maximumSafeInteger &&
            (data?.isValid ?? true) &&
            ((data?.preExitResources == nil && data?.preExitActivity == nil) || name == .webViewTerminated) &&
            (data?.webContentMemory == nil || name == .webViewTerminationReason)
    }
}

struct MindRoomDiagnosticsSnapshot: Codable, Equatable {
    let schemaVersion: Int
    let status: MindRoomDiagnosticStatus
    let currentSessionId: UUID
    let droppedEventCount: Int
    let events: [MindRoomDiagnosticEvent]
}

final class MindRoomDiagnosticsStore {
    typealias AtomicWrite = (Data, URL) throws -> Void

    static let maximumEventCount = 128
    static let maximumHistoryBytes = 64 * 1_024
    static let maximumSafeInteger = 9_007_199_254_740_991
    static let defaultAtomicWrite: AtomicWrite = { data, url in
        try data.write(to: url, options: .atomic)
    }

    static let shared = MindRoomDiagnosticsStore(
        directoryURL: FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("MindRoomDiagnostics", isDirectory: true)
    )

    private struct PersistedHistory: Codable {
        let schemaVersion: Int
        var droppedEventCount: Int
        var events: [MindRoomDiagnosticEvent]
    }

    private let queue = DispatchQueue(label: "chat.mindroom.native-diagnostics-store")
    private let directoryURL: URL
    private let historyURL: URL
    private let fileManager: FileManager
    private let currentSessionId: UUID
    private let wallClockMilliseconds: () -> Double
    private let monotonicMilliseconds: () -> Double
    private let monotonicBaselineMilliseconds: Double
    private let atomicWrite: AtomicWrite
    private var status: MindRoomDiagnosticStatus = .available
    private var hasKnownHistory = false
    private var droppedEventCount = 0
    private var events: [MindRoomDiagnosticEvent] = []
    private var nextSequence = 1

    init(
        directoryURL: URL,
        fileManager: FileManager = .default,
        currentSessionId: UUID = UUID(),
        wallClockMilliseconds: @escaping () -> Double = { Date().timeIntervalSince1970 * 1_000 },
        monotonicMilliseconds: @escaping () -> Double = { ProcessInfo.processInfo.systemUptime * 1_000 },
        atomicWrite: @escaping AtomicWrite = MindRoomDiagnosticsStore.defaultAtomicWrite
    ) {
        self.directoryURL = directoryURL
        historyURL = directoryURL.appendingPathComponent("history-v1.json", isDirectory: false)
        self.fileManager = fileManager
        self.currentSessionId = currentSessionId
        self.wallClockMilliseconds = wallClockMilliseconds
        self.monotonicMilliseconds = monotonicMilliseconds
        monotonicBaselineMilliseconds = monotonicMilliseconds()
        self.atomicWrite = atomicWrite

        queue.async { [self] in
            initialize()
        }
    }

    func record(
        name: MindRoomDiagnosticEventName,
        data: MindRoomDiagnosticState? = nil,
        onRecorded: ((Int) -> Void)? = nil
    ) {
        let safeData = data?.isEmpty == false && data?.isValid == true ? data : nil
        let at = wallClockMilliseconds()
        let monotonicMs = max(0, monotonicMilliseconds() - monotonicBaselineMilliseconds)
        queue.async { [self] in
            let event = MindRoomDiagnosticEvent(
                at: at,
                monotonicMs: monotonicMs,
                sequence: nextSequence,
                sessionId: currentSessionId,
                name: name,
                data: safeData
            )
            nextSequence += 1
            events.append(event)
            onRecorded?(event.sequence)
            enforceBounds()
            persist()
        }
    }

    func update(sequence: Int, transform: @escaping (inout MindRoomDiagnosticState) -> Void) {
        queue.async { [self] in
            guard let index = events.lastIndex(where: { $0.sessionId == currentSessionId && $0.sequence == sequence })
            else { return }
            let event = events[index]
            var updated = event.data ?? MindRoomDiagnosticState()
            transform(&updated)
            guard updated.isValid else { return }
            events[index] = event.withData(updated)
            enforceBounds()
            persist()
        }
    }

    func clearArchivedResourceSamples(completion: @escaping (Bool) -> Void) {
        queue.async { [self] in
            // Do not overwrite an unreadable journal from an empty in-memory snapshot.
            guard hasKnownHistory else { completion(false); return }
            let scrubbed = events.map { event in
                guard var data = event.data else { return event }
                if let resources = data.preExitResources, !resources.samples.isEmpty {
                    data.preExitResources = resources.hostPressure.isEmpty ? nil :
                        MindRoomPreExitResources(samples: [], hostPressure: resources.hostPressure)
                }
                data.preExitActivity = nil
                return event.withData(data)
            }
            // Disk can still have samples evicted by in-memory bounds or a failed write.
            completion(persist(replacingEvents: scrubbed))
        }
    }

    func read() -> MindRoomDiagnosticsSnapshot {
        queue.sync { snapshot() }
    }

    func read(completion: @escaping (MindRoomDiagnosticsSnapshot) -> Void) {
        queue.async { [self] in
            completion(snapshot())
        }
    }

    private func initialize() {
        do {
            try prepareDirectory()
            try loadHistory()
            enforceBounds()
            hasKnownHistory = true
        } catch is DecodingError {
            status = .corrupt
            droppedEventCount = 0
            events = []
        } catch let error as HistoryValidationError where error == .invalid {
            status = .corrupt
            droppedEventCount = 0
            events = []
        } catch {
            status = .unavailable
            droppedEventCount = 0
            events = []
        }
    }

    private func snapshot() -> MindRoomDiagnosticsSnapshot {
        MindRoomDiagnosticsSnapshot(
            schemaVersion: 1,
            status: status,
            currentSessionId: currentSessionId,
            droppedEventCount: droppedEventCount,
            events: events
        )
    }

    private enum HistoryValidationError: Error, Equatable {
        case invalid
    }

    private func prepareDirectory() throws {
        try fileManager.createDirectory(
            at: directoryURL,
            withIntermediateDirectories: true,
            attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
        )
        var protectedDirectory = directoryURL
        var resourceValues = URLResourceValues()
        resourceValues.isExcludedFromBackup = true
        try protectedDirectory.setResourceValues(resourceValues)
        try fileManager.setAttributes(
            [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
            ofItemAtPath: directoryURL.path
        )
    }

    private func loadHistory() throws {
        guard fileManager.fileExists(atPath: historyURL.path) else { return }
        let history = try JSONDecoder().decode(PersistedHistory.self, from: Data(contentsOf: historyURL))
        guard history.schemaVersion == 1,
              history.droppedEventCount >= 0,
              history.droppedEventCount <= Self.maximumSafeInteger,
              history.events.allSatisfy(\.isValid) else {
            throw HistoryValidationError.invalid
        }
        droppedEventCount = history.droppedEventCount
        events = history.events.map { event in
            var data = event.data
            if event.sessionId != currentSessionId, data?.osLogStatus == .pending {
                data?.osLogStatus = .unavailable
            }
            return event.withData(data)
        }
        if let latestCurrentSequence = events
            .filter({ $0.sessionId == currentSessionId })
            .map(\.sequence)
            .max() {
            nextSequence = min(latestCurrentSequence + 1, Self.maximumSafeInteger)
        }
    }

    private func enforceBounds() {
        while events.count > Self.maximumEventCount {
            events.removeFirst()
            incrementDroppedEventCount()
        }
        while !events.isEmpty && ((try? encodedHistory(events: events).count) ?? Int.max) > Self.maximumHistoryBytes {
            events.removeFirst()
            incrementDroppedEventCount()
        }
    }

    private func incrementDroppedEventCount() {
        if droppedEventCount < Self.maximumSafeInteger {
            droppedEventCount += 1
        }
    }

    private func encodedHistory(events: [MindRoomDiagnosticEvent]) throws -> Data {
        try JSONEncoder().encode(
            PersistedHistory(schemaVersion: 1, droppedEventCount: droppedEventCount, events: events)
        )
    }

    @discardableResult
    private func persist(replacingEvents: [MindRoomDiagnosticEvent]? = nil) -> Bool {
        do {
            try atomicWrite(encodedHistory(events: replacingEvents ?? events), historyURL)
            if let replacingEvents { events = replacingEvents }
            hasKnownHistory = true
            try fileManager.setAttributes(
                [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                ofItemAtPath: historyURL.path
            )
            if replacingEvents != nil { status = .available }
            return true
        } catch {
            status = .unavailable
            return false
        }
    }
}
