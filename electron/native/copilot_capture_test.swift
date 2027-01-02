import AppKit
import ImageIO

// Synthetic windows and this test's own PID. No NSApplication, TCC, window enumeration, HID queries or capture.
@main @MainActor
private enum CopilotCaptureTests {
    static let screen = ShareDisplay(id: 8, frame: CGRect(x: -1000, y: 0, width: 1000, height: 800))
    nonisolated static let editor = ShareWindow(id: 5, pid: 42, appId: "com.apple.TextEdit", birth: 60_000_001,
                                                frame: CGRect(x: -900, y: 0, width: 400, height: 300), appName: "TextEdit")
    static let picked = ShareSource.window(editor)

    static func main() async throws {
        testLaunchFlags()
        testChoices()
        testRequests()
        testConsent()
        testPrivacy()
        try await testWindowLists()
        try testWire()
        await testFrames()
        print("Copilot capture tests passed: explicit clicks, identity, CG/SCK visibility, privacy, positive selection, bounded drift, Stop, bounds, wire")
    }

    static func testLaunchFlags() {
        let accepted: [([String], Bool, Bool)] = [
            ([], true, false),
            (["--no-media-e2ee"], false, false),
            (["--native-video"], true, true),
            (["--no-media-e2ee", "--native-video"], false, true),
        ]
        for (args, encrypted, nativeVideo) in accepted {
            let flags = shareLaunchFlags(args)
            precondition(flags?.mediaE2EE == encrypted && flags?.nativeVideo == nativeVideo)
        }
        for args in [
            ["--native-video", "--no-media-e2ee"], ["--native-video", "--native-video"],
            ["--no-media-e2ee", "--no-media-e2ee"], ["--native-video=true"],
            ["--no-media-e2ee", "--native-video", "extra"], ["--unknown"],
        ] {
            precondition(shareLaunchFlags(args) == nil)
        }
    }

    static func testChoices() {
        let empty = ShareDisplay(id: 9, frame: CGRect(x: 0, y: 0, width: 1000, height: 800))
        var other = editor
        other.id += 1
        other.frame.origin.x += 450
        let scene = ShareScene(windows: [editor, other], displays: [empty, screen])
        let choices = scene.choices
        precondition(choices.count == 4 && choices.allSatisfy { scene.canStart($0) })
        let windows = choices.filter { $0.source == picked || $0.source == .window(other) }
        precondition(windows.map(\.title) == ["TextEdit · Top left", "TextEdit · Top right"])
        other.frame = editor.frame.offsetBy(dx: 0, dy: 500)
        let tiled = ShareScene(windows: [other, editor], displays: [screen]).choices
        precondition(tiled[0].title == "TextEdit · Bottom left" && tiled[1].title == "TextEdit · Top left")
        other.frame = editor.frame.offsetBy(dx: 10, dy: 20)
        let nearby = ShareScene(windows: [editor, other], displays: [screen]).choices
        precondition(nearby[0].title != nearby[1].title)
        let display = choices.first { $0.source == .display(screen) }!
        precondition(ShareScene(windows: scene.windows, displays: [screen, empty]).canStart(display))
        precondition(ShareScene(windows: [], displays: scene.displays).canStart(display))
        other.frame = editor.frame // Same app ordinal, newly stacked behind the chosen window.
        precondition(!ShareScene(windows: [editor, other], displays: scene.displays).canStart(windows[0]))
    }

    static func testRequests() {
        var gate = FrameRequests()
        precondition(gate.receive(Data("frame\n".utf8), selected: false) == .stop)
        for invalid in ["", "Frame\n", "frame\r\n", "frame\nframe\n", "selected\n", "frame "] {
            var request = FrameRequests()
            precondition(request.receive(Data(invalid.utf8), selected: true) == .stop)
        }
        var request = FrameRequests()
        precondition(request.receive(Data("fr".utf8), selected: true) == .more)
        precondition(request.receive(Data("ame".utf8), selected: true) == .more)
        precondition(request.receive(Data([10]), selected: true) == .capture)
        request.complete()
        precondition(request.receive(Data("frame\n".utf8), selected: true) == .capture)
        precondition(request.receive(Data("frame\n".utf8), selected: true) == .stop)
    }

    static func testConsent() {
        let agent = "@mindroom_helper:server.test:8448"
        precondition(validAgent(agent))
        for unsafe in ["", "Agent", "@agent:", "@a\nshare:host", "@name:host\u{202e}", "@x:host\t", "@x:" + String(repeating: "a", count: 300)] {
            precondition(!validAgent(unsafe))
        }
        precondition(validAgent("@" + String(repeating: "W", count: 252) + ":x"))
        var gate = ClickGate()
        let down = MouseEdge(number: 65535, pid: 0, state: 1, tag: 0, clicks: 1, held: true, timestamp: 10.4)
        var up = down
        up.held = false
        up.timestamp += 0.1
        precondition(!gate.press(down)) // Not visible yet.
        gate.visibleSince = 10
        for invalidate: (inout MouseEdge) -> Void in [
            { $0.number = 0 }, { $0.pid = 44 }, { $0.state = -1 }, { $0.state = 0 },
            { $0.tag = 0x4D524454 }, { $0.clicks = 2 }, { $0.held.toggle() }, { $0.timestamp = 10.3 },
        ] {
            var badDown = down, badUp = up
            invalidate(&badDown)
            invalidate(&badUp)
            precondition(!gate.press(badDown) && !gate.release(up))
            precondition(gate.press(down) && !gate.release(badUp) && !gate.release(up))
        }
        var wrong = up
        wrong.number += 1
        precondition(gate.press(down) && !gate.release(wrong))
        for time in [down.timestamp, down.timestamp + 5.1] {
            var stale = up
            stale.timestamp = time
            precondition(gate.press(down) && !gate.release(stale))
        }
        precondition(gate.press(down) && gate.release(up) && !gate.release(up))
        for number in [-32768, -1] as [Int64] {
            var signedDown = down, signedUp = up
            signedDown.number = number
            signedUp.number = number
            precondition(gate.press(signedDown), "negative mouse event number \(number) must be accepted")
            precondition(gate.release(signedUp) && !gate.release(signedUp))
            precondition(gate.press(signedDown) && !gate.release(up) && !gate.release(signedUp))
        }
    }

    static func testPrivacy() {
        precondition(!unlocked(nil))
        precondition(!unlocked([:]))
        let session: [String: Any] = ["kCGSSessionOnConsoleKey": true, "kCGSessionLoginDoneKey": true]
        precondition(unlocked(session)) // macOS omits the lock key when unlocked.
        precondition(sessionReady(session, frontmost: editor.appId))
        precondition(sessionReady(session, frontmost: "com.apple.Terminal"))
        precondition(sessionReady(session, frontmost: "com.apple.Passwords"))
        precondition(!sessionReady(session, frontmost: "com.apple.SecurityAgent"))
        for bad: Any in [true, "false", NSNull()] {
            var locked = session
            locked["CGSSessionScreenIsLocked"] = bad
            precondition(!unlocked(locked))
        }
        precondition(!unlocked(["kCGSSessionOnConsoleKey": false, "kCGSessionLoginDoneKey": true]))
        precondition(!privateOwner("com.apple.TextEdit"))
        precondition(privateOwner(nil))
        precondition(privateOwner(""))
        for app in ["com.apple.SecurityAgent", "com.apple.LocalAuthentication.UIAgent", "com.apple.Passwords",
                    "com.apple.LocalAuthenticationRemoteService", "com.apple.KEYCHAINACCESS", "com.1password.1password",
                    "com.agilebits.onepassword7", "com.bitwarden.desktop", "com.bitwarden.beta.desktop.helper",
                    "org.keepassxc.keepassxc", "com.dashlane.dashlane", "me.proton.pass.desktop", "in.sinew.enpass"] {
            precondition(privateOwner(app))
        }
        precondition(!privateOwner("com.apple.Terminal") && !privateOwner("chat.mindroom.app"))
        precondition(excludedDisplayOwner("chat.mindroom.meeting-helper"))
        precondition(excludedDisplayOwner("com.apple.Passwords"))
        precondition(!excludedDisplayOwner("com.apple.Terminal") && !excludedDisplayOwner("chat.mindroom.app"))
        precondition(displayAppName("   Term\ninal\u{202e} ", bundle: "com.apple.Terminal") == "Terminal")
        precondition(displayAppName(String(repeating: "🖥", count: 200), bundle: "app").count == 64)
    }

    static func testWindowLists() async throws {
        let normal = NSWindow.Level.normal.rawValue, status = NSWindow.Level.statusBar.rawValue
        let bar = CGRect(x: screen.frame.minX, y: 0, width: screen.frame.width, height: 28)
        let item = CGRect(x: -70, y: 0, width: 24, height: bar.height)
        let manager = "com.1password.1password", auth = "com.apple.LocalAuthentication.UIAgent"
        let apps: [pid_t: String] = [editor.pid: editor.appId, 43: manager, 44: auth,
                                     45: "com.apple.Terminal", 46: "chat.mindroom.app", 47: editor.appId]
        func cg(_ id: CGWindowID, _ pid: pid_t, _ layer: Int, _ frame: CGRect, alpha: Double = 1,
                sharing: CGWindowSharingType = .readOnly) -> [String: Any] {
            [kCGWindowNumber as String: id, kCGWindowOwnerPID as String: pid, kCGWindowLayer as String: layer,
             kCGWindowBounds as String: frame.dictionaryRepresentation, kCGWindowAlpha as String: alpha,
             kCGWindowSharingState as String: sharing.rawValue]
        }
        func sc(_ id: CGWindowID, _ pid: pid_t?, _ layer: Int, _ frame: CGRect, onScreen: Bool = true) -> ScreenWindow {
            ScreenWindow(id: id, pid: pid, appId: pid.flatMap { apps[$0] }, layer: layer, frame: frame, onScreen: onScreen)
        }
        let raw = [cg(6, 43, status, item),
                   cg(7, 43, normal, editor.frame, alpha: 0), cg(8, 99, normal, .zero),
                   cg(9, 45, normal, editor.frame), cg(10, 46, normal, editor.frame),
                   cg(11, editor.pid, normal, editor.frame, alpha: 0), cg(12, 99, normal, editor.frame, alpha: 0)]
        let shareable = [sc(6, 43, status, item),
                         sc(7, 43, normal, editor.frame), sc(8, nil, normal, .zero), sc(9, 45, normal, editor.frame),
                         sc(10, 46, normal, editor.frame), sc(11, editor.pid, normal, editor.frame),
                         sc(12, nil, normal, editor.frame), sc(13, 44, normal, editor.frame, onScreen: false),
                         sc(14, 43, normal, .zero), sc(15, editor.pid, normal, editor.frame)]
        func inspect(_ extra: [[String: Any]] = [], _ windows: [ScreenWindow] = [],
                     source: ShareWindow? = nil, regular: Bool = true, birth: UInt64? = editor.birth) throws -> ShareScene {
            let source = source ?? editor
            let first = cg(source.id, source.pid, normal, source.frame)
            let last = sc(source.id, source.pid, normal, source.frame)
            var queried = Set<pid_t>()
            return try classifyWindows([first] + raw + extra, shareable: shareable + windows + [last],
                                       displays: [screen], ownPID: 101, birth: { pid in
                precondition(regular && queried.insert(pid).inserted, "At most one lookup per regular app")
                if pid != source.pid { return nil }
                return birth
            }) { pid in
                precondition(pid != 99, "Invisible windows must not even need a bundle lookup")
                return apps[pid].map { ($0, regular, pid == source.pid ? source.appName : nil) }
            }
        }
        // Read only our own kernel identity. AppKit need not know any launch date.
        let pid = getpid()
        let own = try classifyWindows([cg(5, pid, normal, editor.frame)],
            shareable: [ScreenWindow(id: 5, pid: pid, appId: editor.appId, layer: normal, frame: editor.frame, onScreen: true)],
            displays: [screen], ownPID: 0) { _ in (editor.appId, true, "TextEdit") }
        guard case .success(let ready) = preflight(own), let window = ready.windows.first else { fatalError() }
        precondition(window.birth > 0 && window.birth == processBirth(pid) && ready.canStart(ready.choices[0]))

        let protected = try inspect([cg(16, editor.pid, normal, editor.frame, sharing: .none)],
                                    [sc(16, editor.pid, normal, editor.frame)])
        precondition(protected.windows == [editor], "A protected window must not be offered even if SCK lists it")
        precondition(protected.displayExceptions(screen) == [16])
        let otherScreen = ShareDisplay(id: 9, frame: screen.frame.offsetBy(dx: screen.frame.width, dy: 0))
        precondition(protected.displayExceptions(otherScreen).isEmpty)

        func refused(_ scene: ShareScene?, _ expected: PreflightFailure) {
            guard case .failure(let reason) = preflight(scene) else { fatalError("Opened a blocked picker") }
            precondition(reason == expected)
        }
        refused(ShareScene(windows: [], displays: []), .noWindows)
        let unknown = try inspect(birth: nil)
        precondition(unknown.windows.isEmpty && unknown.choices.map(\.source) == [.display(screen)])
        let known = try classifyWindows(raw, shareable: shareable, displays: [screen], ownPID: 101,
                                        birth: { _ in editor.birth }) { pid in
            apps[pid].map { ($0, pid == 45 || pid == 46 || pid == 43, pid == 45 ? "Terminal" : "MindRoom Chat") }
        }
        precondition(known.windows.map(\.appId) == ["com.apple.Terminal", "chat.mindroom.app"])
        precondition(known.choices.prefix(2).map(\.title) == ["Terminal", "MindRoom Chat"])
        let mixed = try inspect([cg(16, 47, normal, editor.frame), cg(17, 47, normal, editor.frame)],
                                [sc(16, 47, normal, editor.frame), sc(17, 47, normal, editor.frame)])
        guard case .success = preflight(mixed) else { fatalError("Blocked a verified window") }
        precondition(mixed.windows == [editor] && mixed.included(.display(screen)) == [])
        let clean = try inspect()
        precondition(unknown.windows.isEmpty && unknown.visibleOwners.contains(editor.appId))
        precondition(!clean.isPrivate && clean.windows == [editor])
        precondition(clean.included(.display(screen)) == [] && clean.included(picked) == [editor])
        var server = cg(16, 100, status, bar)
        server[kCGWindowOwnerName as String] = "Window Server"
        let chrome = try inspect([server, cg(17, 100, normal, editor.frame)],
                                 [sc(16, nil, status, bar), sc(17, nil, normal, editor.frame), sc(18, 43, normal, editor.frame)])
        precondition(!chrome.isPrivate && chrome.windows == [editor])
        let conflicting = ScreenWindow(id: 16, pid: 100, appId: auth, layer: status, frame: bar, onScreen: true)
        // Auth UI can have any layer, be barely visible, or only occur in one of the lists.
        let floating = NSWindow.Level.floating.rawValue
        for (extra, windows) in [
            ([cg(16, 44, status, item)], []),
            ([cg(16, 44, floating, CGRect(x: 0, y: 0, width: 1, height: 1), alpha: 0.001)], []),
            ([], [sc(16, 44, floating, editor.frame)]),
            ([], [sc(7, 44, normal, editor.frame)]), ([cg(5, 43, normal, editor.frame)], []),
            ([cg(16, editor.pid, normal, editor.frame)], [sc(16, 47, normal, editor.frame)]),
            ([server], [conflicting]),
        ] {
            for afterCapture in [false, true] {
                var captured = false
                let reply = await protectedFrame(.display(screen), read: {
                    if afterCapture && !captured { return clean }
                    return try inspect(extra, windows)
                }, capture: { _, included in
                    precondition(included.isEmpty); captured = true
                }, encode: { _ in fatalError("Encoded a protected scene") }, active: { true })
                precondition(reply.line == Reply.paused.line && captured == afterCapture)
            }
        }

        var moved = editor
        moved.frame.origin.x += 10
        moved.frame.size.height += 30
        let resized = try inspect(source: moved)
        let added = try inspect([cg(16, editor.pid, normal, editor.frame)], [sc(16, editor.pid, normal, editor.frame)])
        let denied = try inspect([cg(16, 44, floating, editor.frame)])
        var reused = editor
        reused.pid = 47
        let replacement = try inspect(source: reused)
        let restarted = try inspect(birth: editor.birth + 1)
        // CG order, not arbitrary SCK enumeration, distinguishes identical overlapping windows.
        precondition(added.windows.map(\.id) == [5, 16])
        let first = added.choices.first { $0.source == picked }!
        let second = added.choices.first { $0.source == .window(added.windows[1]) }!
        precondition(first.detail.contains("1 of 2") && second.detail.contains("2 of 2"))
        precondition(first.detail.contains("front to back") && added.canStart(first))
        let reordered = ShareScene(windows: added.windows.reversed(), displays: [screen])
        precondition(!reordered.canStart(first))
        let original = clean.choices.first { $0.source == picked }!
        for changed in [added, resized, replacement, restarted, unknown, denied] { precondition(!changed.canStart(original)) }

        func drift(_ source: ShareSource, _ snapshots: [ShareScene], captures: [[ShareWindow]], expect: Reply) async {
            var queue = snapshots
            var seen: [[ShareWindow]] = []
            var encoded: [Int] = []
            let result = await protectedFrame(source, read: { queue.removeFirst() }, capture: { _, included in
                seen.append(included)
                return seen.count
            }, encode: { image in encoded.append(image); return Data([UInt8(image)]) }, active: { true })
            precondition(queue.isEmpty && seen == captures && result.line == expect.line)
            precondition(encoded == (expect.line == Reply.frame(Data([UInt8(seen.count)])).line ? [seen.count] : []))
        }
        await drift(picked, [clean, resized, resized, resized], captures: [[editor], [moved]], expect: .frame(Data([2])))
        await drift(.display(screen), [clean, added], captures: [[]], expect: .frame(Data([1])))
        let protectedAndNew = try inspect([cg(16, editor.pid, normal, editor.frame, sharing: .none),
                                           cg(17, editor.pid, normal, editor.frame)],
                                          [sc(16, editor.pid, normal, editor.frame), sc(17, editor.pid, normal, editor.frame)])
        var snapshots = [clean, protected, protected, protectedAndNew]
        var exclusions: [Set<CGWindowID>] = []
        let retried = await protectedFrame(.display(screen), read: { snapshots.removeFirst() }, capture: { scene, included in
            precondition(included.isEmpty, "Ordinary windows must not be restricted to an inclusion list")
            exclusions.append(scene.displayExceptions(screen))
            return Data([UInt8(exclusions.count)])
        }, encode: { $0 }, active: { true })
        precondition(exclusions == [[], [16]] && snapshots.isEmpty && retried.line == Reply.frame(Data([2])).line)
        await drift(picked, [clean, resized, resized, clean], captures: [[editor], [moved]], expect: .unavailable)
        await drift(picked, [clean, resized, denied], captures: [[editor]], expect: .paused)
        await drift(picked, [clean, resized, resized, denied], captures: [[editor], [moved]], expect: .paused)
        await drift(picked, [restarted], captures: [], expect: .unavailable)
        await drift(picked, [clean, restarted], captures: [[editor]], expect: .unavailable)
        await drift(picked, [clean, unknown], captures: [[editor]], expect: .unavailable)
        var queue = [clean, resized]
        var attempts = 0
        let cancelled = await protectedFrame(picked, read: { queue.removeFirst() }, capture: { _, _ in () },
            encode: { _ in fatalError("Encoded after Stop") }, active: { attempts < 2 }, pace: { attempts += 1 })
        precondition(cancelled.line == Reply.stop.line && attempts == 2 && queue.isEmpty)
    }

    static func testWire() throws {
        for reason in [PreflightFailure.noWindows, .unverified] {
            let data = try JSONSerialization.jsonObject(with: Reply.preflight(reason).line) as! [String: String]
            precondition(data == ["type": "unavailable", "reason": reason.rawValue])
        }
        precondition(Reply.unavailable.line == Data("{\"type\":\"unavailable\"}\n".utf8))
        precondition(Reply.stop.line == Data("{\"type\":\"stop\"}\n".utf8))
        // Native selection and the renderer's v2 screen consent name the same mode.
        let fixture = URL(fileURLWithPath: "src/app/calls/__fixtures__/matrixRtcVisualShareV2.json")
        let shared = try JSONSerialization.jsonObject(with: Data(contentsOf: fixture)) as! [String: Any]
        let cases = shared["cases"] as! [String: [String: [String: Any]]]
        let screenStart = cases["screen_encrypted"]!["start"]!
        precondition(screenStart["source"] == nil)
        let modes: [(ShareMode, String)] = [(.stills, "stills"), (.openAILiveVideo, screenStart["mode"] as! String)]
        for (mode, name) in modes {
            let object = try JSONSerialization.jsonObject(with: Reply.selected(picked, 87, mode).line) as! [String: Any]
            precondition(object.count == 4 && object["type"] as? String == "selected")
            precondition(object["mode"] as? String == name && object["windowIds"] as? [Int] == [87])
            let window = object["source"] as! [String: Any]
            precondition(window.count == 4 && window["kind"] as? String == "window")
            precondition(window["windowId"] as? Int == 5 && window["pid"] as? Int == 42)
            precondition(window["appId"] as? String == editor.appId)
        }
        let display = try JSONSerialization.jsonObject(with: Reply.selected(.display(screen), 87, .openAILiveVideo).line) as! [String: Any]
        precondition(display["mode"] as? String == "openai_live_video")
        precondition(display["source"] as? [String: String] == ["kind": "display", "displayId": "8"])
        let maximum = Data(repeating: 255, count: 1_400_000)
        let ceiling = Reply.frame(maximum).line
        precondition(ceiling.count <= 2 * 1024 * 1024 && ceiling.last == 10)
        let frame = try JSONSerialization.jsonObject(with: ceiling) as! [String: String]
        precondition(frame["type"] == "frame" && Data(base64Encoded: frame["jpeg"]!) == maximum)
        precondition(ceiling.dropLast().allSatisfy { $0 != 10 })
        precondition(Reply.frame(Data(repeating: 255, count: 1_500_000)).line == Reply.paused.line)
        precondition(Reply.frame(Data()).line == Reply.paused.line)
        precondition(fittedSize(CGSize(width: 3840, height: 2160)) == CGSize(width: 1280, height: 720))
        precondition(fittedSize(CGSize(width: 2160, height: 3840)) == CGSize(width: 720, height: 1280))
        precondition(fittedSize(CGSize(width: 1001, height: 1001), maxHeight: 720) == CGSize(width: 720, height: 720))
        precondition(fittedSize(CGSize(width: 1, height: 103)) == CGSize(width: 2, height: 102))
        precondition(fittedSize(.zero) == nil)
        let image = CGContext(data: nil, width: 32, height: 12, bitsPerComponent: 8, bytesPerRow: 0,
                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!.makeImage()!
        let line = Reply.frame(jpeg(image)!).line
        let data = try JSONSerialization.jsonObject(with: line) as! [String: String]
        let bytes = Data(base64Encoded: data["jpeg"]!)!
        precondition(data["type"] == "frame" && bytes.starts(with: [0xff, 0xd8]))
        let decoded = CGImageSourceCreateImageAtIndex(CGImageSourceCreateWithData(bytes as CFData, nil)!, 0, nil)!
        precondition(decoded.width == 32 && decoded.height == 12)
    }

    static func testFrames() async {
        var second = editor
        second.id += 1
        var elsewhere = editor
        elsewhere.id += 2
        elsewhere.frame.origin.x = 40
        let scene = ShareScene(windows: [editor, second, elsewhere], displays: [screen])
        var excluded = editor
        excluded.id = 9
        excluded.appId = "com.apple.Passwords"
        let filtered = ShareScene(windows: [editor, excluded], displays: [screen])
        precondition(filtered.included(.display(screen)) == [])
        precondition(!filtered.isPrivate)
        precondition(filtered.included(.window(excluded)) == nil)
        let denied = ShareScene(windows: [editor], displays: [screen],
                                visibleOwners: [editor.appId, "com.apple.LocalAuthentication.UIAgent"])
        let sentinel = Data("fixture".utf8)
        func verify(_ snapshots: [ShareScene], source: ShareSource? = nil, expect: Reply,
                    included: [UInt32]? = nil, revoke: Bool = false) async {
            var queue = snapshots
            var active = true
            var captured: [[UInt32]] = []
            var encoded = 0
            let reply = await protectedFrame(source ?? picked, read: { queue.removeFirst() }, capture: { _, windows in
                captured.append(windows.map(\.id))
                active = !revoke
                return sentinel
            }, encode: { data in encoded += 1; return data }, active: { active })
            precondition(captured == (included.map { [$0] } ?? []))
            precondition(reply.line == expect.line)
            precondition(encoded == (expect.line == Reply.frame(sentinel).line ? 1 : 0))
        }
        for blocked in ["com.apple.loginwindow", "com.apple.SecurityAgent"] {
            var unsafe = scene
            unsafe.visibleOwners = [editor.appId, blocked]
            await verify([unsafe], expect: .paused)
            await verify([scene, unsafe], expect: .paused, included: [5])
        }
        await verify([denied], expect: .paused)
        await verify([scene, denied], expect: .paused, included: [5])
        await verify([scene, scene], expect: .frame(sentinel), included: [5])
        await verify([scene, scene], expect: .stop, included: [5], revoke: true)
        await verify([scene, scene], source: .display(screen), expect: .frame(sentinel), included: [])
        await verify([scene, denied], source: .display(screen), expect: .paused, included: [])
        let lost = ShareScene(windows: [], displays: [screen])
        await verify([lost], expect: .unavailable)
        await verify([scene, lost], expect: .unavailable, included: [5])
        await verify([lost, lost], source: .display(screen), expect: .frame(sentinel), included: [])
        await verify([scene, lost], source: .display(screen), expect: .frame(sentinel), included: [])
        for mutate in [ { (w: inout ShareWindow) in w.pid += 1 }, { $0.id += 1 },
                        { $0.appId = "com.apple.Preview" }, { $0.birth += 1 } ] {
            var replacement = editor
            mutate(&replacement)
            let changed = ShareScene(windows: [replacement], displays: [screen])
            await verify([changed], expect: .unavailable)
            await verify([scene, changed], expect: .unavailable, included: [5])
        }
        var moved = screen
        moved.frame.origin.y += 1
        await verify([scene, ShareScene(windows: [editor], displays: [moved])], source: .display(screen),
                     expect: .unavailable, included: [])
        enum Failure: Error { case unavailable }
        let error = await protectedFrame(picked, read: { scene },
            capture: { _, _ -> Data in throw Failure.unavailable }, encode: { _ in fatalError() }, active: { true })
        precondition(error.line == Reply.paused.line)
        let answer = await protectedFrame(picked, read: { throw Failure.unavailable },
            capture: { _, _ -> Data in fatalError() },
            encode: { _ in fatalError() }, active: { true })
        precondition(answer.line == Reply.paused.line)
    }
}
