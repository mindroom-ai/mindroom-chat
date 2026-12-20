#if os(macOS)
import Foundation

@main
struct AgentScreenFrameGateTests {
    static func main() throws {
        if CommandLine.arguments.dropFirst() == ["post-pause"] {
            AgentScreenLifecycle.postBroadcastPause()
            return
        }
        testFirstAcceptedSource()
        testRevokedSourceCannotOpen()
        testLeaseAndRotation()
        testWebViewLoss()
        testRetiredPickerApproval()
        try testBroadcastPause()
    }

    private static func testRetiredPickerApproval() {
        var approval = AgentBroadcastApproval()
        precondition(approval.prepare(.agent("retired"), broadcasting: false))

        // Stop ran before ReplayKit started. A fresh picker tap may overlap a delayed start.
        precondition(approval.prepare(.agent("fresh"), broadcasting: false))
        precondition(approval.route(broadcasting: false, agent: "fresh") == .ignore)
        precondition(approval.route(broadcasting: true, agent: "fresh") == .stop,
                     "An outstanding untagged approval cannot be transferred")
        precondition(!approval.prepare(.human, broadcasting: true))
        precondition(approval.route(broadcasting: false, agent: "fresh") == .ignore)

        // The drained broadcast cannot keep the picker busy or own a fresh approval.
        precondition(approval.prepare(.agent("fresh"), broadcasting: false))
        precondition(approval.route(broadcasting: true, agent: "fresh") == .agent)
        precondition(approval.route(broadcasting: false, agent: "fresh") == .agent)

        // Normal human approval and Stop still use the human route.
        precondition(approval.prepare(.human, broadcasting: false))
        precondition(approval.route(broadcasting: true, agent: nil) == .human)
        precondition(approval.route(broadcasting: false, agent: nil) == .human)

        // An outstanding human picker still cannot authorize a subsequent private publisher.
        precondition(approval.prepare(.human, broadcasting: false))
        precondition(approval.prepare(.agent("private"), broadcasting: false))
        precondition(approval.route(broadcasting: true, agent: "private") == .stop)
        precondition(approval.route(broadcasting: false, agent: "private") == .ignore)
        precondition(approval.prepare(.agent("private"), broadcasting: false))
        precondition(approval.route(broadcasting: true, agent: "private") == .agent)
        precondition(approval.route(broadcasting: false, agent: "private") == .agent)

        // A human picker also retries after an old private approval, without adopting it.
        precondition(approval.prepare(.agent("gone"), broadcasting: false))
        precondition(approval.prepare(.human, broadcasting: false))
        precondition(approval.route(broadcasting: true, agent: nil) == .stop)
        precondition(approval.route(broadcasting: false, agent: nil) == .ignore)
        precondition(approval.prepare(.human, broadcasting: false))
        precondition(approval.route(broadcasting: true, agent: nil) == .human)
    }

    private static func testFirstAcceptedSource() {
        let gate = AgentScreenFrameGate<Int>(lease: 5, now: { 10 })
        precondition(gate.accept(1, bootstrap: true) == 1)
        precondition(gate.accept(2) == nil)
        precondition(!gate.claimFirstSource())
        precondition(gate.ready())
        precondition(!gate.ready(), "Ready must not rearm a grant")
        precondition(gate.accept(1, bootstrap: true) == nil)
        precondition(!gate.claimFirstSource(), "Bootstrap and denied frames cannot authorize a subscription")
        precondition(gate.accept(3) == 3)
        precondition(gate.claimFirstSource(), "The first authorized source frame authorizes one opening")
        precondition(gate.accept(4) == 4)
        precondition(!gate.claimFirstSource())
    }

    private static func testRevokedSourceCannotOpen() {
        var now: TimeInterval = 10
        let gate = AgentScreenFrameGate<Int>(lease: 5, now: { now })
        precondition(gate.ready() && gate.accept(1) == 1)
        now += 5
        precondition(!gate.renew() && !gate.claimFirstSource())

        let stopped = AgentScreenFrameGate<Int>(lease: 5, now: { now })
        precondition(stopped.ready() && stopped.accept(2) == 2)
        stopped.close()
        precondition(!stopped.claimFirstSource() && !stopped.ready())
        precondition(stopped.accept(3) == nil && stopped.stationaryFrame() == nil)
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
            precondition(gate.stationaryFrame() == nil && !gate.claimFirstSource())
            precondition(gate.accept("resumed screen") == nil && !gate.renew() && !gate.ready())
            precondition(appGate.accept("app only") == "app only")
        }
    }
}
#endif
