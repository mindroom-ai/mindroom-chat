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
            await send({ reason: 'start', gauges: { sdk_non_live_events: 0, threads: 0 } });
            const mark = options => Capacitor.nativePromise('MindRoomDiagnostics', 'recordThreadMilestone', options);
            const db = await new Promise((resolve, reject) => {
              const opening = indexedDB.open('invented-trace');
              opening.onsuccess = () => resolve(opening.result);
              opening.onerror = () => reject(opening.error);
            });
            db.close();
            try { db.transaction('events', 'readwrite'); throw new Error('Expected a failed write'); }
            catch (error) { if (error.name !== 'InvalidStateError') throw error; }
            for (let open = 1; open <= 20; ++open) {
              await mark({ open, phase: 'thread.open.start' });
              await mark(open === 20
                ? { open, phase: 'thread.open.error' }
                : { open, phase: 'thread.viewport.reveal', count: open * 2 });
            }
            for (let i = 0; i < 28; ++i) {
              await send({ reason: 'interval', gauges: { sdk_non_live_events: i, threads: i * 2 } });
            }
            const bad = [true, -1, 1.25, 1_000_000_001, 'synthetic', null].map(value =>
              ({ reason: 'hidden', gauges: { sdk_non_live_events: value } }));
            bad.push({ reason: 'hidden', gauges: { other: 1 } }, { reason: 'other', gauges: { dom_nodes: 2 } });
            const accepted = await Promise.all(bad.map(sample => send(sample).then(() => true, () => false)));
            const invalidMilestones = await Promise.all([
              { open: 1, phase: 'invented' },
              { open: 1, phase: 'thread.render', count: true },
              { open: 1, phase: 'thread.render', id: 'invented' },
              { open: 0, phase: 'thread.open.start' }
            ].map(options => mark(options).then(() => true, () => false)));
            return [...accepted, ...invalidMilestones].filter(Boolean).length;
            """, arguments: [:], in: nil, contentWorld: .page) as? Int
        XCTAssertEqual(accepted, 0)
        let activeExits = try await readExits(webView)
        XCTAssertEqual(activeExits.count, initialCount, "Live samples must not create journal events")

        MindRoomDiagnosticsRecorder.shared.resourceHistory.recordPressure(.warning)
        MindRoomDiagnosticsRecorder.shared.resourceHistory.recordPressure(.critical)
        try await terminateAndWaitForReload(webView)
        _ = try await webView.callAsyncJavaScript("""
            const send = (method, options) => Capacitor.nativePromise('MindRoomDiagnostics', method, options);
            const stale = await send('recordThreadMilestone', { open: 20, phase: 'thread.open.error' })
              .then(() => true, () => false);
            if (stale) throw new Error('Late old-page phase was accepted after reload');
            return await send('recordResourceSample', { reason: 'start', gauges: { sdk_non_live_events: 99 } });
            """, arguments: [:], in: nil, contentWorld: .page)
        let afterReload = try await readExits(webView)
        let exit = try XCTUnwrap(afterReload.last)
        XCTAssertEqual(afterReload.count, initialCount + 1)
        let data = try XCTUnwrap(exit["data"] as? [String: Any])
        let resources = try XCTUnwrap(data["preExitResources"] as? [String: Any])
        let samples = try XCTUnwrap(resources["samples"] as? [[String: Any]])
        XCTAssertEqual(samples.compactMap { ($0["gauges"] as? [String: Int])?["sdk_non_live_events"] }, Array(4..<28))
        XCTAssertTrue(samples.allSatisfy { ($0["gauges"] as? [String: Int])?["threads"] == nil })
        let activity = try XCTUnwrap(data["preExitActivity"] as? [String: Any])
        let extended = try XCTUnwrap(activity["samples"] as? [[String: Any]])
        XCTAssertEqual(extended.compactMap { ($0["gauges"] as? [String: Int])?["threads"] }, (4..<28).map { $0 * 2 })
        let checkpoints = try XCTUnwrap(activity["checkpoints"] as? [[String: Any]])
        XCTAssertEqual(checkpoints.first?["reason"] as? String, "start")
        let milestones = try XCTUnwrap(activity["milestones"] as? [[String: Any]])
        XCTAssertEqual(milestones.count, 32)
        XCTAssertEqual(milestones.first?["open"] as? Int, 5)
        XCTAssertEqual(milestones.dropLast(2).last?["count"] as? Int, 38)
        XCTAssertEqual(milestones.last?["phase"] as? String, "thread.open.error")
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
            await send('recordResourceSample', { reason: 'start', gauges: { sdk_non_live_events: 100 } });
            return (await send('clearResourceSamples', { includeArchived: true }))?.archivedCleared ?? false;
            """, arguments: [:], in: nil, contentWorld: .page)
        XCTAssertEqual(cleared as? Bool, true)
        let live = MindRoomDiagnosticsRecorder.shared.resourceHistory.freeze(for: webView)
        XCTAssertNil(live.activity, "Explicit Clear must discard the live activity too")
        XCTAssertTrue(live.resources?.samples.isEmpty ?? true)

        let hostPressure = try XCTUnwrap(resources["hostPressure"] as? [[String: Any]])
        XCTAssertFalse(hostPressure.isEmpty)
        var expectedExit = exit
        var expectedData = data
        expectedData.removeValue(forKey: "preExitActivity")
        expectedData["preExitResources"] = ["samples": [], "hostPressure": hostPressure]
        expectedExit["data"] = expectedData
        let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("MindRoomDiagnostics", isDirectory: true)
        let reopened = MindRoomDiagnosticsStore(directoryURL: directory).read()
        XCTAssertEqual(reopened.status, .available)
        let saved = try XCTUnwrap(reopened.events.last {
            $0.sequence == exit["sequence"] as? Int && $0.sessionId.uuidString == exit["sessionId"] as? String
        })
        XCTAssertNil(saved.data?.preExitActivity)
        XCTAssertEqual(saved.data?.preExitResources?.samples.count, 0)
        XCTAssertEqual(saved.data?.preExitResources?.hostPressure.map(\.level.rawValue),
                       hostPressure.compactMap { $0["level"] as? String })
        let afterClear = try await readExits(webView)
        XCTAssertEqual(afterClear.count, initialCount + 1, "Clear must work before another exit")
        XCTAssertEqual(try XCTUnwrap(afterClear.last) as NSDictionary, expectedExit as NSDictionary)
    }

    func testFailedProvisionalNavigationPreservesCaptureInTheSurvivingDocument() async throws {
        let (_, webView) = try await loadNativeTestFixture()
        let delegate = try XCTUnwrap(webView.navigationDelegate as? WebViewDelegationHandler)
        _ = try await webView.callAsyncJavaScript("""
            return await Capacitor.nativePromise('MindRoomDiagnostics', 'recordResourceSample', {
              reason: 'start', gauges: { dom_nodes: 12 }
            });
            """, arguments: [:], in: nil, contentWorld: .page)

        // Drive the real delegate and notifications without network requests or replacing the fixture document.
        delegate.webView(webView, didStartProvisionalNavigation: nil)
        delegate.webView(webView, didFailProvisionalNavigation: nil, withError: URLError(.notConnectedToInternet))
        _ = try await webView.callAsyncJavaScript("""
            const send = (method, options) => Capacitor.nativePromise('MindRoomDiagnostics', method, options);
            await send('recordResourceSample', { reason: 'interval', gauges: { dom_nodes: 19 } });
            return await send('recordThreadMilestone', { open: 1, phase: 'thread.open.start' });
            """, arguments: [:], in: nil, contentWorld: .page)

        try await terminateAndWaitForReload(webView)
        let exits = try await readExits(webView)
        let data = try XCTUnwrap(exits.last?["data"] as? [String: Any])
        let resources = try XCTUnwrap(data["preExitResources"] as? [String: Any])
        let samples = try XCTUnwrap(resources["samples"] as? [[String: Any]])
        XCTAssertEqual(samples.compactMap { ($0["gauges"] as? [String: Int])?["dom_nodes"] }, [12, 19])
        let activity = try XCTUnwrap(data["preExitActivity"] as? [String: Any])
        let milestones = try XCTUnwrap(activity["milestones"] as? [[String: Any]])
        XCTAssertEqual(milestones.compactMap { $0["phase"] as? String }, ["thread.open.start"])
    }

    func testCommittedNavigationRequiresANewStart() throws {
        let webView = WKWebView()
        let history = MindRoomDiagnosticsRecorder.shared.resourceHistory
        XCTAssertTrue(history.recordSample(["reason": "start", "gauges": ["dom_nodes": 12]], from: webView))
        WebViewDelegationHandler().webView(webView, didCommit: nil)
        XCTAssertFalse(history.recordSample(["reason": "interval", "gauges": ["dom_nodes": 19]], from: webView))
        XCTAssertFalse(history.recordMilestone(["open": 1, "phase": "thread.open.start"], from: webView))
        XCTAssertTrue(history.recordSample(["reason": "start", "gauges": ["dom_nodes": 7]], from: webView))
        let resources = try XCTUnwrap(history.freeze(for: webView).resources)
        XCTAssertEqual(resources.samples.map(\.gauges), [["dom_nodes": 7]])
    }

    func testCheckpointCoverageSurvivesBusyDaysWithoutExtraSampling() throws {
        var uptime: TimeInterval = 2
        let webView = WKWebView()
        let history = MindRoomDiagnosticsResourceHistory(uptime: { uptime })
        XCTAssertTrue(history.recordSample(["reason": "start", "gauges": ["thread_opens": 0]], from: webView))
        for open in 1...1_440 {
            uptime += 60
            XCTAssertTrue(history.recordSample(["reason": "thread_open", "gauges": ["thread_opens": open]], from: webView))
        }
        let (resources, activity) = history.freeze(for: webView)
        XCTAssertNil(resources, "Extended-only samples must not create empty legacy rows")
        let trail = try XCTUnwrap(activity)
        XCTAssertTrue(trail.isValid)
        let checkpoints = trail.checkpoints
        XCTAssertLessThanOrEqual(checkpoints.count, 7)
        XCTAssertEqual(checkpoints.first?.ageMs, 86_400_000)
        XCTAssertEqual(checkpoints.first?.gauges["thread_opens"], 0)
        XCTAssertTrue(checkpoints.contains { (20_000_000...65_000_000).contains($0.ageMs) })
        XCTAssertEqual(trail.samples.count, 24)
        XCTAssertEqual(trail.samples.last?.gauges["thread_opens"], 1_440)
        XCTAssertNil(history.freeze(for: webView).activity)
    }

}

final class NativeMemoryPressureTests: XCTestCase {
    func testOnlyObservedHostPressureTransitionsAreFrozenEvenWithNoJSSamples() throws {
        var uptime: TimeInterval = 1
        let history = MindRoomDiagnosticsResourceHistory(uptime: { uptime })
        history.recordPressure(.normal)
        XCTAssertNil(history.freeze(for: nil).resources, "Do not invent an initial normal level")

        history.recordPressure(.warning)
        uptime = 2
        history.recordPressure(.warning)
        history.recordPressure([.warning, .critical])
        uptime = 3
        history.recordPressure(.normal)
        uptime = 4
        let trail = try XCTUnwrap(history.freeze(for: nil).resources)
        XCTAssertTrue(trail.samples.isEmpty)
        XCTAssertEqual(trail.hostPressure.map(\.level), [.warning, .critical, .normal])
        XCTAssertEqual(trail.hostPressure.map(\.ageMs), [3_000, 2_000, 1_000])
        XCTAssertTrue(trail.isValid)
        XCTAssertNil(history.freeze(for: nil).resources)
    }
}
