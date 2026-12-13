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

    private func log(_ message: String, at offset: TimeInterval = 0, category: String = "Process")
        -> MindRoomDiagnosticsRecorder.WebKitLogEntry {
        (terminatedAt.addingTimeInterval(offset), category, message)
    }

    private func details(_ entries: [MindRoomDiagnosticsRecorder.WebKitLogEntry]) -> MindRoomDiagnosticState {
        MindRoomDiagnosticsRecorder.parseTerminationDetails(entries, terminatedAt: terminatedAt)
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
            log("WebPageProxy::processDidTerminate: (pid 123), reason=Crash", at: -15),
            log("NetworkProcessProxy::networkProcessDidClose", at: 2),
            log("WebProcessProxy::didReceiveInvalidMessage: SYNTHETIC_IPC_MESSAGE", category: "IPC"),
            log("invalidation reason: 0", at: -15, category: "ProcessSuspension"),
            log("invalidation reason: 99999999999999999999999999", category: "ProcessSuspension"),
            log("invalidation reason: -2", at: 1, category: "ProcessSuspension")
        ])
        XCTAssertEqual(state, MindRoomDiagnosticState(
            osLogStatus: .available, webkitTerminationReason: .requestedByNetworkProcess,
            gpuProcessExited: true, networkProcessExited: true, invalidMessage: true,
            rbsInvalidationReason: MindRoomDiagnosticsStore.maximumSafeInteger
        ))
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
            log("WebContent[123] phys_footprint_mb: 42", at: -5, category: "PerformanceLogging"),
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
    func testPendingReasonIsEnrichedInPlaceUsingBoundedOffMainRead() async throws {
        struct LogFailure: Error {}
        let webView = WKWebView(frame: .zero)
        let termination = terminatedAt
        let cases: [(MindRoomDiagnosticOSLogStatus, TimeInterval, TimeInterval)] = [
            (.empty, -20, -25), (.unavailable, -600, -600), (.available, -1_200, -600)
        ]
        for (status, launchOffset, sinceOffset) in cases {
            let store = MindRoomDiagnosticsStore(directoryURL: temporaryDirectory())
            let releaseReader = DispatchSemaphore(value: 0)
            var clock = termination.addingTimeInterval(launchOffset)
            let recorder = MindRoomDiagnosticsRecorder(store: store, webKitLogReader: { since in
                XCTAssertFalse(Thread.isMainThread)
                XCTAssertEqual(since, termination.addingTimeInterval(sinceOffset))
                guard releaseReader.wait(timeout: .now() + 2) == .success else {
                    XCTFail("Test did not observe the pending event")
                    throw LogFailure()
                }
                if status == .unavailable { throw LogFailure() }
                if status == .empty { return [] }
                return [(termination, "Process", "WebPageProxy::processDidTerminate: reason=Unresponsive")]
            }, now: { clock })
            defer {
                releaseReader.signal()
                withExtendedLifetime(recorder) {}
            }
            clock = termination
            recorder.recordMemoryWarning(application: .shared)
            recorder.recordTerminationReason(3, webView: webView)
            let pending = try XCTUnwrap(store.read().events.last)
            var expectedData = try XCTUnwrap(pending.data)
            XCTAssertEqual(pending.name, .webViewTerminationReason)
            XCTAssertEqual(expectedData.osLogStatus, .pending)
            XCTAssertEqual(expectedData.terminationReason, "crash")
            XCTAssertNotNil(expectedData.availableMemoryBytes)
            XCTAssertNotNil(expectedData.msSinceMemoryWarning)
            releaseReader.signal()

            let deadline = ContinuousClock.now + .seconds(2)
            while store.read().events.last?.data?.osLogStatus == .pending && ContinuousClock.now < deadline {
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            let events = store.read().events
            XCTAssertEqual(events.map(\.name), [.memoryWarning, .webViewTerminationReason])
            expectedData.osLogStatus = status
            expectedData.webkitTerminationReason = status == .available ? .unresponsive : nil
            XCTAssertEqual(events.last, MindRoomDiagnosticEvent(
                at: pending.at, monotonicMs: pending.monotonicMs, sequence: pending.sequence,
                sessionId: pending.sessionId, name: pending.name, data: expectedData
            ))
        }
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
            networkProcessExited: true, invalidMessage: true, rbsInvalidationReason: 0,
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
