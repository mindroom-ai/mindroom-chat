import Foundation
import WebKit
import XCTest
@testable import RoutingHost

final class WebKitTerminationDetailsTests: XCTestCase {
    private var directories: [URL] = []

    override func tearDown() {
        for directory in directories { try? FileManager.default.removeItem(at: directory) }
        directories.removeAll()
        super.tearDown()
    }

    private func temporaryDirectory() -> URL {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("mindroom-webkit-details-tests-\(UUID().uuidString)", isDirectory: true)
        directories.append(directory)
        return directory
    }

    private let terminatedAt = Date(timeIntervalSince1970: 1_750_000_000)

    private func log(
        _ message: String, at offset: TimeInterval = 0, category: String = "Process", subsystem: String = "com.apple.WebKit"
    ) -> MindRoomDiagnosticsRecorder.WebKitLogEntry {
        (terminatedAt.addingTimeInterval(offset), subsystem, category, message)
    }

    private func runningboardExit(_ pid: Int, _ status: String, at offset: TimeInterval = 0)
        -> MindRoomDiagnosticsRecorder.WebKitLogEntry {
        log("Firing exit handlers for \(pid) with context <RBSProcessExitContext| status:<RBSProcessExitStatus| \(status)>>",
            at: offset, category: "process", subsystem: "com.apple.runningboard")
    }

    private func extensionExit(_ pid: Int, _ status: String, at offset: TimeInterval = 0, process: String = "WebContent")
        -> MindRoomDiagnosticsRecorder.WebKitLogEntry {
        log("[extension<com.apple.WebKit.\(process)([app<chat.mindroom>:9])>{vt hash}:\(pid)] terminated with <RBSProcessExitStatus| \(status)>",
            at: offset, category: "launch", subsystem: "com.apple.extensionkit")
    }

    private func details(_ entries: [MindRoomDiagnosticsRecorder.WebKitLogEntry]) -> MindRoomDiagnosticState {
        MindRoomDiagnosticsRecorder.parseTerminationDetails(entries, terminatedAt: terminatedAt).details
    }

    func testMapsAllWebKitTerminationReasonsWithoutLeakingLogText() throws {
        let mappings = [
            ("ExceededMemoryLimit", "exceeded_memory_limit"),
            ("ExceededCPULimit", "exceeded_cpu_limit"),
            ("RequestedByClient", "requested_by_client"),
            ("IdleExit", "idle_exit"),
            ("Unresponsive", "unresponsive"),
            ("Crash", "crash"),
            ("ExceededProcessCountLimit", "exceeded_process_count_limit"),
            ("NavigationSwap", "navigation_swap"),
            ("RequestedByNetworkProcess", "requested_by_network_process"),
            ("RequestedByGPUProcess", "requested_by_gpu_process"),
            ("RequestedByModelProcess", "requested_by_model_process"),
            ("InvalidMessageToUIProcess", "invalid_message_to_ui_process"),
            ("GPUProcessCrashedTooManyTimes", "gpu_process_crashed_too_many_times"),
            ("ModelProcessCrashedTooManyTimes", "model_process_crashed_too_many_times"),
            ("NonMainFrameWebContentProcessCrash", "non_main_frame_web_content_process_crash"),
            ("SYNTHETIC_TOKEN_12", "other")
        ]
        for (token, expected) in mappings {
            let state = details([log("WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=\(token), https://example.invalid/?room=SYNTHETIC_ROOM")])
            XCTAssertEqual(state.webkitTerminationReason?.rawValue, expected, token)
            let json = String(decoding: try JSONEncoder().encode(state), as: UTF8.self)
            XCTAssertFalse(json.contains("SYNTHETIC"))
            XCTAssertFalse(json.contains("https://"))
        }
        XCTAssertNil(details([log("WebPageProxy::processDidTerminate: reason=é")]).webkitTerminationReason)
    }

    func testTerminationSignalsUseTheLatestMatchingLogsWithinTheWindow() {
        let outside = [
            log("WebPageProxy::dispatchProcessDidTerminate: reason=ExceededCPULimit", at: 2.01),
            log("GPUProcessProxy::didClose didReceiveInvalidMessage", at: -15.01),
            log("NetworkProcessProxy::didClose", at: 2.01),
            log("invalidation reason: 42", at: 2.01, category: "ProcessSuspension"),
            log("invalidation reason: 43", at: 2)
        ]
        XCTAssertEqual(details(outside), MindRoomDiagnosticState(osLogStatus: .available))
        let state = details(outside + [
            log("WebPageProxy::dispatchProcessDidTerminate: reason=RequestedByNetworkProcess", at: 1),
            log("GPUProcessProxy::gpuProcessExited: reason=Crash", at: 2),
            log("WebPageProxy::processDidTerminate: (pid 456), reason=Crash", at: 1.5),
            log("NetworkProcessProxy::networkProcessDidClose", at: 2),
            log("WebProcessProxy::didReceiveInvalidMessage: SYNTHETIC_IPC_MESSAGE", category: "IPC"),
            log("invalidation reason: 0", at: -15, category: "ProcessSuspension"),
            log("invalidation reason: 99999999999999999999999999", category: "ProcessSuspension"),
            log("invalidation reason: -2", at: 1, category: "ProcessSuspension")
        ])
        XCTAssertEqual(state, MindRoomDiagnosticState(
            osLogStatus: .available, webkitTerminationReason: .requestedByNetworkProcess,
            gpuProcessExited: true, gpuProcessExitReason: .crash, gpuProcessExitDeltaMs: 2_000,
            networkProcessExited: true, invalidMessage: true, rbsInvalidationReason: MindRoomDiagnosticsStore.maximumSafeInteger
        ))
    }

    func testKernelExitStatusRequiresTheTerminatedPIDRegardlessOfLogOrder() {
        for offset in [-1.0, 1.0] {
            let exit = runningboardExit(123, "domain:signal(2) code:SIGSEGV(11)", at: offset)
            let state = details([
                runningboardExit(123, "domain:jetsam(1) code:per-process-limit(7)", at: -15),
                log("WebPageProxy::processDidTerminate: (pid 123), reason=Crash"),
                runningboardExit(1234, "domain:runningboard(15) code:0", at: 2),
                extensionExit(456, "domain:signal(2) code:SIGKILL(9)", at: 2),
                runningboardExit(123, "domain:signal(2) code:SIGABRT(6)", at: 2.01),
                exit
            ])
            XCTAssertEqual(state.webContentExitDomain, "signal")
            XCTAssertEqual(state.webContentExitCode, 11)
            XCTAssertNil(details([exit]).webContentExitDomain, "RunningBoard alone does not identify WebContent")
        }
        let noReason = details([log("WebPageProxy::processDidTerminate: (pid 123)"),
                                runningboardExit(123, "domain:signal(2) code:SIGKILL(9)")])
        XCTAssertEqual(noReason.webContentExitCode, 9)
        XCTAssertNil(noReason.webkitTerminationReason)
        let latest = details([
            runningboardExit(123, "domain:signal(2) code:SIGKILL(9)", at: -1),
            extensionExit(123, "domain:runningboard(15) code:unknown", at: 1)
        ])
        XCTAssertEqual(latest.webContentExitDomain, "runningboard")
        XCTAssertNil(latest.webContentExitCode, "Do not mix fields from different exit statuses")
    }

    func testPostCallbackWebKitMarkerCorrelatesAnEarlierRunningBoardExit() {
        let state = details([
            runningboardExit(123, "domain:signal(2) code:SIGSEGV(11)", at: -0.1),
            log("WebPageProxy::processDidTerminate: (pid 123), reason=Crash", at: 0.1),
            log("WebPageProxy::processDidTerminate: (pid 456), reason=ExceededMemoryLimit", at: 1.2),
            runningboardExit(456, "domain:jetsam(1) code:per-process-limit(7)", at: 1.5)
        ])
        XCTAssertEqual(state, MindRoomDiagnosticState(
            osLogStatus: .available, webkitTerminationReason: .crash,
            webContentExitDomain: "signal", webContentExitCode: 11,
            webContentMemory: .init(readings: [], omittedCount: 0)
        ))
    }

    func testPageTerminationAndDispatchKeepComplementaryEvidence() {
        let reset = "[pageProxyID=1, webPageID=2, PID=123] WebPageProxy::processDidTerminate: (pid 123), reason=Crash"
        let dispatches: [(message: String, resetOffset: TimeInterval)] = [
            ("[pageProxyID=1, webPageID=2, PID=123] WebPageProxy::dispatchProcessDidTerminate: reason=Crash", -0.005),
            ("[pageProxyID=1, webPageID=2, PID=0] WebPageProxy::dispatchProcessDidTerminate: reason=Crash", -0.051),
            ("WebPageProxy::dispatchProcessDidTerminate: reason=Crash", -0.005),
            ("WebPageProxy::dispatchProcessDidTerminate: terminatedPID=123", -0.005)
        ]
        let evidence = [
            log("WebContent[123] Memory usage info dump\nphys_footprint_mb: 42\njavascript_gc_heap_capacity_mb: 12",
                at: -3, category: "PerformanceLogging"),
            log("WebContent[456] phys_footprint_mb: 64", at: -1, category: "PerformanceLogging"),
            runningboardExit(123, "domain:signal(2) code:SIGSEGV(11)", at: -0.1),
            extensionExit(123, "domain:signal(2) code:SIGABRT(6)", at: 0.1)
        ]
        for (dispatch, resetOffset) in dispatches {
            let state = details(evidence + [log(reset, at: resetOffset), log(dispatch, at: -0.001, category: "Loading")])
            XCTAssertEqual(state, MindRoomDiagnosticState(
                osLogStatus: .available, webkitTerminationReason: .crash,
                webContentExitDomain: "signal", webContentExitCode: 6,
                webContentFootprintMb: 42, webContentJsHeapMb: 12, webContentFootprintAgeMs: 3_000,
                webContentMemory: .init(readings: [.init(ageMs: 3_000, source: .performance,
                    metrics: ["phys_footprint_mb": 42, "javascript_gc_heap_capacity_mb": 12])], omittedCount: 0)
            ), dispatch)
        }
        let legacyDispatch = details(evidence.dropLast() + [log(dispatches[0].message, category: "Loading")])
        XCTAssertEqual(legacyDispatch.webContentFootprintMb, 42)
        XCTAssertEqual(legacyDispatch.webContentExitCode, 11)

        let otherPage = "[pageProxyID=3, webPageID=4, PID=0] WebPageProxy::dispatchProcessDidTerminate: reason=Crash"
        let unrelated = details(evidence + [log(reset, at: -0.005), log(otherPage, category: "Loading")])
        XCTAssertEqual(unrelated, MindRoomDiagnosticState(
            osLogStatus: .available, webkitTerminationReason: .crash,
            webContentFootprintMb: 64, webContentFootprintAgeMs: 1_000
        ))
    }

    func testProcessMarkerCutsOffMemoryBeforeLaterDispatchForTheSamePID() {
        let state = details([
            log("[PID=456] WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=Crash", at: -5),
            log("WebContent[123] phys_footprint_mb: 32", at: -3, category: "PerformanceLogging"),
            log("[PID=123] WebProcessProxy::processDidTerminateOrFailedToLaunch:", at: -2),
            log("WebContent[123] phys_footprint_mb: 64", at: -1, category: "PerformanceLogging"),
            log("[pageProxyID=1, webPageID=2, PID=123] WebPageProxy::dispatchProcessDidTerminate: reason=Crash",
                at: -0.1, category: "Loading")
        ])
        XCTAssertEqual(state.webkitTerminationReason, .crash, "Keep the reason from the dispatch")
        XCTAssertEqual(state.webContentFootprintMb, 32)
        XCTAssertEqual(state.webContentFootprintAgeMs, 3_000)
        XCTAssertEqual(state.webContentMemory?.readings.map(\.metrics), [["phys_footprint_mb": 32]])
    }

    func testSamePageDispatchDoesNotMergeAcrossTheCallbackOutsideTheTolerance() {
        let state = details([
            log("[pageProxyID=1] WebPageProxy::processDidTerminate: (pid 123)", at: -0.05),
            log("[pageProxyID=1] WebPageProxy::dispatchProcessDidTerminate: reason=Crash", at: 0.05, category: "Loading")
        ])
        XCTAssertNil(state.webkitTerminationReason, "The later dispatch must not add a reason to the pre-callback marker")
    }

    func testEachCallbackUsesItsOwnWebContentPIDAcrossARecoveryReload() {
        let beforeSecondTermination = [
            log("WebContent[123] phys_footprint_mb: 42", at: -3, category: "PerformanceLogging"),
            log("WebPageProxy::processDidTerminate: (pid 123), reason=Crash", at: -0.01),
            runningboardExit(123, "domain:signal(2) code:SIGSEGV(11)", at: 0.8),
            log("WebContent[456] phys_footprint_mb: 64", at: 1, category: "PerformanceLogging")
        ]
        let entries = beforeSecondTermination + [
            log("WebPageProxy::processDidTerminate: (pid 456), reason=ExceededMemoryLimit", at: 1.2),
            runningboardExit(456, "domain:jetsam(1) code:per-process-limit(7)", at: 1.5)
        ]
        let first = details(entries)
        XCTAssertEqual(first.webkitTerminationReason, .crash)
        XCTAssertEqual(first.webContentExitDomain, "signal")
        XCTAssertEqual(first.webContentExitCode, 11)
        XCTAssertEqual(first.webContentFootprintMb, 42)

        let secondCallback = terminatedAt.addingTimeInterval(1.25)
        let expected = MindRoomDiagnosticState(
            osLogStatus: .available, webkitTerminationReason: .exceededMemoryLimit,
            webContentExitDomain: "jetsam", webContentExitCode: 7,
            webContentFootprintMb: 64, webContentFootprintAgeMs: 250,
            webContentMemory: .init(readings: [.init(ageMs: 250, source: .performance,
                metrics: ["phys_footprint_mb": 64])], omittedCount: 0)
        )
        XCTAssertEqual(
            MindRoomDiagnosticsRecorder.parseTerminationDetails(entries, terminatedAt: secondCallback).details, expected
        )

        let withoutSecondPID = beforeSecondTermination + [
            log("WebPageProxy::processDidTerminate: reason=ExceededMemoryLimit", at: 1.2),
            extensionExit(123, "domain:signal(2) code:SIGSEGV(11)", at: 1.26)
        ]
        let withExtensionPID = withoutSecondPID + [extensionExit(456, "domain:jetsam(1) code:per-process-limit(7)", at: 1.5)]
        XCTAssertEqual(details(withExtensionPID), first)
        XCTAssertEqual(
            MindRoomDiagnosticsRecorder.parseTerminationDetails(withExtensionPID, terminatedAt: secondCallback).details, expected
        )
        XCTAssertEqual(
            MindRoomDiagnosticsRecorder.parseTerminationDetails(withoutSecondPID, terminatedAt: secondCallback).details,
            MindRoomDiagnosticState(osLogStatus: .available, webkitTerminationReason: .exceededMemoryLimit,
                                    webContentFootprintMb: 64, webContentFootprintAgeMs: 250)
        )
    }

    func testUncorrelatedMemoryUsesOnlyFreshNonVetoedReadings() {
        let prior = MindRoomDiagnosticsRecorder.WebContentExit(date: terminatedAt.addingTimeInterval(-4), pid: 123)
        let logs = [
            log("WebContent[789] phys_footprint_mb: 16", at: -4, category: "PerformanceLogging"),
            log("[PID=456] WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=Crash", at: -2),
            log("WebContent[456] phys_footprint_mb: 32", at: -1.5, category: "PerformanceLogging"),
            log("WebContent[123] phys_footprint_mb: 48", at: -1, category: "PerformanceLogging"),
            log("WebPageProxy::processDidTerminate: reason=ExceededMemoryLimit"),
            runningboardExit(789, "domain:jetsam(1) code:per-process-limit(7)", at: 0.5)
        ]
        let fresh = log("WebContent[789] phys_footprint_mb: 64", at: -3, category: "PerformanceLogging")
        let expected = MindRoomDiagnosticState(osLogStatus: .available, webkitTerminationReason: .exceededMemoryLimit)
        let staleOnly = MindRoomDiagnosticsRecorder.parseTerminationDetails(logs, terminatedAt: terminatedAt, after: prior)
        XCTAssertNil(staleOnly.pid)
        XCTAssertEqual(staleOnly.details, expected)
        let withFresh = MindRoomDiagnosticsRecorder.parseTerminationDetails(logs + [fresh], terminatedAt: terminatedAt, after: prior)
        XCTAssertNil(withFresh.pid)
        XCTAssertEqual(withFresh.details, MindRoomDiagnosticState(
            osLogStatus: .available, webkitTerminationReason: .exceededMemoryLimit,
            webContentFootprintMb: 64, webContentFootprintAgeMs: 3_000
        ))
    }

    func testPIDLessCallbackDoesNotBorrowTheNextWebContentExit() {
        let entries = [
            log("WebContent[123] phys_footprint_mb: 42", at: -1, category: "PerformanceLogging"),
            log("WebContent[456] phys_footprint_mb: 48", at: -0.25, category: "PerformanceLogging"),
            log("WebPageProxy::processDidTerminate: reason=Crash"),
            log("WebContent[456] phys_footprint_mb: 64", at: 1, category: "PerformanceLogging"),
            log("WebPageProxy::processDidTerminate: (pid 456), reason=ExceededMemoryLimit", at: 1.2),
            extensionExit(456, "domain:jetsam(1) code:per-process-limit(7)", at: 1.5)
        ]
        let first = MindRoomDiagnosticsRecorder.parseTerminationDetails(entries, terminatedAt: terminatedAt)
        XCTAssertNil(first.pid)
        XCTAssertEqual(first.details, MindRoomDiagnosticState(
            osLogStatus: .available, webkitTerminationReason: .crash,
            webContentFootprintMb: 42, webContentFootprintAgeMs: 1_000
        ))

        let second = MindRoomDiagnosticsRecorder.parseTerminationDetails(
            entries, terminatedAt: terminatedAt.addingTimeInterval(1.25), after: .init(date: terminatedAt, pid: first.pid)
        )
        XCTAssertEqual(second.pid, 456)
        XCTAssertEqual(second.details, MindRoomDiagnosticState(
            osLogStatus: .available, webkitTerminationReason: .exceededMemoryLimit,
            webContentExitDomain: "jetsam", webContentExitCode: 7,
            webContentFootprintMb: 64, webContentFootprintAgeMs: 250,
            webContentMemory: .init(readings: [
                .init(ageMs: 1_500, source: .performance, metrics: ["phys_footprint_mb": 48]),
                .init(ageMs: 250, source: .performance, metrics: ["phys_footprint_mb": 64])
            ], omittedCount: 0)
        ))
    }

    @MainActor
    func testOverlappingCallbacksDoNotClaimLaterOnlyWebContentExits() async {
        let secondMarker = log("WebPageProxy::processDidTerminate: (pid 456), reason=ExceededMemoryLimit", at: 1.2)
        let competingMarker = log("WebPageProxy::processDidTerminate: (pid 789), reason=Crash", at: 1.1)
        let replacementExit = extensionExit(456, "domain:jetsam(1) code:per-process-limit(7)", at: 1.5)
        let repeatedReplacementExit = extensionExit(456, "domain:runningboard(15) code:0", at: 1.3)
        let firstExtensionExit = extensionExit(123, "domain:signal(2) code:SIGSEGV(11)", at: 0.9)
        let firstAnchor = runningboardExit(123, "domain:signal(2) code:SIGSEGV(11)", at: -0.1)
        let earlyExtensionExit = extensionExit(123, "domain:signal(2) code:SIGABRT(6)", at: -0.1)
        let secondAnchor = runningboardExit(456, "domain:jetsam(1) code:per-process-limit(7)", at: 1.1)
        let firstMarker = log("WebPageProxy::processDidTerminate: (pid 123), reason=Crash", at: -0.01)
        let lateFirstMarker = log("WebPageProxy::processDidTerminate: (pid 123)", at: 0.1)
        let firstExit = runningboardExit(123, "domain:signal(2) code:SIGSEGV(11)", at: 0.8)
        let freshExit = extensionExit(789, "domain:signal(2) code:SIGKILL(9)", at: 4.1)
        let freshMemory = log("WebContent[789] phys_footprint_mb: 54", at: 2, category: "PerformanceLogging")
        let cutoffMarker = log("WebPageProxy::processDidTerminate: reason=Unresponsive", at: 3.25)
        let cutoffMemory = log("WebContent[789] phys_footprint_mb: 74", at: 3.25, category: "PerformanceLogging")
        let samples = [
            log("WebContent[123] phys_footprint_mb: 42", at: -1, category: "PerformanceLogging"),
            log("WebContent[456] phys_footprint_mb: 48", at: -0.25, category: "PerformanceLogging"),
            log("WebContent[123] phys_footprint_mb: 99", at: 0.5, category: "PerformanceLogging"),
            log("WebContent[456] phys_footprint_mb: 64", at: 1, category: "PerformanceLogging")
        ]
        enum FollowUp { case stale, fresh, preserveCutoff }
        struct Scenario {
            var firstReason: MindRoomWebKitTerminationReason? = nil
            var secondReason: MindRoomWebKitTerminationReason? = nil
            var firstOwned = false
            var secondOwned = false
            var firstScanFails = false
            var secondScanFails = false
            var followUp: FollowUp? = nil
        }
        let ambiguous: [(String, [MindRoomDiagnosticsRecorder.WebKitLogEntry])] = [
            ("unowned WebKit marker", [secondMarker, replacementExit]),
            ("unowned RunningBoard and ExtensionKit reports", [firstExit, firstExtensionExit])
        ]
        typealias ScenarioCase = (String, [MindRoomDiagnosticsRecorder.WebKitLogEntry], Scenario)
        let ambiguousCases: [ScenarioCase] = ambiguous.flatMap { label, entries in
            [(label, entries, .init()), ("\(label) after scan failure", entries, .init(firstScanFails: true))]
        }
        let cases: [ScenarioCase] = [
            ("later ExtensionKit only", [replacementExit], .init()),
            ("repeated ExtensionKit PID", [repeatedReplacementExit, replacementExit], .init()),
            ("two later ExtensionKit PIDs", [firstExtensionExit, replacementExit], .init()),
            ("prior RunningBoard exit with late ExtensionKit corroboration", [firstAnchor, firstExtensionExit],
             .init(firstOwned: true)),
            ("prior RunningBoard exit when first scan fails", [firstAnchor, firstExtensionExit], .init(firstScanFails: true)),
            ("prior RunningBoard exit with late WebKit corroboration", [firstAnchor, lateFirstMarker], .init(firstOwned: true)),
            ("same-page PID-less reason cannot label overlapping exits", [
                firstAnchor, replacementExit,
                log("[pageProxyID=1] WebPageProxy::processDidTerminate: (pid 123)", at: 0.1),
                log("[pageProxyID=1] WebPageProxy::processDidTerminate: (pid 456)", at: 1.2),
                log("[pageProxyID=1] WebPageProxy::dispatchProcessDidTerminate: reason=ExceededMemoryLimit", at: 1.21)
            ], .init(firstOwned: true, secondOwned: true)),
            ("earliest report can be ExtensionKit", [earlyExtensionExit, firstExit, secondAnchor, replacementExit],
             .init(firstOwned: true, secondOwned: true)),
            ("unanchored replacement after an identified exit", [firstMarker, firstExit, replacementExit],
             .init(firstReason: .crash, firstOwned: true)),
            ("RunningBoard alone does not identify WebContent", [firstAnchor, secondAnchor], .init()),
            ("competing fresh anchors", [firstMarker, firstExit, secondMarker, competingMarker, replacementExit],
             .init(firstReason: .crash, firstOwned: true)),
            ("stale and fresh markers after first scan failure", [firstMarker, firstExit, secondMarker, replacementExit],
             .init(firstScanFails: true)),
            ("isolated callback cannot borrow overlap's late exit", [replacementExit],
             .init(firstScanFails: true, followUp: .stale)),
            ("isolated callback can use its own late exit", [replacementExit, freshExit, freshMemory],
             .init(firstScanFails: true, followUp: .fresh)),
            ("failed final capture still excludes the inclusive overlap window", [cutoffMarker, cutoffMemory],
             .init(firstScanFails: true, secondScanFails: true, followUp: .preserveCutoff)),
            ("earlier WebKit marker", [firstMarker, firstExit, secondMarker, replacementExit],
             .init(firstReason: .crash, secondReason: .exceededMemoryLimit, firstOwned: true, secondOwned: true))
        ]
        let webView = WKWebView(frame: .zero)
        for (label, exits, scenario) in ambiguousCases + cases {
            let store = MindRoomDiagnosticsStore(directoryURL: temporaryDirectory())
            let entries = samples + exits
            let readerEntered = DispatchSemaphore(value: 0)
            let releaseReader = DispatchSemaphore(value: 0)
            var scans = 0 // Only accessed on the serial OSLog queue.
            var clock = terminatedAt
            let recorder = MindRoomDiagnosticsRecorder(store: store, webKitLogReader: { _ in
                scans += 1
                if scans == 1 {
                    readerEntered.signal()
                    guard releaseReader.wait(timeout: .now() + 6) == .success, !scenario.firstScanFails else {
                        throw CocoaError(.fileReadUnknown)
                    }
                }
                if scans == 2 && scenario.secondScanFails { throw CocoaError(.fileReadUnknown) }
                return entries
            }, now: { clock }, enrichmentDelay: 0)
            defer { withExtendedLifetime(recorder) {} }
            recorder.recordTerminationReason(3, webView: webView)
            let firstRead = readerEntered.wait(timeout: .now() + 2)
            clock = terminatedAt.addingTimeInterval(1.25)
            recorder.recordTerminationReason(0, webView: webView)
            XCTAssertEqual(store.read().events.map { $0.data?.osLogStatus }, [.pending, .pending], label)
            releaseReader.signal()
            XCTAssertEqual(firstRead, .success, label)

            let snapshot = await readAfterEnrichment(recorder)
            XCTAssertEqual(snapshot.events.map { $0.data?.terminationReason }, ["crash", "memory"], label)
            XCTAssertEqual(snapshot.events.map { $0.data?.osLogStatus }, [scenario.firstScanFails ? .unavailable : .available,
                                                                        scenario.secondScanFails ? .unavailable : .available], label)
            let first = snapshot.events.first?.data
            XCTAssertEqual(first?.webkitTerminationReason, scenario.firstReason, label)
            XCTAssertEqual(first?.webContentExitDomain, scenario.firstOwned ? "signal" : nil, label)
            XCTAssertEqual(first?.webContentExitCode, scenario.firstOwned ? 11 : nil, label)
            XCTAssertEqual(first?.webContentFootprintMb, scenario.firstOwned ? 42 : nil, label)
            XCTAssertEqual(first?.webContentMemory?.readings.map(\.footprint), scenario.firstOwned ? [42] : nil, label)
            let second = snapshot.events.last?.data
            XCTAssertEqual(second?.webkitTerminationReason, scenario.secondReason, label)
            XCTAssertEqual(second?.webContentExitDomain, scenario.secondOwned ? "jetsam" : nil, label)
            XCTAssertEqual(second?.webContentExitCode, scenario.secondOwned ? 7 : nil, label)
            XCTAssertEqual(second?.webContentFootprintMb, scenario.secondOwned ? 64 : nil, label)
            XCTAssertEqual(second?.webContentMemory, scenario.secondOwned ? .init(readings: [
                .init(ageMs: 1_500, source: .performance, metrics: ["phys_footprint_mb": 48]),
                .init(ageMs: 250, source: .performance, metrics: ["phys_footprint_mb": 64])
            ], omittedCount: 0) : nil, label)

            if let followUp = scenario.followUp {
                // The extra callback at +3 does not move the +3.25 cutoff backward.
                for offset in followUp == .preserveCutoff ? [3.0, 4.0] : [4.0] {
                    clock = terminatedAt.addingTimeInterval(offset)
                    recorder.recordTerminationReason(3, webView: webView)
                    let isolated = await readAfterEnrichment(recorder).events.last?.data
                    XCTAssertEqual(isolated?.terminationReason, "crash", label)
                    XCTAssertEqual(isolated?.osLogStatus, .available, label)
                    XCTAssertNil(isolated?.webkitTerminationReason, label)
                    XCTAssertEqual(isolated?.webContentExitDomain, followUp == .fresh ? "signal" : nil, label)
                    XCTAssertEqual(isolated?.webContentExitCode, followUp == .fresh ? 9 : nil, label)
                    XCTAssertEqual(isolated?.webContentFootprintMb, followUp == .fresh ? 54 : nil, label)
                    XCTAssertEqual(isolated?.webContentMemory?.readings.map(\.footprint), followUp == .fresh ? [54] : nil, label)
                }
            }
        }
    }

    func testExtensionKitFallbackSelectsOnlyWebContentAndCorrelatesEarlierRunningBoardExit() {
        let status = "domain:jetsam(1) code:per-process-limit(7)"
        let exits = [extensionExit(123, status, at: 1.5),
                     extensionExit(456, status, at: 2, process: "GPU"),
                     extensionExit(789, status, at: 2, process: "Networking")]
        let viaExtension = details(exits + [log("WebPageProxy::processDidTerminate: reason=Crash")])
        XCTAssertEqual(viaExtension.webContentExitDomain, "jetsam")
        XCTAssertEqual(viaExtension.webContentExitCode, 7)
        XCTAssertNil(details(Array(exits.dropFirst())).webContentExitDomain)
        XCTAssertEqual(details([extensionExit(123, status, process: "WebContent.CaptivePortal")]).webContentExitCode, 7)
        XCTAssertNil(details([extensionExit(123, status, process: "WebContentHelper")]).webContentExitCode)
        let replacementExit = extensionExit(456, "domain:signal(2) code:SIGKILL(9)", at: 2)
        XCTAssertEqual(details(exits + [replacementExit]).webContentExitCode, 7)

        let state = details([
            runningboardExit(123, "domain:runningboard(15) code:0", at: -1),
            log("[extension<com.apple.WebKit.WebContent>:123] terminated with no status", at: 1,
                category: "launch", subsystem: "com.apple.extensionkit"),
            log("WebContent[123] phys_footprint_mb: 32", at: -3, category: "PerformanceLogging"),
            log("WebContent[456] phys_footprint_mb: 64", at: -2, category: "PerformanceLogging")
        ])
        XCTAssertEqual(state.webContentExitDomain, "runningboard")
        XCTAssertEqual(state.webContentExitCode, 0)
        XCTAssertEqual(state.webContentFootprintMb, 32)
    }

    func testStatuslessExtensionExitCutsOffMemoryBeforeTheCallback() {
        let exit = "[extension<com.apple.WebKit.WebContent>:123] terminated with no status"
        let state = details([
            log("WebContent[123] phys_footprint_mb: 32", at: -3, category: "PerformanceLogging"),
            log(exit, at: -2, category: "launch", subsystem: "com.apple.extensionkit"),
            log("WebContent[123] phys_footprint_mb: 64", at: -1, category: "PerformanceLogging"),
            log(exit, at: 0.5, category: "launch", subsystem: "com.apple.extensionkit")
        ])
        XCTAssertNil(state.webContentExitDomain)
        XCTAssertNil(state.webContentExitCode)
        XCTAssertEqual(state.webContentFootprintMb, 32)
        XCTAssertEqual(state.webContentMemory?.readings.map(\.metrics), [["phys_footprint_mb": 32]])
    }

    func testExitStatusAllowlistsDomainAndClampsNumericCodeWithoutLeakingTextOrPID() throws {
        let limit = MindRoomDiagnosticsStore.maximumSafeInteger
        let cases: [(String, String, String, Int?)] = [
            ("signal(2)", "SIGKILL(9)", "signal", 9),
            ("SYNTHETIC_DOMAIN(42)", "0xdead10cc", "unknown(42)", 3_735_883_980),
            ("42", "0xdead10cc(3735883980)", "unknown(42)", 3_735_883_980),
            ("1234567890123456789", "0XFF", "unknown(1234567890123456789)", 255),
            ("12345678901234567890", "0", "other", 0),
            ("SYNTHETIC_DOMAIN", "SYNTHETIC_CODE", "other", nil),
            ("none", "-1", "none", nil),
            ("guard", "900719925474099199999999", "guard", limit),
            ("watchdog", "0XFFFFFFFFFFFFFFFFFFFF", "watchdog", limit)
        ]
        for (domain, code, safeDomain, safeCode) in cases {
            let state = details([extensionExit(654321, "domain:\(domain) code:\(code)")])
            XCTAssertEqual(state, MindRoomDiagnosticState(
                osLogStatus: .available, webContentExitDomain: safeDomain, webContentExitCode: safeCode,
                webContentMemory: .init(readings: [], omittedCount: 0)
            ))
            XCTAssertTrue(state.isValid)
            let json = String(decoding: try JSONEncoder().encode(state), as: UTF8.self)
            XCTAssertFalse(json.contains("SYNTHETIC"))
            XCTAssertFalse(json.contains("654321"))
        }
    }

    func testOnlyWebKitSubsystemCanSetWebKitSignals() {
        let state = details([
            log("WebPageProxy::processDidTerminate: (pid 123), reason=Crash GPUProcessProxy::didClose NetworkProcessProxy::didClose didReceiveInvalidMessage",
                category: "process", subsystem: "com.apple.runningboard"),
            runningboardExit(123, "domain:signal(2) code:SIGSEGV(11)"),
            log("invalidation reason: 7", category: "ProcessSuspension", subsystem: "com.apple.extensionkit"),
            log("WebContent[123] Current memory footprint: 128 MB", category: "MemoryPressure", subsystem: "com.apple.extensionkit"),
            log("Firing exit handlers for 123 <RBSProcessExitStatus| domain:jetsam(1) code:7>",
                category: "process", subsystem: "com.apple.WebKit")
        ])
        XCTAssertEqual(state, MindRoomDiagnosticState(osLogStatus: .available))
    }

    func testBenignGPUExitRecordsReasonAndRoundedTimingWithoutAnAbnormalFlag() {
        let idle = log("GPUProcessProxy::gpuProcessExited: reason=IdleExit", at: 1.2006)
        XCTAssertEqual(details([idle]), MindRoomDiagnosticState(
            osLogStatus: .available, gpuProcessExitReason: .idleExit, gpuProcessExitDeltaMs: 1_201
        ))
        let requested = log("WebProcessPool::gpuProcessDidExit: reason=RequestedByClient", at: 1.4)
        XCTAssertEqual(details([requested, idle]), MindRoomDiagnosticState(
            osLogStatus: .available, gpuProcessExitReason: .requestedByClient, gpuProcessExitDeltaMs: 1_400
        ))
    }

    func testLatestAbnormalGPUExitWinsOverLaterIdleExit() {
        let idle = log("GPUProcessProxy::gpuProcessExited: reason=IdleExit", at: 1.2)
        let didClose = log("GPUProcessProxy::didClose", at: -1)
        let missing = log("WebProcessProxy::gpuProcessExited: reason=é", at: -0.1)
        XCTAssertEqual(details([idle, didClose, missing]), MindRoomDiagnosticState(
            osLogStatus: .available, gpuProcessExited: true, gpuProcessExitDeltaMs: -100
        ))
        for crash in ["GPUProcessProxy::gpuProcessExited: reason=Crash GPUProcessProxy::didClose",
                      "GPUProcessProxy::didClose\nWebProcessProxy::gpuProcessExited: reason=Crash",
                      "WebProcessPool::gpuProcessDidExit: reason=Crash\nGPUProcessProxy::didClose"] {
            XCTAssertEqual(details([idle, didClose, log(crash, at: -0.2006)]), MindRoomDiagnosticState(
                osLogStatus: .available, gpuProcessExited: true, gpuProcessExitReason: .crash, gpuProcessExitDeltaMs: -201
            ))
        }
    }

    func testGPUCrashCountSummaryDoesNotReplaceTheActualExit() {
        let crash = log("WebProcessPool::gpuProcessDidExit: PID=456, reason=Crash", at: -0.2)
        let summary = log(
            "WebProcessPool::gpuProcessDidExit: GPU Process has crashed more than 2 times in the last 30 seconds, terminating all WebProcesses",
            at: -0.1
        )
        XCTAssertEqual(details([crash, summary]), MindRoomDiagnosticState(
            osLogStatus: .available, gpuProcessExited: true, gpuProcessExitReason: .crash, gpuProcessExitDeltaMs: -200
        ))
        XCTAssertEqual(details([summary]), MindRoomDiagnosticState(osLogStatus: .available))
        let reasonless = log("WebProcessPool::gpuProcessDidExit: PID=456", at: -0.2)
        XCTAssertEqual(details([reasonless, summary]), MindRoomDiagnosticState(
            osLogStatus: .available, gpuProcessExited: true, gpuProcessExitDeltaMs: -200
        ))
    }

    func testMemoryTrendUsesTheTerminatedProcessAndKeepsPressureBreakdownsAndRelief() throws {
        let state = details(Array([
            log("WebContent[123] WebKit memory usage statistics at time of warning memory pressure notification:",
                at: -40, category: "MemoryPressure"),
            log("WebContent[123] javascript_gc_heap_capacity_mb: 54", at: -39.99, category: "MemoryPressure"),
            log("WebContent[456] javascript_gc_heap_size_mb: 999", at: -39.98, category: "MemoryPressure"),
            log("WebContent[123] javascript_gc_heap_size_mb: 21\njavascript_gc_heap_extra_memory_size_mb: 8\n" +
                "javascript_gc_object_count: 75\njavascript_gc_protected_object_count: 2\n" +
                "document_count: 4\ncompressed_mb: 15\nphys_footprint_mb: 300", at: -39.97, category: "MemoryPressure"),
            log("WebContent[123] Dirty memory per VM tag at time of warning memory pressure notification:\n" +
                "  IOSurface: 64 MB in 2 regions\n  invented-tag: 99 MB in 1 regions", at: -39.96, category: "MemoryPressure"),
            log("WebContent[123] WebKit memory usage statistics at time of critical memory pressure notification:\n" +
                "phys_footprint_mb: 500", at: -12, category: "MemoryPressure"),
            log("WebContent[123] Memory pressure relief: Total: res = 1/2/1, res+swap = 500000003/400000001/-100000002",
                at: -8, category: "MemoryPressure"),
            log("WebContent[123] WebKit memory usage statistics at time of out of memory death:\n" +
                "phys_footprint_mb: 600", at: -2, category: "MemoryPressure"),
            log("WebContent[123] New memory footprint: 612 MB", at: -1, category: "MemoryPressure"),
            log("WebPageProxy::processDidTerminate: (pid 123), reason=Crash", at: -0.5),
            log("WebContent[123] Current memory footprint: 999 MB", at: -0.25, category: "MemoryPressure"),
            log("WebContent[456] Current memory footprint: 999 MB", at: 0.1, category: "MemoryPressure")
        ].reversed()))
        let trail = try XCTUnwrap(state.webContentMemory)
        XCTAssertTrue(trail.isValid)
        XCTAssertEqual(trail.readings.map(\.source), [.warning, .critical, .relief, .oom, .shrink])
        XCTAssertEqual(trail.readings.map(\.ageMs), [40_000, 12_000, 8_000, 2_000, 1_000])
        XCTAssertEqual(trail.readings[0].metrics, [
            "javascript_gc_heap_capacity_mb": 54, "javascript_gc_heap_size_mb": 21,
            "javascript_gc_heap_extra_memory_size_mb": 8, "javascript_gc_object_count": 75,
            "javascript_gc_protected_object_count": 2, "document_count": 4,
            "compressed_mb": 15, "phys_footprint_mb": 300, "dirty_iosurface_mb": 64
        ])
        XCTAssertEqual(trail.readings[2].metrics, ["res_swap_before_bytes": 500_000_003, "res_swap_after_bytes": 400_000_001])
        XCTAssertEqual(state.webContentFootprintMb, 612)
        XCTAssertNil(state.webContentJsHeapMb)
        XCTAssertFalse(String(decoding: try JSONEncoder().encode(trail), as: UTF8.self).contains("invented-tag"))
    }

    func testWebsamStartsANewDumpWhenThePressureHeaderIsMissing() throws {
        let state = details([
            log("WebContent[123] WebKit memory usage statistics at time of warning memory pressure notification:",
                at: -2, category: "MemoryPressure"),
            log("WebContent[123] Websam state: active", at: -1.75, category: "MemoryPressure"),
            log("WebContent[123] javascript_gc_heap_capacity_mb: 12", at: -1.5, category: "MemoryPressure"),
            log("WebContent[123] Websam state: inactive", at: -1, category: "MemoryPressure"),
            log("WebContent[123] phys_footprint_mb: 48", at: -0.75, category: "MemoryPressure"),
            log("[PID=123] WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=Crash")
        ])
        let readings = try XCTUnwrap(state.webContentMemory?.readings)
        XCTAssertEqual(readings.map(\.source), [.warning, .pressure])
        XCTAssertEqual(readings.map(\.metrics), [["javascript_gc_heap_capacity_mb": 12], ["phys_footprint_mb": 48]])
        XCTAssertEqual(state.webContentFootprintMb, 48)
        XCTAssertNil(state.webContentJsHeapMb)
    }

    func testHeaderlessSplitPressureDumpPreservesRecentFootprint() {
        let logs = [
            log("WebContent[123] Websam state: active", at: -2, category: "MemoryPressure"),
            log("WebContent[123] phys_footprint_mb: 48", at: -1.75, category: "MemoryPressure"),
            log("WebContent[123] Websam state: inactive", at: -1, category: "MemoryPressure"),
            log("WebContent[123] javascript_gc_heap_capacity_mb: 12", at: -0.75, category: "MemoryPressure"),
            log("WebContent[123] javascript_gc_heap_size_mb: 8", at: -0.5, category: "MemoryPressure")
        ]
        let exit = log("[PID=123] WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=Crash")
        let state = details(logs + [exit])
        XCTAssertEqual(state.webContentMemory?.readings, [
            .init(ageMs: 2_000, source: .pressure, metrics: ["phys_footprint_mb": 48]),
            .init(ageMs: 1_000, source: .pressure, metrics: ["javascript_gc_heap_capacity_mb": 12, "javascript_gc_heap_size_mb": 8])
        ])
        XCTAssertEqual(state.webContentFootprintMb, 48)
        XCTAssertNil(state.webContentJsHeapMb)
        XCTAssertEqual(state.webContentFootprintAgeMs, 2_000)

        let dirtyWarning = log("WebContent[123] Dirty memory per VM tag at time of warning memory pressure notification:\n" +
            "  bmalloc: 5 MB in 1 regions", at: -0.25, category: "MemoryPressure")
        let withWarning = details(logs + [dirtyWarning, exit])
        XCTAssertEqual(withWarning.webContentMemory?.readings.last, .init(ageMs: 1_000, source: .warning,
            metrics: ["javascript_gc_heap_capacity_mb": 12, "javascript_gc_heap_size_mb": 8, "dirty_bmalloc_mb": 5]))
        XCTAssertEqual(withWarning.webContentFootprintMb, 48)
        XCTAssertNil(withWarning.webContentJsHeapMb)
        XCTAssertEqual(withWarning.webContentFootprintAgeMs, 2_000)
    }

    func testMemoryTrendPreservesPeaksAndWarningsThroughAReliefBurst() throws {
        typealias Reading = MindRoomWebKitMemory.Reading
        let category = "MemoryPressure"
        func pressure(_ reason: String, _ metrics: String, at offset: TimeInterval, pid: Int = 123)
            -> MindRoomDiagnosticsRecorder.WebKitLogEntry {
            log("WebContent[\(pid)] WebKit memory usage statistics at time of \(reason):\n\(metrics)",
                at: offset, category: category)
        }
        func relief(_ totals: String, at offset: TimeInterval, pid: Int = 123)
            -> MindRoomDiagnosticsRecorder.WebKitLogEntry {
            log("WebContent[\(pid)] Memory pressure relief: Total: res = 0/0/0, res+swap = \(totals)",
                at: offset, category: category)
        }
        let olderAges = [590, 470, 350, 210]
        let older = olderAges.map {
            log("WebContent[123] Current memory footprint: 75 MB", at: -Double($0), category: category)
        }
        let observations = older + [
            log("WebContent[123] Memory usage info dump\njavascript_gc_heap_capacity_mb: 32",
                at: -116, category: "PerformanceLogging"),
            pressure("warning memory pressure notification", "phys_footprint_mb: 280", at: -111),
            pressure("out of memory death", "phys_footprint_mb: 510", at: -108),
            pressure("warning memory pressure notification", "phys_footprint_mb: 420\ncompressed_mb: 12", at: -105),
            pressure("critical memory pressure notification", "phys_footprint_mb: 520\ncompressed_mb: 18\n" +
                "javascript_gc_heap_capacity_mb: 96\ndocument_count: 5", at: -100),
            log("WebContent[123] Current memory footprint: 921 MB", at: -97, category: category),
            relief("1500000001/800000003/-699999998", at: -94),
            relief("1200000001/1100000007/-99999994", at: -91)
        ] + (3...176).map { relief("600000001/400000003/-199999998", at: -Double($0) / 2) }
        let last = relief("600000001/400000003/-199999998", at: -1)
        let eligible = observations + [last, last]
        let distractors = [
            pressure("warning memory pressure notification", "phys_footprint_mb: 9999", at: -117, pid: 456),
            relief("9999999999/9999999999/0", at: -90, pid: 456),
            log("[PID=123] WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=Crash", at: -0.5),
            relief("9999999999/9999999999/0", at: -0.25),
            pressure("out of memory death", "phys_footprint_mb: 9999", at: -0.125)
        ]
        let state = details(eligible + distractors)
        let trail = try XCTUnwrap(state.webContentMemory)
        let latest = Reading(ageMs: 1_000, source: .relief,
            metrics: ["res_swap_before_bytes": 600_000_001, "res_swap_after_bytes": 400_000_003])
        let expected: [Reading] = olderAges.map {
            .init(ageMs: $0 * 1_000, source: .current, metrics: ["phys_footprint_mb": 75])
        } + [
            .init(ageMs: 116_000, source: .performance, metrics: ["javascript_gc_heap_capacity_mb": 32]),
            .init(ageMs: 111_000, source: .warning, metrics: ["phys_footprint_mb": 280]),
            .init(ageMs: 108_000, source: .oom, metrics: ["phys_footprint_mb": 510]),
            .init(ageMs: 100_000, source: .critical, metrics: ["phys_footprint_mb": 520, "compressed_mb": 18,
                "javascript_gc_heap_capacity_mb": 96, "document_count": 5]),
            .init(ageMs: 97_000, source: .current, metrics: ["phys_footprint_mb": 921]),
            .init(ageMs: 94_000, source: .relief,
                metrics: ["res_swap_before_bytes": 1_500_000_001, "res_swap_after_bytes": 800_000_003]),
            .init(ageMs: 91_000, source: .relief,
                metrics: ["res_swap_before_bytes": 1_200_000_001, "res_swap_after_bytes": 1_100_000_007]),
            latest, latest // Separate observations with identical ages and metrics.
        ]
        XCTAssertEqual(trail.readings, expected)
        XCTAssertEqual(trail.omittedCount, eligible.count - expected.count)
        XCTAssertTrue(trail.isValid)
        XCTAssertEqual(state.webContentFootprintMb, 381)
        XCTAssertEqual(state.webContentFootprintAgeMs, 1_000)
        XCTAssertNil(state.webContentJsHeapMb)
    }

    func testMemoryTrendKeepsEarlierBreakdownThroughChurnAndDoesNotGuessPID() throws {
        let old = log("WebContent[123] Memory usage info dump at MainFrameLoadCompleted\n" +
                      "javascript_gc_heap_capacity_mb: 32\nphys_footprint_mb: 80", at: -550, category: "PerformanceLogging")
        let stale = log("WebContent[123] Current memory footprint: 999 MB", at: -601, category: "MemoryPressure")
        let samples = (1...50).map { log("WebContent[123] Current memory footprint: \($0) MB",
                                        at: Double($0 - 51), category: "MemoryPressure") }
        XCTAssertNil(details(samples).webContentMemory)
        let state = details([stale, old] + samples + [log("[PID=123] WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=Crash")])
        let trail = try XCTUnwrap(state.webContentMemory)
        XCTAssertEqual(trail.readings.first?.ageMs, 550_000)
        XCTAssertEqual(trail.readings.first?.metrics["javascript_gc_heap_capacity_mb"], 32)
        XCTAssertEqual(trail.readings.last?.metrics["phys_footprint_mb"], 50)
        XCTAssertLessThanOrEqual(trail.readings.count, 13)
        XCTAssertEqual(trail.readings.count + trail.omittedCount, 51)
    }

    func testOlderMemoryBucketsPreferBreakdownsToReliefAndKeepTheOldestOnTies() throws {
        let relief = "WebContent[123] Memory pressure relief: Total: res = 0/0/0, res+swap = "
        let lowRelief = relief + "20/10/-10"
        let recentSeconds = (1...14).reversed()
        let samples = recentSeconds.map {
            log(relief + "2097152/1048576/-1048576", at: -Double($0), category: "MemoryPressure")
        }
        let warning = "WebContent[123] WebKit memory usage statistics at time of warning memory pressure notification:\n" +
            "phys_footprint_mb: "
        let dump = "WebContent[123] Memory usage info dump\nphys_footprint_mb: 4\njavascript_gc_heap_capacity_mb: "
        let older = [
            log(warning + "1", at: -550, category: "MemoryPressure"),
            log(lowRelief, at: -405, category: "MemoryPressure"),
            log(warning + "2", at: -395, category: "MemoryPressure"),
            log(warning + "3", at: -390, category: "MemoryPressure"),
            log(lowRelief, at: -282, category: "MemoryPressure"),
            log("WebContent[123] Dirty memory per VM tag at time of warning memory pressure notification:\n" +
                "  IOSurface: 2 MB in 1 regions", at: -272, category: "MemoryPressure"),
            log(lowRelief, at: -260, category: "MemoryPressure"),
            log(lowRelief, at: -172, category: "MemoryPressure"),
            log(dump + "2", at: -160, category: "PerformanceLogging"),
            log(dump + "3", at: -150, category: "PerformanceLogging")
        ]
        let state = details(older + samples + [log("[PID=123] WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=Crash")])

        let trail = try XCTUnwrap(state.webContentMemory)
        // The oldest relief peak and three highlights overlap bucket winners, leaving eight slots for the newest tail.
        let expected: [MindRoomWebKitMemory.Reading] = [
            .init(ageMs: 550_000, source: .warning, metrics: ["phys_footprint_mb": 1]),
            .init(ageMs: 395_000, source: .warning, metrics: ["phys_footprint_mb": 2]),
            .init(ageMs: 272_000, source: .warning, metrics: ["dirty_iosurface_mb": 2]),
            .init(ageMs: 160_000, source: .performance, metrics: ["phys_footprint_mb": 4, "javascript_gc_heap_capacity_mb": 2])
        ] + ([14] + recentSeconds.suffix(8)).map {
            .init(ageMs: $0 * 1_000, source: .relief, metrics: ["res_swap_before_bytes": 2_097_152, "res_swap_after_bytes": 1_048_576])
        }
        XCTAssertEqual(trail.readings, expected)
        XCTAssertEqual(trail.omittedCount, older.count + samples.count - expected.count)
        XCTAssertEqual(state.webContentFootprintMb, 1)
        XCTAssertEqual(state.webContentFootprintAgeMs, 1_000)
        XCTAssertNil(state.webContentJsHeapMb)
    }

    func testOlderMemoryBucketKeepsCriticalPressureOverALaterWarningOnATie() throws {
        func pressure(_ reason: String, footprint: Int, at offset: TimeInterval)
            -> MindRoomDiagnosticsRecorder.WebKitLogEntry {
            log("WebContent[123] WebKit memory usage statistics at time of \(reason):\nphys_footprint_mb: \(footprint)",
                at: offset, category: "MemoryPressure")
        }
        let tail = (1...20).reversed().map {
            log("WebContent[123] Memory pressure relief: Total: res = 0/0/0, res+swap = 5/4/-1",
                at: -Double($0), category: "MemoryPressure")
        }
        let state = details([
            pressure("warning memory pressure notification", footprint: 100, at: -420),
            pressure("critical memory pressure notification", footprint: 150, at: -290),
            pressure("warning memory pressure notification", footprint: 160, at: -270),
            pressure("out of memory death", footprint: 200, at: -21)
        ] + tail + [log("[PID=123] WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=Crash")])
        let trail = try XCTUnwrap(state.webContentMemory)
        // The early warning and OOM already win the pressure highlights; the critical reading needs its older bucket.
        XCTAssertEqual(trail.readings.filter { $0.source != .relief }, [
            .init(ageMs: 420_000, source: .warning, metrics: ["phys_footprint_mb": 100]),
            .init(ageMs: 290_000, source: .critical, metrics: ["phys_footprint_mb": 150]),
            .init(ageMs: 21_000, source: .oom, metrics: ["phys_footprint_mb": 200])
        ])
    }

    func testDirtyDebugHeaderRecoversTheMissingStatsHeaderWithoutDisplacingRelief() throws {
        let category = "MemoryPressure"
        let logs = [
            log("WebContent[123] Memory pressure relief: Total: res = 0/0/0, res+swap = 5/4/-1",
                at: -300, category: category),
            log("WebContent[123] Websam state: active", at: -290, category: category),
            log("WebContent[123] javascript_gc_heap_size_mb: 40", at: -289.8, category: category),
            log("WebContent[123] Dirty memory per VM tag at time of debug notification:", at: -289.6, category: category),
            log("WebContent[123]   bmalloc: 70 MB in 1 regions", at: -289.4, category: category)
        ] + (1...8).map { log("WebContent[123] Current memory footprint: 100 MB", at: Double(-$0), category: category) }
        let state = details(logs + [log("[PID=123] WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=Crash")])
        let trail = try XCTUnwrap(state.webContentMemory)
        XCTAssertEqual(Array(trail.readings.prefix(2)), [
            .init(ageMs: 300_000, source: .relief, metrics: ["res_swap_before_bytes": 5, "res_swap_after_bytes": 4]),
            .init(ageMs: 290_000, source: .debug, metrics: ["javascript_gc_heap_size_mb": 40, "dirty_bmalloc_mb": 70])
        ])
        XCTAssertEqual(trail.readings.count, 10)
        XCTAssertEqual(trail.omittedCount, 0)
    }

    func testMinuteDebugBreakdownsDoNotDisplaceTheExistingExitTrail() throws {
        let exit = log("[PID=123] WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=Crash")
        let warning = log("WebContent[123] WebKit memory usage statistics at time of warning memory pressure notification:\n" +
            "phys_footprint_mb: 1600", at: -275, category: "MemoryPressure")
        let relief = (1...12).map {
            log("WebContent[123] Memory pressure relief: Total: res = 0/0/0, res+swap = 5/4/-1",
                at: Double(-$0), category: "MemoryPressure")
        }
        let baseline = try XCTUnwrap(details([warning] + relief + [exit]).webContentMemory)
        let ages = Array(stride(from: 598, through: 58, by: -60))
        let debug = ages.map {
            log("WebContent[123] WebKit memory usage statistics at time of debug notification:\n" +
                "javascript_gc_heap_size_mb: 40\ndocument_count: 2\n" +
                "Dirty memory per VM tag at time of debug notification:\n  bmalloc: 70 MB in 1 regions",
                at: Double(-$0), category: "MemoryPressure")
        }
        let trail = try XCTUnwrap(details([warning] + debug + relief + [exit]).webContentMemory)
        let periodic = trail.readings.filter { $0.source == .debug }
        XCTAssertEqual(periodic.map(\.ageMs), ages.map { $0 * 1_000 })
        XCTAssertEqual(periodic.first?.metrics, ["javascript_gc_heap_size_mb": 40, "document_count": 2, "dirty_bmalloc_mb": 70])
        XCTAssertEqual(trail.readings.filter { $0.source != .debug }, baseline.readings)
        XCTAssertEqual(trail.readings.count, 23)
        XCTAssertEqual(trail.omittedCount, 0)
        XCTAssertTrue(trail.isValid)
    }

    func testLatestMinuteKeepsTheDebugBreakdownClosestToExit() {
        let logs = [66, 65, 55, 5].map {
            log("WebContent[123] WebKit memory usage statistics at time of debug notification:\n" +
                "phys_footprint_mb: \($0)", at: -Double($0), category: "MemoryPressure")
        }
        let exit = log("[PID=123] WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=Crash")
        let trail = details(logs + [exit]).webContentMemory
        XCTAssertEqual(trail?.readings.map(\.ageMs), [66_000, 5_000])
        XCTAssertEqual(trail?.omittedCount, 2)
    }

    func testDebugBreakdownWithoutFootprintPreservesRecentSummary() {
        let state = details([
            log("WebContent[123] Memory usage info dump\nphys_footprint_mb: 48\njavascript_gc_heap_capacity_mb: 12",
                at: -2, category: "PerformanceLogging"),
            log("WebContent[123] WebKit memory usage statistics at time of debug notification:\n" +
                "javascript_gc_heap_capacity_mb: 32", at: -1, category: "MemoryPressure"),
            log("[PID=123] WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=Crash")
        ])
        XCTAssertEqual(state.webContentMemory?.readings.last?.source, .debug)
        XCTAssertEqual(state.webContentFootprintMb, 48)
        XCTAssertEqual(state.webContentJsHeapMb, 12)
        XCTAssertEqual(state.webContentFootprintAgeMs, 2_000)
    }

    func testStandaloneFootprintsAreFreshAndNeverInheritHeapOrUseAnotherPID() {
        let priorLogs = [
            log("WebContent[123] Memory usage info dump\nphys_footprint_mb: 42\njavascript_gc_heap_capacity_mb: 12",
                at: -2, category: "PerformanceLogging"),
            log("WebContent[123] javascript_gc_heap_capacity_mb: 13", at: -0.25, category: "PerformanceLogging"),
            log("WebContent[456] Current memory footprint: 999 MB", at: -0.1, category: "MemoryPressure"),
            log("WebContent[123] Current memory footprint: 888 MB", at: 0.1, category: "MemoryPressure"),
            log("WebPageProxy::processDidTerminate: (pid 123), reason=Crash")
        ]
        let cases = [
            ("PerformanceLogging", "PerformanceMonitor::measurePostLoadMemoryUsage: Process was using 104857599 bytes", 99),
            ("MemoryPressure", "Memory pressure relief: Total: res = 0/0/0, res+swap = 52428800/41943040/10485760", 40),
            ("MemoryPressure", "Current memory footprint: 123 MB", 123),
            ("MemoryPressure", "New memory footprint: 0 MB", 0)
        ]
        for (category, message, footprint) in cases {
            let state = details(priorLogs + [log("WebContent[123] \(message)", at: -0.5, category: category)])
            XCTAssertEqual(state.webContentFootprintMb, footprint, message)
            XCTAssertEqual(state.webContentFootprintAgeMs, 500)
            XCTAssertNil(state.webContentJsHeapMb)
        }
    }

    func testMemoryDumpsDoNotMixMetricsOrReplaceEvidenceWithAnEmptyHeader() {
        let header = "WebContent[123] Memory usage info dump"
        let firstDump = [
            log(header, at: -30, category: "PerformanceLogging"),
            log("WebContent[123] phys_footprint_mb: 42", at: -29, category: "PerformanceLogging"),
            log("WebContent[123] javascript_gc_heap_capacity_mb: 12", at: -28, category: "PerformanceLogging")
        ]
        XCTAssertEqual(details(firstDump), MindRoomDiagnosticState(
            osLogStatus: .available, webContentFootprintMb: 42, webContentJsHeapMb: 12, webContentFootprintAgeMs: 30_000
        ))
        let secondDump = [
            log(header, at: -1.5, category: "PerformanceLogging"),
            log("WebContent[123] phys_footprint_mb: 0", at: -1, category: "PerformanceLogging"),
            log(header, at: 0, category: "PerformanceLogging"),
            log("WebContent[123] javascript_gc_heap_capacity_mb: 99", at: 0),
            log("NetworkProcess[123] phys_footprint_mb: 88", at: 1, category: "PerformanceLogging"),
            log("WebContent[123] javascript_gc_heap_capacity_mb: 77", at: 6, category: "PerformanceLogging")
        ]
        XCTAssertEqual(details(firstDump + secondDump), MindRoomDiagnosticState(
            osLogStatus: .available, webContentFootprintMb: 0, webContentFootprintAgeMs: 1_500
        ))
        let postTermination = [
            log("WebContent[456] phys_footprint_mb: 99", at: 0.01, category: "PerformanceLogging"),
            log("WebContent[123] javascript_gc_heap_capacity_mb: 88", at: 1, category: "PerformanceLogging")
        ]
        XCTAssertEqual(details(firstDump + postTermination), details(firstDump))
    }

    func testMemoryDumpUsesOnlyTheKnownTerminatedPIDWhenAvailable() {
        let logs = [
            log("WebContent[123] Memory usage info dump\nphys_footprint_mb: 42", at: -5, category: "PerformanceLogging"),
            log("WebContent[123] javascript_gc_heap_capacity_mb: 12", at: -4, category: "PerformanceLogging"),
            log("WebContent[123] Memory usage info dump", at: -3, category: "PerformanceLogging"),
            log("WebContent[456] phys_footprint_mb: 21", at: -2, category: "PerformanceLogging"),
            log("WebContent[789] phys_footprint_mb: 99", at: 1, category: "PerformanceLogging")
        ]
        for marker in ["(pid 123),", "pid=123,", "terminatedPID=123,"] {
            let state = details(logs + [log("WebPageProxy::processDidTerminate: \(marker) reason=Crash")])
            XCTAssertEqual(state.webContentFootprintMb, 42)
            XCTAssertEqual(state.webContentJsHeapMb, 12)
            XCTAssertEqual(state.webContentFootprintAgeMs, 5_000)
        }
        let unidentified = details(logs + [log("WebPageProxy::dispatchProcessDidTerminate: reason=Crash")])
        XCTAssertEqual(unidentified.webContentFootprintMb, 21)
        XCTAssertNil(unidentified.webContentJsHeapMb)

        let noPriorSample = details(logs + [log("WebPageProxy::dispatchProcessDidTerminate: terminatedPID=789 reason=Crash")])
        XCTAssertNil(noPriorSample.webContentFootprintMb)
        XCTAssertNil(noPriorSample.webContentJsHeapMb)
        XCTAssertNil(noPriorSample.webContentFootprintAgeMs)
    }

    func testWebProcessProxyPIDPrefixSelectsTheTerminatedProcessDump() {
        let state = details([
            log("WebContent[123] phys_footprint_mb: 42", at: -5, category: "PerformanceLogging"),
            log("WebContent[456] phys_footprint_mb: 21", at: -2, category: "PerformanceLogging"),
            log("[PID=123] WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=Crash")
        ])
        XCTAssertEqual(state.webContentFootprintMb, 42)
    }

    func testMetricsMoreThanTwoSecondsApartWithoutHeaderAreSeparateDumps() {
        let state = details([
            log("WebContent[123] phys_footprint_mb: 42", at: -4, category: "PerformanceLogging"),
            log("WebContent[123] javascript_gc_heap_capacity_mb: 12", at: -2, category: "PerformanceLogging"),
            log("WebContent[123] javascript_gc_heap_capacity_mb: 99999999999999999", at: -1,
                category: "PerformanceLogging")
        ])
        XCTAssertNil(state.webContentFootprintMb)
        XCTAssertEqual(state.webContentJsHeapMb, MindRoomDiagnosticsStore.maximumSafeInteger)
        XCTAssertEqual(state.webContentFootprintAgeMs, 1_000)
    }

    func testRecognizesBothInvalidMessageLogFormats() {
        for message in ["WebProcessProxy::didReceiveInvalidMessage", "Received an invalid message"] {
            XCTAssertEqual(details([log(message, category: "IPC")]).invalidMessage, true)
        }
    }

    @MainActor
    func testDefaultEnrichmentDelayCapturesLateRunningBoardExit() async {
        let store = MindRoomDiagnosticsStore(directoryURL: temporaryDirectory())
        let termination = terminatedAt
        let entries = [log("WebPageProxy::processDidTerminate: (pid 123), reason=Unresponsive", at: 0.1),
                       runningboardExit(123, "domain:signal(2) code:SIGKILL(9)", at: 2)]
        var startedAt = DispatchTime.now()
        let recorder = MindRoomDiagnosticsRecorder(store: store, webKitLogReader: { _ in
            // The stub only exposes entries that have arrived by the time the scan starts.
            let readAt = DispatchTime.now()
            return entries.filter { readAt >= startedAt + $0.date.timeIntervalSince(termination) }
        }, now: {
            startedAt = .now()
            return termination
        }, readWaitTimeout: 8)
        recorder.recordTerminationReason(3, webView: WKWebView(frame: .zero))

        let read = expectation(description: "Read includes the late WebKit marker and the RunningBoard exit at +2 s")
        recorder.read { snapshot in
            let data = snapshot.events.last?.data
            XCTAssertEqual(data?.osLogStatus, .available)
            XCTAssertEqual(data?.webkitTerminationReason, .unresponsive)
            XCTAssertEqual(data?.webContentExitDomain, "signal")
            XCTAssertEqual(data?.webContentExitCode, 9)
            read.fulfill()
        }
        await fulfillment(of: [read], timeout: 6)
        withExtendedLifetime(recorder) {}
    }

    @MainActor
    func testReadAwaitsEnrichmentInPlaceWithoutBlockingMain() async throws {
        struct LogFailure: Error {}
        let webView = WKWebView(frame: .zero)
        let termination = terminatedAt
        let cases: [(MindRoomDiagnosticOSLogStatus, TimeInterval, TimeInterval)] = [
            (.empty, -20, -25), (.unavailable, -600, -600), (.available, -1_200, -600)
        ]
        for (status, launchOffset, sinceOffset) in cases {
            let store = MindRoomDiagnosticsStore(directoryURL: temporaryDirectory())
            let readerEntered = DispatchSemaphore(value: 0)
            let releaseReader = DispatchSemaphore(value: 0)
            var clock = termination.addingTimeInterval(launchOffset)
            let recorder = MindRoomDiagnosticsRecorder(store: store, webKitLogReader: { since in
                XCTAssertFalse(Thread.isMainThread)
                XCTAssertEqual(since, termination.addingTimeInterval(sinceOffset))
                readerEntered.signal()
                guard releaseReader.wait(timeout: .now() + 6) == .success else {
                    XCTFail("read must return to main before OSLog enrichment can finish")
                    throw LogFailure()
                }
                if status == .unavailable { throw LogFailure() }
                if status == .empty { return [] }
                return [self.log("WebPageProxy::processDidTerminate: (pid 123), reason=ExceededMemoryLimit"),
                        self.runningboardExit(123, "domain:jetsam(1) code:per-process-limit(7)", at: 2),
                        self.log("GPUProcessProxy::gpuProcessExited: reason=IdleExit", at: 1.2)]
            }, now: { clock }, enrichmentDelay: 0, readWaitTimeout: 4)
            defer {
                releaseReader.signal()
                withExtendedLifetime(recorder) {}
            }
            clock = termination
            store.record(name: .webViewTerminated, data: .init(
                preExitResources: .init(samples: [], hostPressure: [.init(ageMs: 1, level: .critical)]),
                preExitActivity: .init(samples: [], checkpoints: [], milestones: [.init(ageMs: 2, phase: .start, open: 1, count: nil)])
            ))
            recorder.recordMemoryWarning(application: .shared)
            recorder.recordTerminationReason(0, webView: webView)
            let pending = try XCTUnwrap(store.read().events.last)
            var expectedData = try XCTUnwrap(pending.data)
            XCTAssertEqual(pending.name, .webViewTerminationReason)
            XCTAssertEqual(expectedData.osLogStatus, .pending)
            XCTAssertEqual(expectedData.terminationReason, "memory")
            XCTAssertNotNil(expectedData.availableMemoryBytes)
            XCTAssertNotNil(expectedData.msSinceMemoryWarning)
            expectedData.osLogStatus = status
            if status == .available {
                expectedData.webkitTerminationReason = .exceededMemoryLimit
                expectedData.webContentExitDomain = "jetsam"
                expectedData.webContentExitCode = 7
                expectedData.gpuProcessExitReason = .idleExit
                expectedData.gpuProcessExitDeltaMs = 1_200
                expectedData.webContentMemory = .init(readings: [], omittedCount: 0)
            }
            let expected = MindRoomDiagnosticEvent(
                at: pending.at, monotonicMs: pending.monotonicMs, sequence: pending.sequence,
                sessionId: pending.sessionId, name: pending.name, data: expectedData
            )
            XCTAssertEqual(readerEntered.wait(timeout: .now() + 2), .success)
            let clear = expectation(description: "Clear archived JavaScript evidence while OSLog is still pending")
            recorder.clearDeepTraceResourceSamples { success in
                XCTAssertTrue(success)
                clear.fulfill()
            }
            await fulfillment(of: [clear], timeout: 2)
            let callbackStarted = XCTestExpectation(description: "Read callback starts")
            let read = expectation(description: "Read the \(status) enrichment before the recorder timeout")
            recorder.read { snapshot in
                callbackStarted.fulfill()
                XCTAssertEqual(snapshot.events.map(\.name), [.webViewTerminated, .memoryWarning, .webViewTerminationReason])
                XCTAssertNil(snapshot.events.first?.data?.preExitActivity)
                XCTAssertEqual(snapshot.events.first?.data?.preExitResources?.samples.count, 0)
                XCTAssertEqual(snapshot.events.first?.data?.preExitResources?.hostPressure.map(\.level), [.critical])
                XCTAssertEqual(snapshot.events.last, expected)
                read.fulfill()
            }
            let earlyRead = await XCTWaiter.fulfillment(of: [callbackStarted], timeout: 0.1)
            XCTAssertEqual(earlyRead, .timedOut, "Read must wait until the reader is released")
            // Main can unblock the reader because recorder.read returned without blocking it.
            releaseReader.signal()
            await fulfillment(of: [read], timeout: 2)
        }
    }

    @MainActor
    func testReadTimeoutReturnsPendingSnapshotWithoutLosingHistory() async {
        let persisted = expectation(description: "Prior event, pending termination, and late update are written")
        persisted.expectedFulfillmentCount = 3
        let store = MindRoomDiagnosticsStore(directoryURL: temporaryDirectory(), atomicWrite: { data, url in
            try MindRoomDiagnosticsStore.defaultAtomicWrite(data, url)
            persisted.fulfill()
        })
        let releaseReader = DispatchSemaphore(value: 0)
        let recorder = MindRoomDiagnosticsRecorder(store: store, webKitLogReader: { _ in
            XCTAssertEqual(releaseReader.wait(timeout: .now() + 1.5), .success)
            return []
        }, enrichmentDelay: 0, readWaitTimeout: 0.01)
        store.record(name: .memoryWarning)
        recorder.recordTerminationReason(0, webView: WKWebView(frame: .zero))
        let pending = store.read()
        XCTAssertEqual(pending.events.map(\.name), [.memoryWarning, .webViewTerminationReason])
        XCTAssertEqual(pending.events.last?.data?.osLogStatus, .pending)

        let read = expectation(description: "Read falls back to the pending history")
        recorder.read { snapshot in
            XCTAssertEqual(snapshot, pending)
            read.fulfill()
        }
        await fulfillment(of: [read], timeout: 1)
        releaseReader.signal()
        await fulfillment(of: [persisted], timeout: 1)
        XCTAssertEqual(store.read().events.last?.data?.osLogStatus, .empty)
        withExtendedLifetime(recorder) {}
    }

    private func readAfterEnrichment(_ recorder: MindRoomDiagnosticsRecorder) async -> MindRoomDiagnosticsSnapshot {
        await withCheckedContinuation { continuation in
            recorder.read { continuation.resume(returning: $0) }
        }
    }

    @MainActor
    func testBackwardClockStepDoesNotKeepFutureEvidenceCutoff() async {
        let callbacks = [(offset: 30.0, pid: 123, footprint: 32), (0, 456, 64), (4, 789, 96)]
        let entries = callbacks.flatMap { offset, pid, footprint in
            [
                log("WebContent[\(pid)] phys_footprint_mb: \(footprint)", at: offset - 1, category: "PerformanceLogging"),
                log("WebPageProxy::processDidTerminate: (pid \(pid)), reason=Crash", at: offset - 0.1),
                runningboardExit(pid, "domain:signal(2) code:SIGSEGV(11)", at: offset + 0.1)
            ]
        }
        var clock = terminatedAt
        let recorder = MindRoomDiagnosticsRecorder(store: MindRoomDiagnosticsStore(directoryURL: temporaryDirectory()),
                                                   webKitLogReader: { _ in entries }, now: { clock }, enrichmentDelay: 0)
        let webView = WKWebView(frame: .zero)
        var states: [MindRoomDiagnosticState] = []
        for (offset, _, _) in callbacks {
            clock = terminatedAt.addingTimeInterval(offset)
            recorder.recordTerminationReason(3, webView: webView)
            states = await readAfterEnrichment(recorder).events.compactMap(\.data)
        }

        XCTAssertEqual(states.map(\.webkitTerminationReason), [.crash, .crash, .crash])
        XCTAssertEqual(states.map(\.webContentExitCode), [11, 11, 11])
        XCTAssertEqual(states.map(\.webContentFootprintMb), [32, 64, 96])
        XCTAssertEqual(states.map { $0.webContentMemory?.readings.first?.footprint }, [32, 64, 96])
    }

    @MainActor
    func testConsecutiveExitDoesNotReuseThePreviousProcessLogs() async {
        let store = MindRoomDiagnosticsStore(directoryURL: temporaryDirectory())
        let oldLogs = [
            log("WebContent[123] phys_footprint_mb: 32", at: -2, category: "PerformanceLogging"),
            log("[PID=123] WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=Crash", at: -1),
            extensionExit(123, "domain:signal(2) code:SIGSEGV(11)", at: 0.25)
        ]
        let newLogs = [
            // A known new PID gets its full lookback, even before the previous callback.
            log("WebContent[456] phys_footprint_mb: 64", at: -16, category: "PerformanceLogging"),
            log("[PID=456] WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=Crash", at: 6)
        ]
        var scans = 0 // Only accessed by the serial OSLog reader.
        var clock = terminatedAt.addingTimeInterval(-60)
        let recorder = MindRoomDiagnosticsRecorder(store: store, webKitLogReader: { _ in
            scans += 1
            return scans < 3 ? oldLogs : oldLogs + newLogs
        }, now: { clock }, enrichmentDelay: 0)
        let webView = WKWebView(frame: .zero)
        var states: [MindRoomDiagnosticState] = []
        for offset in [0.0, 4.0, 7.0] {
            clock = terminatedAt.addingTimeInterval(offset)
            recorder.recordTerminationReason(3, webView: webView)
            states = await readAfterEnrichment(recorder).events.compactMap(\.data)
        }

        XCTAssertEqual(states.map(\.webContentFootprintMb), [32, nil, 64])
        XCTAssertEqual(states.map { $0.webContentMemory?.readings.first?.footprint }, [32, nil, 64])
        XCTAssertNil(states.dropFirst().first?.webContentMemory, "The unidentified exit must not have a memory series")
        XCTAssertEqual(states.map(\.webkitTerminationReason), [.crash, nil, .crash])
        XCTAssertEqual(states.map(\.webContentExitCode), [11, nil, nil])
    }

    @MainActor
    func testLateExtensionKitExitAfterFailedScanDoesNotIdentifyNextExit() async {
        let store = MindRoomDiagnosticsStore(directoryURL: temporaryDirectory())
        let logs = [
            log("[PID=123] WebProcessProxy::processDidTerminateOrFailedToLaunch: reason=Crash", at: -1),
            log("WebContent[123] phys_footprint_mb: 32", at: 1, category: "PerformanceLogging"),
            log("WebPageProxy::processDidTerminate: reason=ExceededMemoryLimit", at: 3.75),
            extensionExit(123, "domain:signal(2) code:SIGSEGV(11)", at: 4.25)
        ]
        var scans = 0 // Only accessed by the serial OSLog reader.
        var clock = terminatedAt.addingTimeInterval(-60)
        let recorder = MindRoomDiagnosticsRecorder(store: store, webKitLogReader: { _ in
            scans += 1
            if scans == 1 { throw CocoaError(.fileReadUnknown) }
            return logs
        }, now: { clock }, enrichmentDelay: 0)
        let webView = WKWebView(frame: .zero)
        clock = terminatedAt
        recorder.recordTerminationReason(3, webView: webView)
        _ = await readAfterEnrichment(recorder)
        clock = terminatedAt.addingTimeInterval(4)
        recorder.recordTerminationReason(0, webView: webView)

        let read = expectation(description: "The second scan can veto the first exit's PID")
        recorder.read { snapshot in
            XCTAssertEqual(snapshot.events.map { $0.data?.osLogStatus }, [.unavailable, .available])
            let second = snapshot.events.last?.data
            XCTAssertEqual(second?.webkitTerminationReason, .exceededMemoryLimit)
            XCTAssertNil(second?.webContentExitDomain)
            XCTAssertNil(second?.webContentExitCode)
            XCTAssertNil(second?.webContentMemory)
            XCTAssertNil(second?.webContentFootprintMb)
            read.fulfill()
        }
        await fulfillment(of: [read], timeout: 6)
        withExtendedLifetime(recorder) {}
    }

    @MainActor
    func testReadAwaitsOverlappingEnrichmentsEvenWhenOneFails() async {
        let store = MindRoomDiagnosticsStore(directoryURL: temporaryDirectory())
        let readerEntered = DispatchSemaphore(value: 0)
        let releaseReader = DispatchSemaphore(value: 0)
        var scans = 0 // Only accessed on the serial OSLog queue.
        let recorder = MindRoomDiagnosticsRecorder(store: store, webKitLogReader: { _ in
            readerEntered.signal()
            XCTAssertEqual(releaseReader.wait(timeout: .now() + 6), .success)
            scans += 1
            if scans == 2 { throw CocoaError(.fileReadUnknown) }
            return []
        }, enrichmentDelay: 0, readWaitTimeout: 4)
        let webView = WKWebView(frame: .zero)
        recorder.recordTerminationReason(0, webView: webView)
        recorder.recordTerminationReason(3, webView: webView)

        XCTAssertEqual(readerEntered.wait(timeout: .now() + 2), .success)
        let callbackStarted = XCTestExpectation(description: "Read callback starts")
        let read = expectation(description: "Both enrichments finish before the recorder timeout")
        recorder.read { snapshot in
            callbackStarted.fulfill()
            XCTAssertEqual(snapshot.events.map { $0.data?.osLogStatus }, [.empty, .unavailable])
            XCTAssertEqual(snapshot.events.map { $0.data?.terminationReason }, ["memory", "crash"])
            read.fulfill()
        }
        releaseReader.signal()
        XCTAssertEqual(readerEntered.wait(timeout: .now() + 2), .success)
        let earlyRead = await XCTWaiter.fulfillment(of: [callbackStarted], timeout: 0.1)
        XCTAssertEqual(earlyRead, .timedOut, "Read must still wait for the second reader")
        releaseReader.signal()
        await fulfillment(of: [read], timeout: 2)
        withExtendedLifetime(recorder) {}
    }

    func testUpdatingAnEvictedEventDoesNotAppendOrChangeOtherEvents() throws {
        let store = MindRoomDiagnosticsStore(directoryURL: temporaryDirectory())
        store.record(name: .webViewTerminationReason, data: MindRoomDiagnosticState(osLogStatus: .pending))
        let pending = try XCTUnwrap(store.read().events.last)
        for _ in 0..<MindRoomDiagnosticsStore.maximumEventCount { store.record(name: .memoryWarning) }
        let before = store.read()
        XCTAssertEqual(before.droppedEventCount, 1)
        store.update(sequence: pending.sequence) { _ in XCTFail("Evicted event must not be updated") }
        XCTAssertEqual(store.read(), before)
    }

    func testUpdateRejectsInvalidStateAndNeverTouchesAPriorSession() throws {
        let directory = temporaryDirectory()
        let original = MindRoomDiagnosticsStore(directoryURL: directory)
        original.record(name: .webViewTerminationReason, data: MindRoomDiagnosticState(osLogStatus: .empty))
        let event = try XCTUnwrap(original.read().events.last)
        let current = MindRoomDiagnosticsStore(directoryURL: directory)
        current.update(sequence: event.sequence) { _ in XCTFail("Prior session event must not be updated") }
        XCTAssertEqual(current.read().events, [event])
        original.update(sequence: event.sequence) { $0.webContentFootprintMb = -1 }
        XCTAssertEqual(original.read().events, [event])
    }

    func testReopeningNormalizesOnlyPriorSessionPendingCaptures() throws {
        let directory = temporaryDirectory()
        let original = MindRoomDiagnosticsStore(directoryURL: directory)
        original.record(name: .webViewTerminationReason, data: MindRoomDiagnosticState(
            terminationReason: "crash", availableMemoryBytes: 1_024, osLogStatus: .pending
        ))
        original.record(name: .webViewTerminationReason, data: MindRoomDiagnosticState(
            terminationReason: "crash", availableMemoryBytes: 2_048, osLogStatus: .available,
            webkitTerminationReason: .crash
        ))
        let saved = original.read()
        let sameSession = MindRoomDiagnosticsStore(directoryURL: directory, currentSessionId: saved.currentSessionId)
        XCTAssertEqual(sameSession.read(), saved)

        let reopened = MindRoomDiagnosticsStore(directoryURL: directory).read()
        let pending = try XCTUnwrap(saved.events.first)
        var interruptedData = try XCTUnwrap(pending.data)
        interruptedData.osLogStatus = .unavailable
        XCTAssertEqual(reopened.status, .available)
        XCTAssertEqual(reopened.events.count, 2)
        XCTAssertEqual(reopened.events.first, MindRoomDiagnosticEvent(
            at: pending.at, monotonicMs: pending.monotonicMs, sequence: pending.sequence,
            sessionId: pending.sessionId, name: pending.name, data: interruptedData
        ))
        XCTAssertEqual(reopened.events.last, saved.events.last)
    }

    func testTerminationDetailsPersistInV1AndRejectInvalidPersistedFields() throws {
        let directory = temporaryDirectory()
        let firstStore = MindRoomDiagnosticsStore(directoryURL: directory)
        let state = MindRoomDiagnosticState(
            osLogStatus: .available, webkitTerminationReason: .crash, gpuProcessExited: true,
            gpuProcessExitReason: .crash, gpuProcessExitDeltaMs: -MindRoomDiagnosticsStore.maximumSafeInteger,
            networkProcessExited: true, invalidMessage: true, rbsInvalidationReason: 0,
            webContentExitDomain: "unknown(42)", webContentExitCode: 0,
            webContentFootprintMb: 42, webContentJsHeapMb: 12,
            webContentFootprintAgeMs: MindRoomDiagnosticsStore.maximumSafeInteger
        )
        firstStore.record(name: .webViewTerminationReason, data: MindRoomDiagnosticState(osLogStatus: .pending))
        let pending = try XCTUnwrap(firstStore.read().events.last)
        firstStore.update(sequence: pending.sequence) { $0 = state }
        let original = firstStore.read()
        let reopened = MindRoomDiagnosticsStore(directoryURL: directory).read()
        XCTAssertEqual(reopened.schemaVersion, 1)
        XCTAssertEqual(reopened.status, .available)
        XCTAssertEqual(reopened.events, original.events)
        XCTAssertEqual(reopened.events.first?.data, state)

        let file = directory.appendingPathComponent("history-v1.json")
        let history = try String(contentsOf: file, encoding: .utf8)
        for (field, badValue) in [
            ("osLogStatus", "\"SYNTHETIC_SECRET\""), ("webkitTerminationReason", "\"SYNTHETIC_SECRET\""),
            ("gpuProcessExited", "false"), ("networkProcessExited", "1"), ("invalidMessage", "\"true\""),
            ("gpuProcessExitReason", "\"Crash\""), ("gpuProcessExitDeltaMs", "-9007199254740992"),
            ("gpuProcessExitDeltaMs", "0.5"), ("webContentExitDomain", "\"unknown(-1)\""),
            ("webContentExitDomain", "\"SYNTHETIC_DOMAIN\""), ("webContentExitCode", "-1"),
            ("webContentExitCode", "9007199254740992"),
            ("rbsInvalidationReason", "-1"), ("webContentFootprintMb", "2.5"),
            ("webContentJsHeapMb", "9007199254740992"), ("webContentFootprintAgeMs", "-1")
        ] {
            let corruptHistory = history.replacingOccurrences(
                of: "\"\(field)\":[^,}]+", with: "\"\(field)\":\(badValue)", options: .regularExpression
            )
            try Data(corruptHistory.utf8).write(to: file, options: .atomic)
            let rejected = MindRoomDiagnosticsStore(directoryURL: directory).read()
            XCTAssertEqual(rejected.status, .corrupt, field)
            XCTAssertTrue(rejected.events.isEmpty, field)
        }
    }
}
