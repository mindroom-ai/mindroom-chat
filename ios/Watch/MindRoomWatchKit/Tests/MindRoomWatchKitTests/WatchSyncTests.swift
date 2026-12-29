import XCTest
@testable import MindRoomWatchKit

final class WatchSyncTests: XCTestCase {
    @MainActor
    func testEitherBackgroundConsumerCanFinishFirst() async {
        for firstFinishesFirst in [true, false] {
            let service = Service()
            let sync = service.makeSync()
            let first = Gate(), second = Gate()
            let a = Task { await sync.withTemporarySync { await first.hold() } }
            await first.entered()
            // A failed send can stall a queue while sync keeps running.
            service.queuesEnabled = false
            let b = Task { await sync.withTemporarySync { await second.hold() } }
            await second.entered()
            XCTAssertTrue(service.queuesEnabled, "The second consumer should recover the stalled queue")
            let running = ["start", "queues", "queues"]
            let (winner, loser) = firstFinishesFirst ? ((first, a), (second, b)) : ((second, b), (first, a))
            winner.0.open()
            await winner.1.value
            XCTAssertEqual(service.events, running)
            loser.0.open()
            await loser.1.value
            XCTAssertEqual(service.events, running + ["stop", "paused"])
        }
    }

    @MainActor
    func testForegroundRecoversQueuesDuringTemporarySyncAndRetryDoesNotHoldDemand() async {
        let service = Service()
        let sync = service.makeSync()
        let refresh = Gate()
        let task = Task { await sync.withTemporarySync { await refresh.hold() } }
        await refresh.entered()
        await sync.setForeground(true)
        await sync.setForeground(false)
        XCTAssertEqual(service.events, ["start", "queues", "queues"])
        await sync.setForeground(true)
        refresh.open()
        await task.value
        XCTAssertEqual(service.events, ["start", "queues", "queues", "queues"])
        await sync.retry()
        XCTAssertEqual(service.events.suffix(2), ["start", "queues"])
        await sync.setForeground(false)
        XCTAssertEqual(service.events.suffix(2), ["stop", "paused"])
        XCTAssertTrue(sync.isPaused)
        await sync.setForeground(true)
        XCTAssertEqual(service.events.suffix(3), ["resumed", "start", "queues"])
        XCTAssertFalse(sync.isPaused)
    }

    @MainActor
    func testOfflineConsumerRestartsSyncDespiteExistingDemand() async {
        let refresh = Gate()
        let service = Service()
        let sync = service.makeSync()
        let task = Task { await sync.withTemporarySync { await refresh.hold() } }
        await refresh.entered()
        await sync.withTemporarySync(needsRestart: true) {
            XCTAssertEqual(service.events, ["start", "queues", "start", "queues"])
        }
        await sync.setForeground(true, needsRestart: true)
        refresh.open()
        await task.value
        XCTAssertEqual(service.events, ["start", "queues", "start", "queues", "start", "queues"])
        await sync.setForeground(false)
        XCTAssertEqual(service.events.suffix(2), ["stop", "paused"])
    }

    @MainActor
    func testAutomaticReconnectRecoversQueuesWithoutRestart() async {
        let service = Service()
        let sync = service.makeSync()
        await sync.setForeground(true)
        service.queuesEnabled = false
        await sync.syncDidRun()
        XCTAssertTrue(service.queuesEnabled)
        await sync.setForeground(false)
        XCTAssertEqual(service.events, ["start", "queues", "queues", "stop", "paused"])
    }

    @MainActor
    func testCancellationReleasesDemandEvenBeforeTheBodyExits() async {
        let body = Gate(), otherBody = Gate(), stop = Gate()
        let service = Service(stop: stop)
        let sync = service.makeSync()
        let consumer = Task { await sync.withTemporarySync { await body.hold() } }
        await body.entered()
        let other = Task { await sync.withTemporarySync { await otherBody.hold() } }
        await otherBody.entered()
        consumer.cancel()
        await sync.syncDidRun()
        let running = ["start", "queues", "queues", "queues"]
        XCTAssertEqual(service.events, running)
        otherBody.open()
        await stop.entered()
        XCTAssertEqual(service.events, running + ["stop"])
        stop.open()
        await other.value
        body.open()
        await consumer.value
        XCTAssertEqual(service.events, running + ["stop", "paused"])
    }

    @MainActor
    func testCancellationDuringStartSkipsWorkAndSendQueueRecovery() async {
        let service = Service()
        let sync = service.makeSync()
        await sync.setForeground(false)
        XCTAssertTrue(service.events.isEmpty)
        XCTAssertFalse(sync.isPaused)
        let start = Gate()
        service.start = start
        let consumer = Task { await sync.withTemporarySync { XCTFail("Canceled work ran") } }
        await start.entered()
        consumer.cancel()
        // The cancellation handler releases on the main actor before the simulated SDK returns.
        await waitUntil { !sync.wantsSync }
        start.open()
        await consumer.value
        XCTAssertEqual(service.events, ["start", "stop", "paused"])
    }

    @MainActor
    func testDemandDuringStopRestartsAfterItWithoutAdvertisingAPause() async {
        for foreground in [true, false] {
            let stop = Gate(), body = Gate()
            let service = Service(stop: stop)
            let sync = service.makeSync()
            await sync.setForeground(true)
            let backgrounding = Task { await sync.setForeground(false) }
            await stop.entered()
            let demand = Task {
                if foreground { await sync.setForeground(true) }
                else { await sync.withTemporarySync { await body.hold() } }
            }
            await waitUntil { sync.wantsSync }
            XCTAssertFalse(sync.isPaused)
            XCTAssertEqual(service.events, ["start", "queues", "stop"])
            service.stop = nil
            stop.open()
            await backgrounding.value
            XCTAssertEqual(service.events, ["start", "queues", "stop", "start", "queues"])
            if !foreground {
                await body.entered()
                body.open()
            }
            await demand.value
            if !foreground { XCTAssertEqual(service.events.suffix(2), ["stop", "paused"]) }
        }
    }

    @MainActor
    func testDemandWithdrawsPublishedPauseBeforeStartingSDK() async {
        let service = Service()
        let sync = service.makeSync()
        await sync.setForeground(true)
        await sync.setForeground(false)
        let checkPause = Task {
            XCTAssertTrue(sync.wantsSync)
            XCTAssertFalse(sync.isPaused)
            XCTAssertTrue(service.events.contains("resumed"), "Call revalidation must already be canceled")
        }
        await sync.withTemporarySync { await checkPause.value }
        XCTAssertEqual(service.events.suffix(5), ["resumed", "start", "queues", "stop", "paused"])
    }

    @MainActor
    func testShutdownDrainsPendingStartOrRecoveryAndDiscardsWork() async {
        for duringRecovery in [false, true] {
            let pending = Gate()
            let service = Service()
            let sync = service.makeSync()
            let beforeShutdown: [String]
            if duringRecovery {
                await sync.setForeground(true)
                service.queueRecovery = pending
                beforeShutdown = ["start", "queues", "queues"]
            } else {
                service.start = pending
                beforeShutdown = ["start"]
            }
            let consumer = Task { await sync.withTemporarySync { XCTFail("Retired work ran") } }
            await pending.entered()
            let logout = Task {
                await sync.shutdown()
                service.events.append("logout")
            }
            await waitUntil { !sync.wantsSync }
            await sync.withTemporarySync { XCTFail("New work acquired retired sync") }
            XCTAssertEqual(service.events, beforeShutdown)
            pending.open()
            await logout.value
            await consumer.value
            let drained = duringRecovery ? ["recovered"] : []
            XCTAssertEqual(service.events, beforeShutdown + drained + ["stop", "logout"])
            XCTAssertFalse(sync.isPaused)
        }
    }

    @MainActor
    func testShutdownDuringStopAndOldDemandDoNotAffectReplacement() async {
        let body = Gate(), stop = Gate()
        let old = Service(stop: stop)
        let sync = old.makeSync()
        let consumer = Task { await sync.withTemporarySync { await body.hold() } }
        await body.entered()
        consumer.cancel()
        await stop.entered()
        let release = Task { stop.open() }
        await sync.shutdown()
        await release.value
        let replacement = Service()
        await replacement.makeSync().setForeground(true)
        await sync.withTemporarySync { XCTFail("Stale work ran") }
        body.open()
        await consumer.value
        XCTAssertEqual(old.events, ["start", "queues", "stop"])
        XCTAssertEqual(replacement.events, ["start", "queues"])
    }

    @MainActor
    private func waitUntil(_ condition: () -> Bool) async {
        let deadline = ContinuousClock.now + .seconds(2)
        while !condition(), ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertTrue(condition())
    }

    @MainActor
    private final class Service {
        var events: [String] = []
        var queuesEnabled = false
        var start: Gate?
        var stop: Gate?
        var queueRecovery: Gate?

        init(stop: Gate? = nil) { self.stop = stop }

        func makeSync() -> WatchSync {
            WatchSync(start: { self.events.append("start"); await self.start?.hold() },
                      stop: { self.events.append("stop"); await self.stop?.hold() },
                      recoverSendQueues: {
                          self.events.append("queues")
                          if let gate = self.queueRecovery {
                              await gate.hold()
                              self.events.append("recovered")
                          }
                          self.queuesEnabled = true
                      },
                      pauseChanged: { self.events.append($0 ? "paused" : "resumed") })
        }
    }

    @MainActor
    private final class Gate {
        private let arrival = XCTestExpectation(description: "work reached gate")
        private var release: CheckedContinuation<Void, Never>?
        private var isOpen = false

        func entered() async {
            let result = await XCTWaiter.fulfillment(of: [arrival], timeout: 2)
            XCTAssertEqual(result, .completed)
        }

        func hold() async {
            guard !isOpen else { return }
            await withCheckedContinuation {
                release = $0
                arrival.fulfill()
            }
        }

        func open() {
            isOpen = true
            release?.resume()
            release = nil
        }
    }
}
