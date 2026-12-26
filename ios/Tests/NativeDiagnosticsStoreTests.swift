import Capacitor
import CoreFoundation
import Foundation
import WebKit
import XCTest
@testable import RoutingHost

private final class LockedDiagnosticClocks {
    private let lock = NSLock()
    private var wallClockValue: Double
    private var monotonicValue: Double

    init(wallClock: Double, monotonic: Double) {
        wallClockValue = wallClock
        monotonicValue = monotonic
    }

    func set(wallClock: Double, monotonic: Double) {
        lock.lock()
        wallClockValue = wallClock
        monotonicValue = monotonic
        lock.unlock()
    }

    func wallClock() -> Double {
        lock.lock()
        defer { lock.unlock() }
        return wallClockValue
    }

    func monotonic() -> Double {
        lock.lock()
        defer { lock.unlock() }
        return monotonicValue
    }
}

private final class BlockingAtomicWriter {
    private let lock = NSLock()
    private var writeCount = 0
    let blocked = DispatchSemaphore(value: 0)
    let release = DispatchSemaphore(value: 0)

    func write(_ data: Data, to url: URL) throws {
        try MindRoomDiagnosticsStore.defaultAtomicWrite(data, url)
        lock.lock()
        writeCount += 1
        let shouldBlock = writeCount == 1
        lock.unlock()
        if shouldBlock {
            blocked.signal()
            _ = release.wait(timeout: .now() + 5)
        }
    }
}

private final class BlockingDirectoryFileManager: FileManager {
    let started = DispatchSemaphore(value: 0)
    let release = DispatchSemaphore(value: 0)
    let finished = DispatchSemaphore(value: 0)

    override func createDirectory(
        at url: URL,
        withIntermediateDirectories createIntermediates: Bool,
        attributes: [FileAttributeKey: Any]? = nil
    ) throws {
        started.signal()
        defer { finished.signal() }
        guard release.wait(timeout: .now() + 5) == .success else {
            throw CocoaError(.fileWriteUnknown)
        }
        try super.createDirectory(
            at: url,
            withIntermediateDirectories: createIntermediates,
            attributes: attributes
        )
    }
}

final class NativeDiagnosticsStoreTests: XCTestCase {
    private let firstSession = UUID(uuidString: "11111111-1111-4111-8111-111111111111")!
    private let secondSession = UUID(uuidString: "22222222-2222-4222-8222-222222222222")!
    private var temporaryDirectories: [URL] = []

    override func tearDownWithError() throws {
        for directory in temporaryDirectories {
            try? FileManager.default.removeItem(at: directory)
        }
        temporaryDirectories = []
        try super.tearDownWithError()
    }

    private func temporaryDirectory() throws -> URL {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("mindroom-native-diagnostics-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        temporaryDirectories.append(directory)
        return directory
    }

    private func makeStore(
        directory: URL,
        sessionId: UUID,
        atomicWrite: @escaping MindRoomDiagnosticsStore.AtomicWrite = MindRoomDiagnosticsStore.defaultAtomicWrite
    ) -> MindRoomDiagnosticsStore {
        var wallClockMilliseconds = 1_750_000_000_000.0
        var monotonicMilliseconds = 10_000.0
        return MindRoomDiagnosticsStore(
            directoryURL: directory,
            currentSessionId: sessionId,
            wallClockMilliseconds: {
                wallClockMilliseconds += 1
                return wallClockMilliseconds
            },
            monotonicMilliseconds: {
                monotonicMilliseconds += 1
                return monotonicMilliseconds
            },
            atomicWrite: atomicWrite
        )
    }

    func testRetainsNewest128EventsAndCountsDroppedEvents() throws {
        let store = makeStore(directory: try temporaryDirectory(), sessionId: firstSession)
        let maximalState = MindRoomDiagnosticState(
            applicationState: Int.max,
            sceneState: Int.min,
            loading: true,
            progress: Double.greatestFiniteMagnitude,
            attached: true,
            hidden: true,
            opaque: true,
            transparent: true,
            emptyBounds: true,
            errorDomain: .other,
            errorCode: Int.min
        )

        for _ in 0..<130 {
            store.record(name: .memoryWarning, data: maximalState)
        }
        let snapshot = store.read()

        XCTAssertEqual(snapshot.status, .available)
        XCTAssertEqual(snapshot.events.count, 128)
        XCTAssertEqual(snapshot.events.first?.sequence, 3)
        XCTAssertEqual(snapshot.events.last?.sequence, 130)
        XCTAssertEqual(snapshot.droppedEventCount, 2)
        XCTAssertLessThanOrEqual(try JSONEncoder().encode(snapshot).count, MindRoomDiagnosticsStore.maximumHistoryBytes)
    }

    @MainActor
    func testOnlyEligibleResourceSamplesPostWebKitStatistics() async throws {
        let store = makeStore(directory: try temporaryDirectory(), sessionId: firstSession)
        let recorder = MindRoomDiagnosticsRecorder(store: store)
        let webView = WKWebView()
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        let name = CFNotificationName("com.apple.WebKit.logMemStats" as CFString)
        func observe(_ check: XCTestExpectation, during exercise: () -> Void) async {
            let context = Unmanaged.passUnretained(check).toOpaque()
            CFNotificationCenterAddObserver(center, context, { _, context, _, _, _ in
                if let context { Unmanaged<XCTestExpectation>.fromOpaque(context).takeUnretainedValue().fulfill() }
            }, name.rawValue, nil, .deliverImmediately)
            defer { CFNotificationCenterRemoveObserver(center, context, name, nil) }
            exercise()
            await fulfillment(of: [check], timeout: check.isInverted ? 0.4 : 3)
        }
        func sample(_ reason: String) -> [String: Any] { ["reason": reason, "gauges": ["dom_nodes": 1]] }
        await observe(expectation(description: "Start posts a WebKit statistics request")) {
            XCTAssertTrue(recorder.recordResourceSample(sample("start"), from: webView))
        }
        let extra = expectation(description: "Immediate interval and hidden do not post")
        extra.isInverted = true
        await observe(extra) {
            XCTAssertTrue(recorder.recordResourceSample(sample("interval"), from: webView))
            // Seed a valid hidden sample without starting the recorder's throttle.
            let unthrottled = MindRoomDiagnosticsRecorder(store: store)
            XCTAssertTrue(unthrottled.resourceHistory.recordSample(sample("start"), from: webView))
            XCTAssertTrue(unthrottled.recordResourceSample(sample("hidden"), from: webView))
        }
    }

    // The rollback reader ignores additive fields, but rejects empty resources and unknown v1 gauges.
    @MainActor
    func testJournalResourceEvidenceRemainsReadableAfterRollback() throws {
        struct LegacyJournal: Decodable {
            struct Event: Decodable {
                struct State: Decodable {
                    struct Resources: Decodable {
                        struct Sample: Decodable { let gauges: [String: Int] }
                        struct Pressure: Decodable { let level: String }
                        let samples: [Sample]
                        let hostPressure: [Pressure]
                    }
                    let preExitResources: Resources?
                }
                let name: String
                let data: State?
            }
            let events: [Event]
        }
        let directory = try temporaryDirectory()
        let store = makeStore(directory: directory, sessionId: firstSession)
        store.record(name: .webViewTerminated, data: .init(preExitResources: .init(samples: [
            .init(ageMs: 100, reason: .start, gauges: ["dom_nodes": 12])
        ], hostPressure: [])))
        let webView = WKWebView()
        let history = MindRoomDiagnosticsResourceHistory()
        let start: [String: Any] = ["reason": "start", "gauges": ["dom_nodes": 14, "threads": 7]]
        XCTAssertTrue(history.recordSample(start, from: webView))
        let mixed = history.freeze(for: webView)
        XCTAssertNotNil(mixed.activity)
        store.record(name: .webViewTerminated, data: .init(preExitResources: mixed.resources, preExitActivity: mixed.activity))

        XCTAssertTrue(history.recordSample(start, from: webView))
        history.clearSamples(keepRecording: true)
        XCTAssertTrue(history.recordMilestone(["open": 1, "phase": "thread.open.start"], from: webView))
        let milestonesOnly = history.freeze(for: webView)
        XCTAssertNotNil(milestonesOnly.activity)
        store.record(name: .webViewTerminated, data: .init(
            preExitResources: milestonesOnly.resources, preExitActivity: milestonesOnly.activity
        ))
        _ = store.read()

        let bytes = try Data(contentsOf: directory.appendingPathComponent("history-v1.json"))
        let restored = try JSONDecoder().decode(LegacyJournal.self, from: bytes)
        XCTAssertEqual(restored.events.map(\.name), Array(repeating: "webview.terminated", count: 3))
        XCTAssertEqual(restored.events[0].data?.preExitResources?.samples.first?.gauges, ["dom_nodes": 12])
        XCTAssertEqual(restored.events[1].data?.preExitResources?.samples.first?.gauges, ["dom_nodes": 14])
        XCTAssertNil(restored.events[2].data?.preExitResources)
    }

    private func exitTrails(
        ageMs: Int, gauge: Int, open: Int, counts: (Int, Int, Int, Int) = (24, 24, 7, 32)
    ) -> (MindRoomPreExitResources, MindRoomPreExitActivity) {
        func sample(_ names: Set<String>) -> MindRoomPreExitResources.Sample {
            .init(ageMs: ageMs, reason: .pluginPanelClose,
                  gauges: Dictionary(uniqueKeysWithValues: names.map { ($0, gauge) }))
        }
        return (
            .init(samples: Array(repeating: sample(MindRoomPreExitResources.gaugeNames), count: counts.0),
                  hostPressure: Array(repeating: .init(ageMs: ageMs, level: .critical), count: 16)),
            .init(samples: Array(repeating: sample(MindRoomPreExitActivity.gaugeNames), count: counts.1),
                  checkpoints: Array(repeating: sample(MindRoomPreExitActivity.allGaugeNames), count: counts.2),
                  milestones: Array(repeating: .init(ageMs: ageMs, phase: .reconciled, open: open, count: gauge), count: counts.3))
        )
    }

    func testCombinedMaximumExitEvidenceFitsAndSurvivesJournalEviction() throws {
        let directory = try temporaryDirectory()
        let store = makeStore(directory: directory, sessionId: firstSession)
        let maxInteger = MindRoomDiagnosticsStore.maximumSafeInteger
        let (resources, activity) = exitTrails(ageMs: maxInteger, gauge: MindRoomPreExitResources.gaugeRange.upperBound,
                                               open: maxInteger)
        let trend = MindRoomWebKitMemory(readings: Array(repeating: .init(ageMs: 600_000, source: .performance,
            metrics: Dictionary(uniqueKeysWithValues: MindRoomWebKitMemory.metricNames.map { ($0, maxInteger) })), count: 23),
            omittedCount: maxInteger)
        for _ in 0..<5 {
            store.record(name: .webViewTerminationReason, data: .init(osLogStatus: .available, webContentMemory: trend))
            store.record(name: .webViewTerminated, data: .init(preExitResources: resources, preExitActivity: activity))
        }
        _ = store.read() // Wait for the queued writes before inspecting disk.
        let journal = try Data(contentsOf: directory.appendingPathComponent("history-v1.json"))
        XCTAssertLessThanOrEqual(journal.count, MindRoomDiagnosticsStore.maximumHistoryBytes)
        let restored = makeStore(directory: directory, sessionId: secondSession).read()
        XCTAssertEqual(restored.status, .available)
        XCTAssertGreaterThan(restored.droppedEventCount, 0)
        XCTAssertEqual(restored.events.last?.data?.preExitResources, resources)
        XCTAssertEqual(restored.events.last?.data?.preExitActivity, activity)
        XCTAssertEqual(restored.events.dropLast().last?.data?.webContentMemory, trend)
    }

    func testThreeCrashesWithDebugBreakdownsSurviveSaveAndReload() throws {
        let directory = try temporaryDirectory()
        let store = makeStore(directory: directory, sessionId: firstSession)
        let (resources, activity) = exitTrails(ageMs: 600_000, gauge: 1_234, open: 50, counts: (20, 18, 5, 20))
        let metrics = ["phys_footprint_mb": 1_600, "javascript_gc_heap_size_mb": 510,
                       "javascript_gc_heap_capacity_mb": 680, "javascript_gc_object_count": 1_200_000,
                       "javascript_gc_protected_object_count": 700, "javascript_gc_protected_global_object_count": 5,
                       "document_count": 12, "compressed_mb": 30, "dirty_bmalloc_mb": 800, "dirty_gigacage_mb": 50,
                       "dirty_isoheap_mb": 18, "dirty_jsc_jit_mb": 2]
        let regular: [MindRoomWebKitMemory.Reading] = (0..<13).map {
            .init(ageMs: 600_000 - $0 * 40_000, source: $0 < 3 ? .warning : .current,
                  metrics: $0 < 3 ? metrics : ["phys_footprint_mb": 1_600])
        }
        let debug: [MindRoomWebKitMemory.Reading] = (0..<10).map {
            .init(ageMs: 590_000 - $0 * 60_000, source: .debug, metrics: metrics)
        }
        let trend = MindRoomWebKitMemory(readings: (regular + debug).sorted { $0.ageMs > $1.ageMs }, omittedCount: 0)
        for _ in 0..<3 {
            store.record(name: .webViewTerminationReason, data: .init(osLogStatus: .available, webContentMemory: trend))
            store.record(name: .webViewTerminated, data: .init(preExitResources: resources, preExitActivity: activity))
        }
        _ = store.read()
        let restored = makeStore(directory: directory, sessionId: secondSession).read()
        XCTAssertEqual(restored.status, .available)
        XCTAssertEqual(restored.droppedEventCount, 0)
        XCTAssertEqual(restored.events.map(\.sequence), Array(1...6))
        XCTAssertEqual(restored.events.filter { $0.data?.webContentMemory == trend }.count, 3)
        XCTAssertEqual(restored.events.filter { $0.data?.preExitResources == resources && $0.data?.preExitActivity == activity }.count, 3)
    }

    func testReinstantiationLoadsPersistedEventsAndStartsANewSessionSequence() throws {
        let directory = try temporaryDirectory()
        let firstStore = makeStore(directory: directory, sessionId: firstSession)
        firstStore.record(name: .appLaunch)
        firstStore.record(name: .sceneBackground)
        XCTAssertEqual(firstStore.read().events.count, 2, "read must wait for prior writes")

        let secondStore = makeStore(directory: directory, sessionId: secondSession)
        secondStore.record(name: .appLaunch)
        let snapshot = secondStore.read()

        XCTAssertEqual(snapshot.status, .available)
        XCTAssertEqual(snapshot.currentSessionId, secondSession)
        XCTAssertEqual(snapshot.events.map(\.sessionId), [firstSession, firstSession, secondSession])
        XCTAssertEqual(snapshot.events.map(\.sequence), [1, 2, 1])
    }

    func testMonotonicTimeIsRelativeToEachDiagnosticSession() throws {
        let directory = try temporaryDirectory()
        let clocks = LockedDiagnosticClocks(wallClock: 1_750_000_000_000, monotonic: 9_876_543)
        let firstStore = MindRoomDiagnosticsStore(
            directoryURL: directory,
            currentSessionId: firstSession,
            wallClockMilliseconds: clocks.wallClock,
            monotonicMilliseconds: clocks.monotonic
        )

        clocks.set(wallClock: 1_750_000_000_250, monotonic: 9_876_793)
        firstStore.record(name: .appLaunch)
        let firstSnapshot = firstStore.read()
        XCTAssertEqual(firstSnapshot.events.first?.at, 1_750_000_000_250)
        XCTAssertEqual(firstSnapshot.events.first?.monotonicMs, 250)
        let historyFile = try XCTUnwrap(
            FileManager.default.enumerator(at: directory, includingPropertiesForKeys: nil)?
                .compactMap { $0 as? URL }
                .first { $0.pathExtension == "json" }
        )
        let persistedHistory = String(decoding: try Data(contentsOf: historyFile), as: UTF8.self)
        XCTAssertFalse(persistedHistory.contains("9876543"), "The raw boot-time baseline must remain in memory")

        clocks.set(wallClock: 1_750_000_001_000, monotonic: 5_000_000)
        let secondStore = MindRoomDiagnosticsStore(
            directoryURL: directory,
            currentSessionId: secondSession,
            wallClockMilliseconds: clocks.wallClock,
            monotonicMilliseconds: clocks.monotonic
        )
        clocks.set(wallClock: 1_750_000_001_025, monotonic: 5_000_025)
        secondStore.record(name: .appLaunch)
        let secondSnapshot = secondStore.read()

        XCTAssertEqual(secondSnapshot.events.map(\.sessionId), [firstSession, secondSession])
        XCTAssertEqual(secondSnapshot.events.map(\.monotonicMs), [250, 25])
        XCTAssertEqual(secondSnapshot.events.map(\.at), [1_750_000_000_250, 1_750_000_001_025])
    }

    func testEventClocksAreCapturedBeforeAnEarlierWriteBacklogClears() throws {
        let clocks = LockedDiagnosticClocks(wallClock: 100, monotonic: 10)
        let writer = BlockingAtomicWriter()
        let store = MindRoomDiagnosticsStore(
            directoryURL: try temporaryDirectory(),
            currentSessionId: firstSession,
            wallClockMilliseconds: clocks.wallClock,
            monotonicMilliseconds: clocks.monotonic,
            atomicWrite: writer.write
        )
        defer { writer.release.signal() }

        store.record(name: .appLaunch)
        XCTAssertEqual(writer.blocked.wait(timeout: .now() + 2), .success)
        clocks.set(wallClock: 200, monotonic: 20)
        store.record(name: .sceneForeground)
        clocks.set(wallClock: 300, monotonic: 30)
        writer.release.signal()

        let foreground = try XCTUnwrap(store.read().events.last)
        XCTAssertEqual(foreground.name, .sceneForeground)
        XCTAssertEqual(foreground.at, 200, "A queued event must retain its occurrence wall clock")
        XCTAssertEqual(foreground.monotonicMs, 10, "A queued event must retain its occurrence interval")
    }

    func testInitializationReturnsWhileDirectoryIOIsBlocked() throws {
        let fileManager = BlockingDirectoryFileManager()
        let initializerReturned = DispatchSemaphore(value: 0)
        let directory = try temporaryDirectory()

        DispatchQueue(label: "chat.mindroom.native-diagnostics-init-test").async {
            _ = MindRoomDiagnosticsStore(directoryURL: directory, fileManager: fileManager)
            initializerReturned.signal()
        }

        XCTAssertEqual(fileManager.started.wait(timeout: .now() + 2), .success)
        let returnedBeforeIOReleased = initializerReturned.wait(timeout: .now() + 1)
        XCTAssertEqual(returnedBeforeIOReleased, .success, "Diagnostics initialization must not block its caller on file I/O")
        fileManager.release.signal()
        if returnedBeforeIOReleased == .timedOut {
            XCTAssertEqual(initializerReturned.wait(timeout: .now() + 2), .success)
        }
        XCTAssertEqual(fileManager.finished.wait(timeout: .now() + 2), .success)
    }

    func testPluginReadDoesNotOccupyCallingSerialQueueWhilePersistenceIsBlocked() throws {
        let writer = BlockingAtomicWriter()
        let store = makeStore(
            directory: try temporaryDirectory(),
            sessionId: firstSession,
            atomicWrite: writer.write
        )
        let plugin = MindRoomDiagnosticsPlugin(recorder: MindRoomDiagnosticsRecorder(store: store))
        let resolved = DispatchSemaphore(value: 0)
        let rejected = DispatchSemaphore(value: 0)
        let followingBridgeTask = DispatchSemaphore(value: 0)
        let call = try XCTUnwrap(
            CAPPluginCall(
                callbackId: "native-diagnostics-read-test",
                methodName: "read",
                options: [:],
                success: { _, _ in resolved.signal() },
                error: { _ in rejected.signal() }
            )
        )
        let simulatedBridgeQueue = DispatchQueue(label: "chat.mindroom.native-diagnostics-bridge-test")
        defer { writer.release.signal() }

        store.record(name: .appLaunch)
        XCTAssertEqual(writer.blocked.wait(timeout: .now() + 2), .success)
        simulatedBridgeQueue.async { plugin.read(call) }
        simulatedBridgeQueue.async { followingBridgeTask.signal() }

        XCTAssertEqual(
            followingBridgeTask.wait(timeout: .now() + 1),
            .success,
            "A pending persistence barrier must not occupy Capacitor's serial bridge queue"
        )
        writer.release.signal()
        XCTAssertEqual(resolved.wait(timeout: .now() + 2), .success)
        XCTAssertEqual(rejected.wait(timeout: .now()), .timedOut)
    }

    @MainActor
    func testReadCompletesIfRecorderIsReleasedBeforeEnrichmentCanBeScheduled() async throws {
        let writer = BlockingAtomicWriter()
        let store = makeStore(directory: try temporaryDirectory(), sessionId: firstSession, atomicWrite: writer.write)
        var recorder: MindRoomDiagnosticsRecorder? = MindRoomDiagnosticsRecorder(store: store, webKitLogReader: { _ in
            XCTFail("The released recorder must not read OSLog")
            return []
        }, enrichmentDelay: 0, readWaitTimeout: 1.5)
        weak var releasedRecorder = recorder
        defer { writer.release.signal() }

        store.record(name: .appLaunch)
        XCTAssertEqual(writer.blocked.wait(timeout: .now() + 1), .success)
        recorder?.recordTerminationReason(0, webView: WKWebView(frame: .zero))
        let read = expectation(description: "Read completes before the recorder timeout even without an enrichment")
        recorder?.read { snapshot in
            XCTAssertEqual(snapshot.events.map(\.name), [.appLaunch, .webViewTerminationReason])
            XCTAssertEqual(snapshot.events.last?.data?.osLogStatus, .pending)
            read.fulfill()
        }
        recorder = nil
        XCTAssertNil(releasedRecorder)
        writer.release.signal()
        await fulfillment(of: [read], timeout: 1)
    }

    func testCorruptHistoryIsReportedWithoutExportingUntrustedBytes() throws {
        let directory = try temporaryDirectory()
        let firstStore = makeStore(directory: directory, sessionId: firstSession)
        firstStore.record(name: .appLaunch)
        _ = firstStore.read()
        let historyFile = try XCTUnwrap(
            FileManager.default.enumerator(at: directory, includingPropertiesForKeys: nil)?
                .compactMap { $0 as? URL }
                .first { $0.pathExtension == "json" }
        )
        try Data("{\"secret\":\"private-room-token\"".utf8).write(to: historyFile)

        let store = makeStore(directory: directory, sessionId: secondSession)
        let snapshot = store.read()
        let exported = String(decoding: try JSONEncoder().encode(snapshot), as: UTF8.self)

        XCTAssertEqual(snapshot.status, .corrupt)
        XCTAssertEqual(snapshot.currentSessionId, secondSession)
        XCTAssertTrue(snapshot.events.isEmpty)
        XCTAssertFalse(exported.contains("private-room-token"))
    }

    func testFailedAtomicWriteIsReportedWhileKeepingSanitizedMemoryEvidence() throws {
        struct WriteFailure: Error {}
        let store = makeStore(
            directory: try temporaryDirectory(),
            sessionId: firstSession,
            atomicWrite: { _, _ in throw WriteFailure() }
        )

        store.record(name: .sceneInactive)
        let snapshot = store.read()

        XCTAssertEqual(snapshot.status, .unavailable)
        XCTAssertEqual(snapshot.events.map(\.name), [.sceneInactive])
    }

    @MainActor
    func testExplicitResourceClearRejectsFailedWriteAndRetriesAcrossSessions() async throws {
        let directory = try temporaryDirectory()
        let sample = MindRoomPreExitResources.Sample(ageMs: 10, reason: .hidden, gauges: ["dom_nodes": 12])
        let first = makeStore(directory: directory, sessionId: firstSession)
        first.record(name: .webViewTerminated, data: .init(preExitActivity: .init(samples: [], checkpoints: [],
            milestones: [.init(ageMs: 10, phase: .start, open: 1, count: nil)])))
        _ = first.read()

        var writes = 0
        let store = makeStore(directory: directory, sessionId: secondSession, atomicWrite: { data, url in
            writes += 1
            if writes == 3 { throw CocoaError(.fileWriteUnknown) }
            try MindRoomDiagnosticsStore.defaultAtomicWrite(data, url)
        })
        let pressure = MindRoomPreExitResources.Pressure(ageMs: 11, level: .critical)
        store.record(name: .webViewTerminated, data: .init(
            loading: true,
            preExitResources: .init(samples: [sample], hostPressure: [pressure]),
            preExitActivity: .init(samples: [], checkpoints: [sample], milestones: [])
        ))
        store.record(name: .webViewTerminationReason, data: .init(osLogStatus: .available, webContentFootprintMb: 128))
        let original = store.read()

        let plugin = MindRoomDiagnosticsPlugin(recorder: MindRoomDiagnosticsRecorder(store: store))
        func clear(expectSuccess: Bool) async throws {
            let done = expectation(description: "Clear finishes")
            let call = try XCTUnwrap(CAPPluginCall(
                callbackId: "native-diagnostics-clear-test", methodName: "clearResourceSamples",
                options: ["includeArchived": true],
                success: { _, _ in
                    XCTAssertTrue(expectSuccess)
                    done.fulfill()
                },
                error: { _ in
                    XCTAssertFalse(expectSuccess)
                    done.fulfill()
                }
            ))
            plugin.clearResourceSamples(call)
            await fulfillment(of: [done], timeout: 3)
        }

        try await clear(expectSuccess: false)
        XCTAssertEqual(makeStore(directory: directory, sessionId: secondSession).read().events, original.events)
        try await clear(expectSuccess: true)
        let saved = makeStore(directory: directory, sessionId: secondSession).read()
        XCTAssertEqual(saved.events.map(\.name), original.events.map(\.name))
        XCTAssertEqual(saved.events.map(\.sessionId), [firstSession, secondSession, secondSession])
        XCTAssertNil(saved.events.first?.data)
        XCTAssertEqual(saved.events.dropFirst().first?.data, .init(
            loading: true, preExitResources: .init(samples: [], hostPressure: [pressure])
        ))
        XCTAssertEqual(saved.events.last, original.events.last)
        XCTAssertEqual(saved.events, store.read().events)
    }

    func testUnknownPersistedFieldsAreStrippedBeforeExport() throws {
        let directory = try temporaryDirectory()
        let firstStore = makeStore(directory: directory, sessionId: firstSession)
        firstStore.record(name: .navigationFailed, data: MindRoomDiagnosticState(errorCode: 404))
        _ = firstStore.read()
        let historyFile = try XCTUnwrap(
            FileManager.default.enumerator(at: directory, includingPropertiesForKeys: nil)?
                .compactMap { $0 as? URL }
                .first { $0.pathExtension == "json" }
        )
        var history = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(contentsOf: historyFile)) as? [String: Any]
        )
        var events = try XCTUnwrap(history["events"] as? [[String: Any]])
        events[0]["url"] = "capacitor://localhost/private-room?token=private-query"
        events[0]["errorDescription"] = "private-navigation-description"
        history["events"] = events
        history["futureSecretField"] = "private-cross-version-value"
        try JSONSerialization.data(withJSONObject: history).write(to: historyFile, options: .atomic)

        let snapshot = makeStore(directory: directory, sessionId: secondSession).read()
        let exported = String(decoding: try JSONEncoder().encode(snapshot), as: UTF8.self)

        XCTAssertEqual(snapshot.status, .available)
        XCTAssertEqual(snapshot.events.first?.data?.errorCode, 404)
        XCTAssertFalse(exported.contains("private"))
        XCTAssertFalse(exported.contains("capacitor://"))
    }

    func testErrorStateKeepsOnlyAllowlistedDomainAndNumericCode() throws {
        let secret = "private-room-and-query-token"
        let error = NSError(
            domain: NSURLErrorDomain,
            code: NSURLErrorCannotFindHost,
            userInfo: [
                NSURLErrorKey: URL(string: "capacitor://localhost/\(secret)?token=\(secret)")!,
                NSLocalizedDescriptionKey: "Failed to load \(secret)"
            ]
        )
        let store = makeStore(directory: try temporaryDirectory(), sessionId: firstSession)

        store.record(name: .navigationProvisionalFailed, data: MindRoomDiagnosticState(error: error))
        let snapshot = store.read()
        let exported = String(decoding: try JSONEncoder().encode(snapshot), as: UTF8.self)

        XCTAssertEqual(snapshot.events.first?.data?.errorDomain, .url)
        XCTAssertEqual(snapshot.events.first?.data?.errorCode, NSURLErrorCannotFindHost)
        XCTAssertFalse(exported.contains(secret))
        XCTAssertFalse(exported.contains("capacitor://"))
        XCTAssertFalse(exported.contains("localizedDescription"))
    }

    func testTerminationReasonStateRoundTripsAndCountsAsNonEmpty() throws {
        XCTAssertTrue(MindRoomDiagnosticState().isEmpty)
        XCTAssertFalse(MindRoomDiagnosticState(terminationReason: "memory").isEmpty)
        XCTAssertFalse(MindRoomDiagnosticState(availableMemoryBytes: 1_024).isEmpty)
        XCTAssertFalse(MindRoomDiagnosticState(msSinceMemoryWarning: 50).isEmpty)

        let directory = try temporaryDirectory()
        let firstStore = makeStore(directory: directory, sessionId: firstSession)
        firstStore.record(
            name: .webViewTerminationReason,
            data: MindRoomDiagnosticState(
                terminationReason: "memory",
                availableMemoryBytes: 1_024,
                msSinceMemoryWarning: 50
            )
        )
        _ = firstStore.read()

        let snapshot = makeStore(directory: directory, sessionId: secondSession).read()
        let event = try XCTUnwrap(snapshot.events.first)
        XCTAssertEqual(event.name, .webViewTerminationReason)
        XCTAssertEqual(event.data?.terminationReason, "memory")
        XCTAssertEqual(event.data?.availableMemoryBytes, 1_024)
        XCTAssertEqual(event.data?.msSinceMemoryWarning, 50)
    }

    func testMalformedPersistedTerminationReasonIsRejectedAndValidationBoundsHold() throws {
        XCTAssertTrue(MindRoomDiagnosticState(terminationReason: "unknown(7)").isValid)
        XCTAssertTrue(MindRoomDiagnosticState(terminationReason: "unknown(-1)").isValid)
        XCTAssertFalse(MindRoomDiagnosticState(terminationReason: "secret-token").isValid)
        XCTAssertFalse(MindRoomDiagnosticState(terminationReason: "unknown(12345678901234567890)").isValid)
        XCTAssertFalse(MindRoomDiagnosticState(availableMemoryBytes: -1).isValid)
        XCTAssertFalse(MindRoomDiagnosticState(msSinceMemoryWarning: -1).isValid)

        let directory = try temporaryDirectory()
        let firstStore = makeStore(directory: directory, sessionId: firstSession)
        firstStore.record(
            name: .webViewTerminationReason,
            data: MindRoomDiagnosticState(terminationReason: "memory")
        )
        _ = firstStore.read()

        let historyFile = try XCTUnwrap(
            FileManager.default.enumerator(at: directory, includingPropertiesForKeys: nil)?
                .compactMap { $0 as? URL }
                .first { $0.pathExtension == "json" }
        )
        var history = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(contentsOf: historyFile)) as? [String: Any]
        )
        var events = try XCTUnwrap(history["events"] as? [[String: Any]])
        var data = try XCTUnwrap(events[0]["data"] as? [String: Any])
        data["terminationReason"] = "secret-token"
        events[0]["data"] = data
        history["events"] = events
        try JSONSerialization.data(withJSONObject: history).write(to: historyFile, options: .atomic)

        let reopenedStore = makeStore(directory: directory, sessionId: secondSession)
        let corruptSnapshot = reopenedStore.read()
        let corruptExport = String(decoding: try JSONEncoder().encode(corruptSnapshot), as: UTF8.self)

        XCTAssertEqual(corruptSnapshot.status, .corrupt)
        XCTAssertTrue(corruptSnapshot.events.isEmpty)
        XCTAssertFalse(corruptExport.contains("secret-token"))

        reopenedStore.record(name: .appLaunch)
        let afterLaunchSnapshot = reopenedStore.read()
        let afterLaunchExport = String(decoding: try JSONEncoder().encode(afterLaunchSnapshot), as: UTF8.self)

        XCTAssertEqual(afterLaunchSnapshot.events.map(\.name), [.appLaunch])
        XCTAssertFalse(afterLaunchExport.contains("secret-token"))
    }
}
