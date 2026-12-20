#if os(macOS)
import Foundation

@main
struct AgentScreenFrameGateTests {
    static func main() throws {
        if CommandLine.arguments.dropFirst() == ["post-pause"] {
            AgentScreenLifecycle.postBroadcastPause()
            return
        }
        testLeaseAndRotation()
        testWebViewLoss()
        testRetiredPickerApproval()
        try testBroadcastPause()
    }

    private static func testRetiredPickerApproval() {
        var approval = AgentBroadcastApproval()
        var sender: String? = "retired"
        precondition(approval.prepare(agent: sender, broadcasting: false))

        // Stop ran before ReplayKit started. Room teardown then released the publisher.
        sender = nil
        precondition(approval.route(broadcasting: true, sender: sender) == .stop)
        // No new human picker can claim the cancelled broadcast while it is stopping.
        precondition(!approval.prepare(agent: nil, broadcasting: true))
        precondition(approval.route(broadcasting: true, sender: "new-unarmed") == .stop)
        precondition(approval.route(broadcasting: false, sender: sender) == .ignore)

        sender = "fresh"
        precondition(approval.prepare(agent: sender, broadcasting: false))
        precondition(approval.route(broadcasting: true, sender: sender) == .agent)
        precondition(approval.route(broadcasting: false, sender: sender) == .agent)

        // Cancelling the Apple dialog need not yield any broadcast event.
        // A new picker launch, rather than a new room connection, replaces that request.
        precondition(approval.prepare(agent: "dismissed", broadcasting: false))
        precondition(approval.prepare(agent: nil, broadcasting: false))
        precondition(approval.route(broadcasting: true, sender: nil) == .human)
    }

    private static func testLeaseAndRotation() {
        var now: TimeInterval = 10
        let gate = AgentScreenFrameGate<String>(lease: 5, now: { now })
        precondition(gate.accept("unapproved portrait") == nil)
        precondition(gate.stationaryFrame() == nil)
        precondition(gate.ready())
        precondition(gate.accept("portrait") == "portrait")
        now += 0.25
        precondition(gate.stationaryFrame() == nil)
        precondition(gate.accept("landscape") == "landscape")
        now += 1.1
        precondition(gate.stationaryFrame() == "landscape")
        precondition(gate.renew())
        now += 5.1
        precondition(gate.accept("expired") == nil)
        precondition(!gate.renew() && !gate.ready())
        precondition(gate.stationaryFrame() == nil)

        let next = AgentScreenFrameGate<Int>(lease: 5, now: { now })
        precondition(next.ready())
        precondition(next.accept(90) == 90)
        next.close()
        precondition(next.accept(180) == nil)
        precondition(!next.ready() && next.stationaryFrame() == nil)
    }

    private static let replacementEvents = [
        Notification.Name("TestNavigationStarted"), Notification.Name("TestWebViewTerminated")
    ]

    private static func testWebViewLoss() {
        for event in replacementEvents {
            let owner = NSObject()
            let otherView = NSObject()
            let gate = AgentScreenFrameGate<String>(lease: 5, now: { 10 })
            let observer = AgentScreenLifecycle(webView: owner, replacementEvents: replacementEvents, wholeScreen: false) { _ in
                gate.close()
            }
            precondition(gate.ready())
            withExtendedLifetime(observer) {
                NotificationCenter.default.post(name: event, object: otherView)
                precondition(gate.accept("still visible") != nil)
                // No JavaScript callback or main-queue hop is needed to reject the next frame.
                NotificationCenter.default.post(name: event, object: owner)
                precondition(gate.accept("replacement document") == nil, "WebView loss must close the gate synchronously")
                precondition(!gate.renew() && !gate.ready())
            }
        }
    }

    private static func testBroadcastPause() throws {
        var now: TimeInterval = 10
        let gate = AgentScreenFrameGate<String>(lease: 5, now: { now })
        let appGate = AgentScreenFrameGate<String>(lease: 5, now: { 10 })
        let owner = NSObject()
        let broadcast = AgentScreenLifecycle(webView: owner, replacementEvents: replacementEvents, wholeScreen: true) { _ in
            gate.close()
        }
        let appOnly = AgentScreenLifecycle(webView: owner, replacementEvents: replacementEvents, wholeScreen: false) { _ in
            appGate.close()
        }
        precondition(gate.ready() && appGate.ready())
        precondition(gate.accept("stationary screen") != nil)
        now += 1.1
        precondition(gate.stationaryFrame() == "stationary screen")
        try withExtendedLifetime((owner, broadcast, appOnly)) {
            // Exercise the actual cross-process notification without starting ReplayKit.
            let extensionProcess = Process()
            extensionProcess.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
            extensionProcess.arguments = ["post-pause"]
            try extensionProcess.run()
            extensionProcess.waitUntilExit()
            precondition(extensionProcess.terminationStatus == 0)
            let deadline = Date().addingTimeInterval(5)
            while gate.valid && Date() < deadline { _ = RunLoop.current.run(mode: .default, before: deadline) }
            precondition(!gate.valid, "Broadcast pause must revoke the grant")
            precondition(gate.stationaryFrame() == nil)
            precondition(gate.accept("resumed screen") == nil && !gate.renew() && !gate.ready())
            precondition(appGate.accept("app only") == "app only")
        }
    }
}
#endif
