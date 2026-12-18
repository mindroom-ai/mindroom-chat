import Capacitor
import WebKit
import XCTest
@testable import RoutingHost

@MainActor
final class NativeResourceHistoryTests: XCTestCase {
    private func readExits(_ webView: WKWebView) async throws -> [[String: Any]] {
        let value = try await webView.callAsyncJavaScript("""
            const { events, currentSessionId } = await Capacitor.nativePromise('MindRoomDiagnostics', 'read', {});
            return events.filter(e => e.name === 'webview.terminated' && e.sessionId === currentSessionId);
            """, arguments: [:], in: nil, contentWorld: .page)
        return try XCTUnwrap(value as? [[String: Any]])
    }

    private func terminateAndWaitForReload(_ webView: WKWebView) async throws {
        let previous = try await webView.evaluateJavaScript("window.routingBootId") as? String
        let delegate = try XCTUnwrap(webView.navigationDelegate as? WebViewDelegationHandler)
        // Exercise the production callback and Capacitor reload without simulating jetsam.
        delegate.mindRoomWebView(webView, webContentProcessDidTerminateWithReason: 0)
        let deadline = Date().addingTimeInterval(15)
        while Date() < deadline {
            if !webView.isLoading,
               let boot = try? await webView.evaluateJavaScript("window.routingBootId") as? String,
               boot != previous { return }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        XCTFail("Capacitor must reload into a new JS document")
    }

    func testBridgeFreezesOnlyBoundedPreExitSamplesAndPreservesThemAfterReload() async throws {
        let (_, webView) = try await loadNativeTestFixture()
        let initialCount = try await readExits(webView).count
        let accepted = try await webView.callAsyncJavaScript("""
            const send = options => Capacitor.nativePromise('MindRoomDiagnostics', 'recordResourceSample', options);
            for (let i = 0; i < 28; ++i) {
              await send({ reason: 'interval', gauges: { sdk_non_live_events: i } });
            }
            const bad = [true, -1, 1.25, 1_000_000_001, 'synthetic', null].map(value =>
              ({ reason: 'hidden', gauges: { sdk_non_live_events: value } }));
            bad.push({ reason: 'hidden', gauges: { other: 1 } }, { reason: 'other', gauges: { dom_nodes: 2 } });
            const accepted = await Promise.all(bad.map(sample => send(sample).then(() => true, () => false)));
            return accepted.filter(Boolean).length;
            """, arguments: [:], in: nil, contentWorld: .page) as? Int
        XCTAssertEqual(accepted, 0)
        let activeExits = try await readExits(webView)
        XCTAssertEqual(activeExits.count, initialCount, "Live samples must not create journal events")

        MindRoomDiagnosticsRecorder.shared.resourceHistory.recordPressure(.warning)
        MindRoomDiagnosticsRecorder.shared.resourceHistory.recordPressure(.critical)
        try await terminateAndWaitForReload(webView)
        _ = try await webView.callAsyncJavaScript("""
            return await Capacitor.nativePromise('MindRoomDiagnostics', 'recordResourceSample', {
              reason: 'start', gauges: { sdk_non_live_events: 99 }
            });
            """, arguments: [:], in: nil, contentWorld: .page)
        let afterReload = try await readExits(webView)
        let exit = try XCTUnwrap(afterReload.last)
        XCTAssertEqual(afterReload.count, initialCount + 1)
        let data = try XCTUnwrap(exit["data"] as? [String: Any])
        let resources = try XCTUnwrap(data["preExitResources"] as? [String: Any])
        let samples = try XCTUnwrap(resources["samples"] as? [[String: Any]])
        XCTAssertEqual(samples.compactMap { ($0["gauges"] as? [String: Int])?["sdk_non_live_events"] }, Array(4..<28))
        let ages = samples.compactMap { $0["ageMs"] as? Int }
        XCTAssertEqual(ages.count, samples.count)
        XCTAssertEqual(ages, ages.sorted(by: >))
        XCTAssertGreaterThanOrEqual(ages.last ?? -1, 0)

        _ = try await webView.callAsyncJavaScript("""
            return await Capacitor.nativePromise('MindRoomDiagnostics', 'clearResourceSamples', {});
            """, arguments: [:], in: nil, contentWorld: .page)
        let afterReset = try await readExits(webView)
        XCTAssertEqual(afterReset as NSArray, afterReload as NSArray, "A live reset must not scrub the journal")
        let cleared = try await webView.callAsyncJavaScript("""
            const send = (method, options) => Capacitor.nativePromise('MindRoomDiagnostics', method, options);
            await send('recordResourceSample', { reason: 'interval', gauges: { sdk_non_live_events: 100 } });
            return (await send('clearResourceSamples', { includeArchived: true }))?.archivedCleared ?? false;
            """, arguments: [:], in: nil, contentWorld: .page)
        XCTAssertEqual(cleared as? Bool, true)
        let live = MindRoomDiagnosticsRecorder.shared.resourceHistory.freeze(for: webView)
        XCTAssertTrue((live?.samples ?? []).isEmpty, "Explicit Clear must discard the live trail too")

        let hostPressure = try XCTUnwrap(resources["hostPressure"] as? [[String: Any]])
        XCTAssertFalse(hostPressure.isEmpty)
        var expectedExit = exit
        var expectedData = data
        expectedData["preExitResources"] = ["samples": [], "hostPressure": hostPressure]
        expectedExit["data"] = expectedData
        let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("MindRoomDiagnostics", isDirectory: true)
        let reopened = MindRoomDiagnosticsStore(directoryURL: directory).read()
        XCTAssertEqual(reopened.status, .available)
        let saved = try XCTUnwrap(reopened.events.last {
            $0.sequence == exit["sequence"] as? Int && $0.sessionId.uuidString == exit["sessionId"] as? String
        })
        XCTAssertEqual(saved.data?.preExitResources?.samples, [])
        XCTAssertEqual(saved.data?.preExitResources?.hostPressure.map(\.level.rawValue),
                       hostPressure.compactMap { $0["level"] as? String })
        let afterClear = try await readExits(webView)
        XCTAssertEqual(afterClear.count, initialCount + 1, "Clear must work before another exit")
        XCTAssertEqual(try XCTUnwrap(afterClear.last) as NSDictionary, expectedExit as NSDictionary)
    }
}

final class NativeMemoryPressureTests: XCTestCase {
    func testOnlyObservedHostPressureTransitionsAreFrozenEvenWithNoJSSamples() throws {
        var uptime: TimeInterval = 1
        let history = MindRoomDiagnosticsResourceHistory(uptime: { uptime })
        history.recordPressure(.normal)
        XCTAssertNil(history.freeze(for: nil), "Do not invent an initial normal level")

        history.recordPressure(.warning)
        uptime = 2
        history.recordPressure(.warning)
        history.recordPressure([.warning, .critical])
        uptime = 3
        history.recordPressure(.normal)
        uptime = 4
        let trail = try XCTUnwrap(history.freeze(for: nil))
        XCTAssertTrue(trail.samples.isEmpty)
        XCTAssertEqual(trail.hostPressure.map(\.level), [.warning, .critical, .normal])
        XCTAssertEqual(trail.hostPressure.map(\.ageMs), [3_000, 2_000, 1_000])
        XCTAssertTrue(trail.isValid)
        XCTAssertNil(history.freeze(for: nil))
    }
}
