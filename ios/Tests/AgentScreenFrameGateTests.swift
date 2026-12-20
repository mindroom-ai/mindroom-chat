#if os(macOS)
import CoreVideo
import Foundation

@main
struct AgentScreenFrameGateTests {
    static func main() throws {
        if CommandLine.arguments.dropFirst() == ["post-pause"] {
            AgentScreenLifecycle.postBroadcastPause()
            return
        }
        testScreenBufferFit()
        testFirstAcceptedSource()
        testRevokedSourceCannotOpen()
        testLeaseAndRotation()
        testWebViewLoss()
        testRetiredPickerApproval()
        try testStaleHumanPublishCannotStopNewOwner()
        try testBroadcastPause()
    }

    private static func withPixels(_ buffer: CVPixelBuffer, _ use: (UnsafeMutableRawPointer, Int, Int, Int, Int) -> Void) {
        precondition(CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess)
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        if CVPixelBufferIsPlanar(buffer) {
            for plane in 0..<2 {
                use(CVPixelBufferGetBaseAddressOfPlane(buffer, plane)!, CVPixelBufferGetWidthOfPlane(buffer, plane),
                    CVPixelBufferGetHeightOfPlane(buffer, plane), CVPixelBufferGetBytesPerRowOfPlane(buffer, plane), plane + 1)
            }
        } else {
            use(CVPixelBufferGetBaseAddress(buffer)!, CVPixelBufferGetWidth(buffer), CVPixelBufferGetHeight(buffer),
                CVPixelBufferGetBytesPerRow(buffer), 4)
        }
    }

    private static func testScreenBufferFit() {
        let cases = [(2732, 2048, 960, 720, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
                     (2048, 2732, 720, 960, kCVPixelFormatType_420YpCbCr8BiPlanarFullRange),
                     (2752, 2064, 960, 720, kCVPixelFormatType_32BGRA),
                     (2064, 2752, 720, 960, kCVPixelFormatType_32BGRA),
                     (2400, 1000, 1280, 532, kCVPixelFormatType_32BGRA),
                     (640, 360, 640, 360, kCVPixelFormatType_32BGRA)]
        for (width, height, fittedWidth, fittedHeight, format) in cases {
            var pixels: CVPixelBuffer?
            precondition(CVPixelBufferCreate(nil, width, height, format, nil, &pixels) == kCVReturnSuccess)
            let input = pixels!
            let primaries = kCVImageBufferColorPrimaries_ITU_R_709_2
            CVBufferSetAttachment(input, kCVImageBufferColorPrimariesKey, primaries, .shouldPropagate)
            withPixels(input) { base, w, h, stride, components in
                for y in 0..<h {
                    let row = base + y * stride
                    memset(row, 128, w * components)
                    if y < h / 8 || y >= h - h / 8 {
                        memset(row, y < h / 8 ? 32 : 156, w / 8 * components)
                        memset(row + (w - w / 8) * components, y < h / 8 ? 80 : 224, w / 8 * components)
                    }
                }
            }
            var now: TimeInterval = 10
            let gate = AgentScreenFrameGate<CVPixelBuffer>(lease: 5, now: { now })
            precondition(gate.ready())
            let output = gate.accept(input, fit: AgentScreenFrameFitter.fit)!
            precondition(CVPixelBufferGetWidth(output) == fittedWidth && CVPixelBufferGetHeight(output) == fittedHeight,
                         "Oversized iPad sample must be fitted before first-source admission")
            precondition((output === input) == (width == fittedWidth && height == fittedHeight))
            precondition(CVPixelBufferGetPixelFormatType(output) == format)
            precondition(CFEqual(CVBufferCopyAttachment(output, kCVImageBufferColorPrimariesKey, nil), primaries))
            withPixels(output) { base, w, h, stride, components in
                let markers = [(w / 16, h / 16, 32), (w - w / 16, h / 16, 80),
                               (w / 16, h - h / 16, 156), (w - w / 16, h - h / 16, 224), (w / 2, h / 2, 128)]
                for (x, y, value) in markers {
                    precondition(abs(Int(base.load(fromByteOffset: y * stride + x * components, as: UInt8.self)) - value) <= 1)
                }
            }
            precondition(gate.claimFirstSource())
            now += 1
            precondition(gate.stationaryFrame() === output)
        }
    }

    private static func testStaleHumanPublishCannotStopNewOwner() throws {
        // The iOS plugin is not available to this macOS executable; check the global Stop fence at the await boundary.
        let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("App/App/MindRoomScreenSharePlugin.swift")
        let plugin = try String(contentsOf: source, encoding: .utf8)
        let fence = """
        guard var current = session, current.generation == gen else {
        if session == nil, humanStarting == nil, agentPublisher == nil, BroadcastManager.shared.isBroadcasting {
        BroadcastManager.shared.requestStop()
        }
        return
        }
        """
        let statements = plugin.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
        precondition(statements.joined(separator: "\n").contains(fence),
                     "A superseded human publish may only stop an ownerless broadcast")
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
        let uncalled: (Int) -> Int? = { _ in preconditionFailure("Must not fit before Ready or for bootstrap") }
        precondition(gate.accept(1, bootstrap: true, fit: uncalled) == 1)
        precondition(gate.accept(2, fit: uncalled) == nil)
        precondition(!gate.claimFirstSource())
        precondition(gate.ready())
        precondition(!gate.ready(), "Ready must not rearm a grant")
        precondition(gate.accept(1, bootstrap: true) == nil)
        precondition(gate.accept(2, fit: { _ in nil }) == nil)
        precondition(!gate.claimFirstSource(), "Failed conversion cannot authorize a subscription")
        precondition(gate.accept(3) == 3)
        precondition(gate.claimFirstSource(), "The first authorized source frame authorizes one opening")
        precondition(gate.accept(4) == 4)
        precondition(!gate.claimFirstSource())
    }

    private static func testRevokedSourceCannotOpen() {
        var now: TimeInterval = 10
        let gate = AgentScreenFrameGate<Int>(lease: 5, now: { now })
        precondition(gate.ready())
        precondition(gate.accept(1) { frame in now += 5; return frame } == nil)
        precondition(!gate.renew() && !gate.claimFirstSource() && gate.stationaryFrame() == nil)

        let stopped = AgentScreenFrameGate<Int>(lease: 5, now: { now })
        precondition(stopped.ready())
        precondition(stopped.accept(2) { frame in stopped.close(); return frame } == nil)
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
