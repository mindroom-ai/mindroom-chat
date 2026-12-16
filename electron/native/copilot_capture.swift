import AppKit
import Carbon
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

struct ShareWindow: Equatable {
    var id: CGWindowID
    var pid: pid_t
    var appId: String
    var launched: Date
    var frame: CGRect

    func sameOwner(as other: Self) -> Bool {
        id == other.id && pid == other.pid && appId == other.appId && launched == other.launched
    }
}

struct ShareDisplay: Equatable {
    let id: CGDirectDisplayID
    var frame: CGRect
}

enum ShareSource {
    case window(ShareWindow), display(ShareDisplay)

    // The picker can be visible to a concurrent display-only capture. Never copy
    // window titles, document names or thumbnails from other screens into it.
    var label: String {
        let frame: CGRect
        let name: String
        switch self {
        case .window(let w): frame = w.frame; name = "Window #\(w.id) · \(w.appId)"
        case .display(let d): frame = d.frame; name = "Filtered display #\(d.id)"
        }
        return "\(name) · \(Int(frame.width))×\(Int(frame.height)) at \(Int(frame.minX)), \(Int(frame.minY))"
    }

    var wire: [String: Any] {
        switch self {
        case .window(let w): return ["kind": "window", "windowId": w.id, "appId": w.appId, "pid": w.pid]
        case .display(let d): return ["kind": "display", "displayId": String(d.id)]
        }
    }
}

struct FrameRequests {
    enum Next { case more, capture, stop }
    private let command = Data("frame\n".utf8)
    private var pending = Data()
    private var busy = false

    mutating func receive(_ bytes: Data, selected: Bool) -> Next {
        guard selected, !busy, !bytes.isEmpty, bytes.count <= command.count - pending.count else { return .stop }
        pending.append(bytes)
        guard command.starts(with: pending) else { return .stop }
        guard pending == command else { return .more }
        pending.removeAll()
        busy = true
        return .capture
    }

    mutating func complete() { busy = false }
}

enum Reply {
    case selected(ShareSource, Int), frame(Data), paused, unavailable, stop

    var line: Data {
        let object: [String: Any]
        switch self {
        case .selected(let source, let hud): object = ["type": "selected", "source": source.wire, "windowIds": [hud]]
        case .frame(let bytes) where (1...1_400_000).contains(bytes.count):
            object = ["type": "frame", "jpeg": bytes.base64EncodedString()]
        case .frame, .paused: object = ["type": "paused"]
        case .unavailable: object = ["type": "unavailable"]
        case .stop: object = ["type": "stop"]
        }
        guard var data = try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes, .sortedKeys]),
              data.count < 2 * 1024 * 1024 else { return Data("{\"type\":\"stop\"}\n".utf8) }
        data.append(10)
        return data
    }
}

func unlocked(_ session: [String: Any]?) -> Bool {
    guard let session, session[kCGSessionOnConsoleKey as String] as? Bool == true,
          session[kCGSessionLoginDoneKey as String] as? Bool == true else { return false }
    // The lock key is normally absent when unlocked.
    return session["CGSSessionScreenIsLocked"] == nil || session["CGSSessionScreenIsLocked"] as? Bool == false
}

// Includes the desktop bridge's hard blocks. Even an obscured password manager
// on a different screen pauses this share. Never infer safety from frontmost alone.
func privateOwner(_ bundle: String?) -> Bool {
    guard let id = bundle?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !id.isEmpty else { return true }
    return passwordManager(id) || ["com.apple.securityagent", "com.apple.localauthentication",
        "com.apple.keychainaccess", "com.apple.loginwindow"].contains { id.hasPrefix($0) }
}

private func passwordManager(_ id: String) -> Bool {
    ["com.apple.passwords", "com.1password", "com.agilebits.onepassword", "com.bitwarden", "org.keepassxc",
     "com.dashlane", "me.proton.pass", "in.sinew.enpass", "com.lastpass", "com.callpod.keeper",
     "com.nordsec.nordpass"].contains { id.hasPrefix($0) }
}

// A new app (including a new HUD, extension or password manager) must not
// automatically become capturable. No prefix, title or process-name matches.
private let supported: Set<String> = [
    "com.apple.TextEdit", "com.apple.Preview", "com.apple.iWork.Pages", "com.apple.iWork.Keynote",
    "com.apple.iWork.Numbers", "com.apple.Notes", "com.apple.dt.Xcode", "com.apple.Safari",
    "com.google.Chrome", "org.mozilla.firefox", "com.microsoft.edgemac", "com.microsoft.VSCode",
    "com.microsoft.Word", "com.microsoft.Excel", "com.microsoft.Powerpoint", "com.figma.Desktop",
    "md.obsidian", "org.libreoffice.script", "com.sublimetext.4",
]
func shareableApp(_ id: String) -> Bool { supported.contains(id) }

struct ShareScene {
    let windows: [ShareWindow]
    let displays: [ShareDisplay]
    var visibleOwners: [String?]
    let content: SCShareableContent?
    var isPrivate: Bool { visibleOwners.contains(where: privateOwner) }

    init(windows: [ShareWindow], displays: [ShareDisplay], visibleOwners: [String?] = [], content: SCShareableContent? = nil) {
        self.windows = windows.filter { $0.id > 0 && $0.pid > 0 && shareableApp($0.appId) }
        self.displays = displays
        self.visibleOwners = visibleOwners + windows.map(\.appId)
        self.content = content
    }

    func pickerLabel(_ source: ShareSource) -> String {
        guard case .window(let window) = source else { return source.label }
        let stacked = windows.filter { $0.appId == window.appId && $0.frame == window.frame }
        guard stacked.count > 1, let index = stacked.firstIndex(of: window) else { return source.label }
        return "\(index + 1)/\(stacked.count) front to back · \(source.label)"
    }

    func canStart(_ source: ShareSource, description: String) -> Bool {
        guard !isPrivate, let matches = included(source), !matches.isEmpty else { return false }
        if case .window(let window) = source, matches.first != window { return false }
        return pickerLabel(source) == description
    }

    // nil: source lost (terminal); empty: no safe content (pause).
    func included(_ source: ShareSource) -> [ShareWindow]? {
        switch source {
        case .window(let selected):
            let matches = windows.filter { selected.sameOwner(as: $0) }
            return matches.count == 1 ? matches : nil
        case .display(let selected):
            guard displays.contains(selected) else { return nil }
            return windows.filter { selected.frame.intersects($0.frame) }
        }
    }
}

@MainActor
func protectedFrame<Image>(_ source: ShareSource, read: () async throws -> ShareScene,
                           capture: (ShareScene, [ShareWindow]) async throws -> Image,
                           encode: (Image) -> Data?, active: () -> Bool, pace: () async -> Void = {}) async -> Reply {
    var identities: [CGWindowID: ShareWindow] = [:]
    func checked(_ scene: ShareScene) throws -> [ShareWindow] {
        guard !scene.isPrivate else { throw Uncertain.privacy }
        guard let windows = scene.included(source) else { throw Uncertain.sourceLost }
        guard !windows.isEmpty else { throw Uncertain.privacy }
        for window in windows {
            if let prior = identities[window.id], !prior.sameOwner(as: window) { throw Uncertain.sourceLost }
            identities[window.id] = window
        }
        return windows
    }
    do {
        // Only benign drift between two verified snapshots permits one fresh
        // attempt. Never encode the discarded image or reuse its filter.
        for _ in 0..<2 {
            await pace()
            guard active() else { return .stop }
            let before = try await read()
            guard active() else { return .stop }
            let windows = try checked(before)
            let image = try await capture(before, windows)
            guard active() else { return .stop }
            let after = try await read()
            guard active() else { return .stop }
            guard try checked(after) == windows else { continue }
            guard let bytes = encode(image) else { return .paused }
            return active() ? .frame(bytes) : .stop
        }
        return .unavailable
    } catch Uncertain.sourceLost { return .unavailable }
    catch { return .paused }
}

func fittedSize(_ size: CGSize) -> CGSize? {
    guard size.width.isFinite, size.height.isFinite, size.width >= 1, size.height >= 1 else { return nil }
    let scale = min(1, 1280 / max(size.width, size.height))
    return CGSize(width: max(1, round(size.width * scale)), height: max(1, round(size.height * scale)))
}

func jpeg(_ image: CGImage) -> Data? {
    let bytes = NSMutableData()
    guard image.width <= 1280, image.height <= 1280,
          let writer = CGImageDestinationCreateWithData(bytes, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(writer, image, [kCGImageDestinationLossyCompressionQuality: 0.78] as CFDictionary)
    return CGImageDestinationFinalize(writer) ? bytes as Data : nil
}

private enum Uncertain: Error { case privacy, sourceLost }

func sessionReady(_ session: [String: Any]?, secureInput: Bool, frontmost: String?) -> Bool {
    unlocked(session) && !secureInput && !privateOwner(frontmost)
}

@MainActor
private func sessionReady() -> Bool {
    CGPreflightScreenCaptureAccess() && sessionReady(CGSessionCopyCurrentDictionary() as? [String: Any],
        secureInput: IsSecureEventInputEnabled(), frontmost: NSWorkspace.shared.frontmostApplication?.bundleIdentifier)
}

// SCWindow has no alpha, and its owning application can be absent.
struct ScreenWindow {
    let id: CGWindowID
    let pid: pid_t?
    let appId: String?
    let layer: Int
    let frame: CGRect
    let onScreen: Bool
}

typealias WindowApp = (bundle: String, regularLaunch: Date?)

func classifyWindows(_ raw: [[String: Any]], shareable: [ScreenWindow], displays: [ShareDisplay], menuBars: [CGRect],
                     ownPID: pid_t, content: SCShareableContent? = nil, application: (pid_t) -> WindowApp?) throws -> ShareScene {
    guard !raw.isEmpty, Set(displays.map(\.id)).count == displays.count else { throw Uncertain.privacy }
    let normal = NSWindow.Level.normal.rawValue
    var visible: [String?] = []
    func observe(_ bundle: String?, _ layer: Int, _ frame: CGRect) {
        // Only the manager's item inside a reserved menu strip, never a popup,
        // another window of that PID, or system authentication at any level.
        if layer == NSWindow.Level.statusBar.rawValue || layer == NSWindow.Level.mainMenu.rawValue,
           let bundle, passwordManager(bundle.lowercased()), menuBars.contains(where: { $0.contains(frame) }) { return }
        visible.append(bundle)
    }

    var hidden = Set<CGWindowID>()
    var serverSurfaces = Set<CGWindowID>()
    var owners: [CGWindowID: pid_t] = [:]
    var normalIDs: [CGWindowID] = []
    var apps: [pid_t: WindowApp] = [:]
    for info in raw {
        guard let id = info[kCGWindowNumber as String] as? CGWindowID, id > 0,
              let pid = info[kCGWindowOwnerPID as String] as? pid_t, pid > 0, owners.updateValue(pid, forKey: id) == nil,
              let layer = info[kCGWindowLayer as String] as? Int,
              let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue, (0...1).contains(alpha),
              let bounds = info[kCGWindowBounds as String] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { throw Uncertain.privacy }
        if alpha == 0 || frame.isEmpty || pid == ownPID {
            hidden.insert(id)
            continue
        }
        guard let app = apps[pid] ?? application(pid) else {
            // WindowServer's non-application surfaces have no bundle and are never selected.
            guard layer != normal, info[kCGWindowOwnerName as String] as? String == "Window Server"
                else { throw Uncertain.privacy }
            serverSurfaces.insert(id)
            continue
        }
        apps[pid] = app
        observe(app.bundle, layer, frame)
        if layer == normal { normalIDs.append(id) }
    }
    var byID: [CGWindowID: ScreenWindow] = [:]
    for window in shareable where window.onScreen && !window.frame.isEmpty {
        guard window.id > 0, byID.updateValue(window, forKey: window.id) == nil else { throw Uncertain.privacy }
        if let pid = window.pid, let owner = owners[window.id], pid != owner { throw Uncertain.privacy }
        if hidden.contains(window.id) { continue }
        // A CG owner name must never mask an application identified by SCK.
        if serverSurfaces.contains(window.id), window.appId?.isEmpty != false { continue }
        guard let pid = window.pid, pid > 0 else { throw Uncertain.privacy }
        if pid == ownPID { continue }
        if let app = apps[pid], app.bundle != window.appId { throw Uncertain.privacy }
        observe(window.appId, window.layer, window.frame)
    }
    // CG's on-screen list is front to back. SCK's order need not agree.
    let windows = normalIDs.compactMap { id -> ShareWindow? in
        guard let window = byID[id], window.layer == normal, window.frame.width > 1, window.frame.height > 1,
              let pid = window.pid, let app = apps[pid], let launched = app.regularLaunch else { return nil }
        return ShareWindow(id: id, pid: pid, appId: app.bundle, launched: launched, frame: window.frame)
    }
    return ShareScene(windows: windows, displays: displays, visibleOwners: visible, content: content)
}

@available(macOS 15.2, *) @MainActor
private func inspect() async throws -> ShareScene {
    guard sessionReady() else { throw Uncertain.privacy }
    let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    // CG also sees non-shareable windows, including system authentication UI.
    guard let raw = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]], let top = NSScreen.screens.first?.frame.maxY else { throw Uncertain.privacy }
    let menuBars = NSScreen.screens.map { screen in
        CGRect(x: screen.frame.minX, y: top - screen.frame.maxY, width: screen.frame.width,
               height: screen.frame.maxY - screen.visibleFrame.maxY)
    }
    let shareable = content.windows.map { window in
        ScreenWindow(id: window.windowID, pid: window.owningApplication?.processID,
                     appId: window.owningApplication?.bundleIdentifier, layer: window.windowLayer,
                     frame: window.frame, onScreen: window.isOnScreen)
    }
    let displays = content.displays.map { ShareDisplay(id: $0.displayID, frame: $0.frame) }
    let scene = try classifyWindows(raw, shareable: shareable, displays: displays, menuBars: menuBars,
                                    ownPID: getpid(), content: content) { pid in
        guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
              let bundle = app.bundleIdentifier else { return nil }
        return (bundle, app.activationPolicy == .regular ? app.launchDate : nil)
    }
    guard sessionReady() else { throw Uncertain.privacy }
    return scene
}

@available(macOS 15.2, *) @MainActor
private func photograph(_ source: ShareSource, _ scene: ShareScene, _ included: [ShareWindow]) async throws -> CGImage {
    guard let content = scene.content else { throw Uncertain.privacy }
    let ids = Set(included.map(\.id))
    let windows = content.windows.filter { ids.contains($0.windowID) }
    guard !windows.isEmpty, windows.count == ids.count else { throw Uncertain.privacy }
    let filter: SCContentFilter
    switch source {
    case .window:
        guard windows.count == 1 else { throw Uncertain.privacy }
        filter = SCContentFilter(desktopIndependentWindow: windows[0])
    case .display(let selected):
        guard let display = content.displays.first(where: { $0.displayID == selected.id }) else { throw Uncertain.privacy }
        filter = SCContentFilter(display: display, including: windows)
        filter.includeMenuBar = false
        guard filter.includedDisplays.map(\.displayID) == [selected.id], !filter.includeMenuBar else { throw Uncertain.privacy }
    }
    let scale = CGFloat(filter.pointPixelScale)
    guard Set(filter.includedWindows.map(\.windowID)) == ids,
          let size = fittedSize(CGSize(width: filter.contentRect.width * scale, height: filter.contentRect.height * scale))
        else { throw Uncertain.privacy }
    let config = SCStreamConfiguration()
    config.width = Int(size.width)
    config.height = Int(size.height)
    config.capturesAudio = false
    config.showsCursor = false
    config.ignoreShadowsDisplay = true
    config.ignoreShadowsSingleWindow = true
    config.includeChildWindows = false
    guard sessionReady() else { throw Uncertain.privacy }
    return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
}

func validAgent(_ agent: String) -> Bool {
    agent.utf8.count <= 255 && agent.range(of: #"\A@[A-Za-z0-9._=+/-]+:[A-Za-z0-9.\[\]:-]+\z"#,
                                          options: .regularExpression) != nil
}

func physicalClick(pid: Int64, state: Int64, tag: Int64, clicks: Int) -> Bool {
    pid == 0 && state == CGEventSourceStateID.hidSystemState.rawValue && tag == 0 && clicks == 1
}

struct ClickGate {
    private var down: (number: Int64, time: TimeInterval)?
    mutating func press(number: Int64, physical: Bool, at time: TimeInterval) {
        down = number > 0 && physical ? (number, time) : nil
    }
    mutating func release(number: Int64, physical: Bool, at time: TimeInterval) -> Bool {
        defer { down = nil }
        guard let down, down.number == number else { return false }
        return physical && time > down.time && time - down.time <= 5
    }
}

// No target/action, key equivalent or default. A synthetic press, accessibility
// action, stale mouse-up, or double click cannot advance either consent step.
@MainActor private final class PhysicalButton: NSButton {
    var accept: (() -> Void)?
    private var gate = ClickGate()
    private let created = ProcessInfo.processInfo.systemUptime

    private func physical(_ event: NSEvent, _ type: CGEventType) -> Bool {
        guard event.timestamp >= created + 0.35, event.window === window, window?.isVisible == true,
              window?.occlusionState.contains(.visible) == true, event.buttonNumber == 0,
              visibleRect.contains(convert(event.locationInWindow, from: nil)), let cg = event.cgEvent, cg.type == type,
              CGEventSource.buttonState(.hidSystemState, button: .left) == (type == .leftMouseDown) else { return false }
        return physicalClick(pid: cg.getIntegerValueField(.eventSourceUnixProcessID),
                             state: cg.getIntegerValueField(.eventSourceStateID),
                             tag: cg.getIntegerValueField(.eventSourceUserData), clicks: event.clickCount)
    }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        gate.press(number: Int64(event.eventNumber), physical: physical(event, .leftMouseDown), at: event.timestamp)
    }
    override func mouseUp(with event: NSEvent) {
        if gate.release(number: Int64(event.eventNumber), physical: physical(event, .leftMouseUp), at: event.timestamp) {
            accept?()
        }
    }
}

@MainActor private final class StopButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

@available(macOS 15.2, *) @MainActor
private final class Share: NSObject {
    private let agent: String
    private let parent: pid_t
    private let picker = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 556, height: 424),
                                 styleMask: [.titled, .nonactivatingPanel], backing: .buffered, defer: false)
    private var hud: NSPanel?
    private var selected: ShareSource?
    private var stopped = false
    private let input = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
    private lazy var watch = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: .main)
    private let writing = DispatchSemaphore(value: 1)
    private var requests = FrameRequests()
    private let frameInterval: TimeInterval = 0.25
    private var nextFrame: TimeInterval = 0
    private let output = DispatchQueue(label: "chat.mindroom.capture-output")

    init(agent: String, parent: pid_t) {
        self.agent = agent
        self.parent = parent
    }

    func start() {
        watch.setEventHandler { exit(0) }
        watch.setRegistrationHandler { [parent] in if getppid() != parent { exit(0) } }
        watch.resume()
        input.setEventHandler { self.consume() }
        input.resume()
        NotificationCenter.default.addObserver(self, selector: #selector(screensChanged),
            name: NSApplication.didChangeScreenParametersNotification, object: nil)
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(unavailable),
            name: NSWorkspace.sessionDidResignActiveNotification, object: nil)
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(unavailable),
            name: NSWorkspace.willSleepNotification, object: nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + 60) { if self.selected == nil { self.stop() } }
        Task {
            guard let scene = try? await inspect(), !scene.isPrivate, !scene.windows.isEmpty, !stopped else { return unavailable() }
            showChoices(scene)
        }
    }

    @objc private func screensChanged() { if hud != nil { unavailable() } }
    @objc private func stop() { finish(.stop) }
    @objc private func unavailable() { finish(.unavailable) }

    private func finish(_ reply: Reply) {
        guard !stopped else { return }
        stopped = true
        picker.orderOut(nil)
        hud?.orderOut(nil)
        // Do not let a blocked parent keep this process (or Stop) alive.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { exit(0) }
        output.async { try? FileHandle.standardOutput.write(contentsOf: reply.line); exit(0) }
    }

    private func send(_ reply: Reply) {
        guard !stopped else { return }
        switch reply {
        case .stop, .unavailable: return finish(reply)
        default: break
        }
        // Bounded even if the parent writes requests but stops reading replies.
        guard writing.wait(timeout: .now()) == .success else { return unavailable() }
        let data = reply.line
        output.async { [writing] in
            do { try FileHandle.standardOutput.write(contentsOf: data) } catch { exit(0) }
            writing.signal()
        }
    }

    private func consume() {
        var bytes = [UInt8](repeating: 0, count: 7)
        let count = read(STDIN_FILENO, &bytes, bytes.count)
        guard count > 0, !stopped else { return stop() }
        switch requests.receive(Data(bytes.prefix(count)), selected: selected != nil) {
        case .stop: return unavailable()
        case .more: return
        case .capture: break
        }
        guard let selected else { return unavailable() }
        Task {
            guard active, CGPreflightScreenCaptureAccess() else { return unavailable() }
            let started = ProcessInfo.processInfo.systemUptime
            let reply = await protectedFrame(selected, read: inspect,
                capture: { try await photograph(selected, $0, $1) }, encode: jpeg,
                active: { self.active && ProcessInfo.processInfo.systemUptime - started < 2 }, pace: {
                    let delay = self.nextFrame - ProcessInfo.processInfo.systemUptime
                    if delay > 0 { try? await Task.sleep(for: .seconds(delay)) }
                    self.nextFrame = ProcessInfo.processInfo.systemUptime + self.frameInterval
                })
            requests.complete()
            if case .frame = reply, !sessionReady() { return send(.paused) }
            send(reply)
        }
    }

    private var active: Bool {
        !stopped && parent == getppid() && hud?.isVisible == true && hud?.screen != nil
            && hud?.occlusionState.contains(.visible) == true
    }

    private func label(_ text: String, frame: NSRect, in view: NSView, prose: Bool = false) {
        let field = NSTextField(wrappingLabelWithString: text)
        field.frame = frame
        field.font = prose ? .systemFont(ofSize: 13) : .monospacedSystemFont(ofSize: 13, weight: .medium)
        field.lineBreakMode = prose ? .byWordWrapping : .byCharWrapping
        view.addSubview(field)
    }

    private func button(_ title: String, frame: NSRect, in view: NSView, accept: @escaping () -> Void) {
        let button = PhysicalButton(frame: frame)
        button.title = title
        button.bezelStyle = .regularSquare
        button.accept = accept
        view.addSubview(button)
    }

    private func showChoices(_ scene: ShareScene) {
        picker.title = "MindRoom Chat: choose a picture to share"
        picker.hidesOnDeactivate = false
        picker.level = .modalPanel
        picker.center()
        let view = picker.contentView!
        label("Video only. Share with:\n\(agent)", frame: NSRect(x: 18, y: 318, width: 520, height: 90), in: view)
        let cancel = StopButton(title: "Cancel", target: self, action: #selector(stop))
        cancel.keyEquivalent = "\u{1b}"
        cancel.frame = NSRect(x: 12, y: 10, width: 100, height: 34)
        view.addSubview(cancel)
        let choices = scene.windows.map(ShareSource.window) + scene.displays.map(ShareSource.display)
        let scroll = NSScrollView(frame: NSRect(x: 14, y: 60, width: 528, height: 250))
        scroll.hasVerticalScroller = true
        let list = NSView(frame: NSRect(x: 0, y: 0, width: 508, height: max(250, choices.count * 38)))
        scroll.documentView = list
        view.addSubview(scroll)
        for (index, source) in choices.enumerated() {
            let description = scene.pickerLabel(source)
            let row = NSRect(x: 0, y: Int(list.frame.height) - 38 * (index + 1), width: 508, height: 36)
            button(description, frame: row, in: list) {
                scroll.removeFromSuperview()
                self.confirm(source, description: description, in: view)
            }
        }
        list.scroll(NSPoint(x: 0, y: list.frame.height - scroll.frame.height))
        picker.orderFrontRegardless()
    }

    private func confirm(_ source: ShareSource, description: String, in view: NSView) {
        let detail: String
        switch source {
        case .window: detail = "This whole window, including future changes and content behind other windows."
        case .display: detail = "All supported app windows on this display, including new and covered windows. Other apps and menus are omitted."
        }
        label("\(description)\n\n\(detail)\n\nThe agent can see sensitive text. No control is granted.",
              frame: NSRect(x: 18, y: 70, width: 520, height: 210), in: view, prose: true)
        button("Share picture", frame: NSRect(x: 382, y: 10, width: 154, height: 34), in: view) {
            self.picker.orderOut(nil)
            Task {
                guard !self.stopped, let current = try? await inspect(), !self.stopped,
                      current.canStart(source, description: description) else { return self.unavailable() }
                await self.begin(source)
            }
        }
    }

    private func begin(_ source: ShareSource) async {
        guard let area = NSScreen.screens.first?.visibleFrame else { return unavailable() }
        let height: CGFloat = agent.count <= 51 ? 54 : 130
        // Keep the independent Stop below the control HUD, whose default is top center.
        let rect = NSRect(x: area.midX - 272, y: area.minY + 18, width: 544, height: height)
        guard area.contains(rect) else { return unavailable() }
        let panel = NSPanel(contentRect: rect, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        hud = panel
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        let view = panel.contentView!
        label("Sharing screen with\n\(agent)", frame: NSRect(x: 14, y: 0, width: 434, height: height - 8), in: view)
        let stop = StopButton(title: "Stop", target: self, action: #selector(stop))
        stop.bezelColor = .systemRed
        stop.frame = NSRect(x: 448, y: (height - 32) / 2, width: 86, height: 32)
        view.addSubview(stop)
        panel.orderFrontRegardless()
        // Let AppKit report the initial exposure before authorizing publication.
        if !active { try? await Task.sleep(for: .seconds(frameInterval)) }
        guard active, sessionReady(), panel.windowNumber > 0 else { return unavailable() }
        selected = source
        send(.selected(source, panel.windowNumber))
    }
}

#if !COPILOT_CAPTURE_TEST
private let launch: Void = MainActor.assumeIsolated {
    let args = CommandLine.arguments
    guard #available(macOS 15.2, *), args.count == 5, args[1] == "--parent-pid",
          let parent = pid_t(args[2]), parent > 1, parent == getppid(), args[3] == "--agent", validAgent(args[4])
        else { exit(2) }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let share = Share(agent: args[4], parent: parent)
    share.start()
    withExtendedLifetime(share) { app.run() }
}
#endif
