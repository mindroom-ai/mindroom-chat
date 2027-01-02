import AppKit
import Darwin
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

struct ShareWindow: Equatable {
    var id: CGWindowID
    var pid: pid_t
    var appId: String
    var birth: UInt64
    var frame: CGRect
    var appName = "App"

    func sameOwner(as other: Self) -> Bool {
        id == other.id && pid == other.pid && appId == other.appId && birth == other.birth
    }
}

struct ShareDisplay: Equatable {
    let id: CGDirectDisplayID
    var frame: CGRect
}

enum ShareSource: Equatable {
    case window(ShareWindow), display(ShareDisplay)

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

enum PreflightFailure: String, Error {
    case noWindows = "no-windows", unverified
}

func preflight(_ scene: ShareScene?) -> Result<ShareScene, PreflightFailure> {
    guard let scene, !scene.isPrivate else { return .failure(.unverified) }
    guard !scene.windows.isEmpty || !scene.displays.isEmpty else { return .failure(scene.missingBirth ? .unverified : .noWindows) }
    return .success(scene)
}

enum ShareMode: String {
    case stills
    case openAILiveVideo = "openai_live_video"
}

enum Reply {
    case selected(ShareSource, Int, ShareMode), frame(Data), paused, unavailable, preflight(PreflightFailure), stop

    var line: Data {
        let object: [String: Any]
        switch self {
        case .selected(let source, let hud, let mode):
            object = ["type": "selected", "source": source.wire, "windowIds": [hud], "mode": mode.rawValue]
        case .frame(let bytes) where (1...1_400_000).contains(bytes.count):
            object = ["type": "frame", "jpeg": bytes.base64EncodedString()]
        case .frame, .paused: object = ["type": "paused"]
        case .preflight(let reason): object = ["type": "unavailable", "reason": reason.rawValue]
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

func authOwner(_ bundle: String?) -> Bool {
    guard let id = bundle?.lowercased() else { return false }
    return ["com.apple.securityagent", "com.apple.localauthentication", "com.apple.loginwindow"]
        .contains { id.hasPrefix($0) }
}

func privateOwner(_ bundle: String?) -> Bool {
    guard let id = bundle?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !id.isEmpty else { return true }
    return authOwner(id) || id.hasPrefix("com.apple.keychainaccess") || passwordManager(id)
}

func excludedDisplayOwner(_ bundle: String?) -> Bool {
    // The meeting helper's panel is private even on macOS versions that ignore its sharingType.
    privateOwner(bundle) || bundle == "chat.mindroom.meeting-helper"
}

private func passwordManager(_ id: String) -> Bool {
    ["com.apple.passwords", "com.1password", "com.agilebits.onepassword", "com.bitwarden", "org.keepassxc",
     "com.dashlane", "me.proton.pass", "in.sinew.enpass", "com.lastpass", "com.callpod.keeper",
     "com.nordsec.nordpass"].contains { id.hasPrefix($0) }
}

// Never show window titles or thumbnails. Strip line and directional controls from app names.
func displayAppName(_ label: String?, bundle: String) -> String {
    let scalars = (label ?? "").unicodeScalars.prefix(160).filter {
        !CharacterSet.controlCharacters.contains($0) && !CharacterSet.newlines.contains($0)
    }
    let name = String(String.UnicodeScalarView(scalars)).trimmingCharacters(in: .whitespaces)
    return String((name.isEmpty ? bundle : name).prefix(64))
}

struct ShareChoice: Equatable {
    let source: ShareSource
    let title, detail: String
    var stack: [CGWindowID] = [] // Revalidate coincident windows even if the visible ordinal hasn't changed.
}

struct ShareScene {
    let windows: [ShareWindow]
    let displays: [ShareDisplay]
    var visibleOwners: [String]
    var excludedApps: [SCRunningApplication] = []
    var protectedWindows: [CGWindowID: (pid: pid_t, frame: CGRect)] = [:]
    var missingBirth = false
    let content: SCShareableContent?
    var isPrivate: Bool { visibleOwners.contains(where: authOwner) }
    var excludedPIDs: Set<pid_t> { Set(excludedApps.map(\.processID)) }

    func displayExceptions(_ display: ShareDisplay) -> Set<CGWindowID> {
        let pids = excludedPIDs
        return Set(protectedWindows.compactMap { id, window in
            display.frame.intersects(window.frame) && !pids.contains(window.pid) ? id : nil
        })
    }

    init(windows: [ShareWindow], displays: [ShareDisplay], visibleOwners: [String] = [], content: SCShareableContent? = nil) {
        self.windows = windows.filter { $0.id > 0 && $0.pid > 0 && !privateOwner($0.appId) }
        self.displays = displays
        self.visibleOwners = visibleOwners + windows.map(\.appId)
        self.content = content
    }

    var choices: [ShareChoice] {
        func size(_ frame: CGRect) -> String { "\(Int(frame.width)) × \(Int(frame.height))" }
        // ScreenCaptureKit need not return displays in the same order on confirmation.
        let screens = displays.sorted { ($0.frame.minX, $0.frame.minY, $0.id) < ($1.frame.minX, $1.frame.minY, $1.id) }
        let apps = Dictionary(grouping: windows, by: \.appId)
        let stacks = apps.mapValues { Dictionary(grouping: $0, by: { NSValue(rect: $0.frame) }).mapValues { $0.map(\.id) } }
        let placed = windows.map { window in
            var display = "", region = ""
            let center = CGPoint(x: window.frame.midX, y: window.frame.midY)
            if let index = screens.firstIndex(where: { $0.frame.contains(center) }) {
                let screen = screens[index].frame
                if screens.count > 1 { display = " · Display \(index + 1)" }
                // ScreenCaptureKit coordinates run down from the top of the display.
                if center.y < screen.midY - screen.height / 6 { region = "Top" }
                if center.y > screen.midY + screen.height / 6 { region = "Bottom" }
                if center.x < screen.midX - screen.width / 6 { region += region.isEmpty ? "Left" : " left" }
                if center.x > screen.midX + screen.width / 6 { region += region.isEmpty ? "Right" : " right" }
            }
            let suffix = display + " · " + size(window.frame)
            return (window: window, region: region, suffix: suffix, key: window.appId + " · " + region + suffix)
        }
        let counts = Dictionary(grouping: placed, by: \.key).mapValues(\.count)
        var seen: [String: Int] = [:]
        var rows = placed.compactMap { item -> ShareChoice? in
            let window = item.window, app = window.appId
            guard let count = apps[app]?.count,
                  let stack = stacks[app]?[NSValue(rect: window.frame)] else { return nil }
            let position = seen[app, default: 0] + 1
            seen[app] = position
            var title = window.appName
            var detail = count == 1 ? "Window" : "Window \(position) of \(count), front to back"
            if !item.region.isEmpty {
                if count > 1 { title += " · " + item.region } else { detail += " · " + item.region }
            }
            if counts[item.key, default: 0] > stack.count {
                title += " at \(Int(window.frame.minX)), \(Int(window.frame.minY))"
            }
            return ShareChoice(source: .window(window), title: title, detail: detail + item.suffix, stack: stack)
        }
        for (index, display) in screens.enumerated() {
            let main = display.frame.origin == .zero && displays.count > 1 ? " · Main" : ""
            rows.append(ShareChoice(source: .display(display), title: "Display \(index + 1)" + main,
                                    detail: "Whole display · " + size(display.frame)))
        }
        return rows
    }

    func canStart(_ choice: ShareChoice) -> Bool {
        guard !isPrivate, included(choice.source) != nil else { return false }
        return choices.contains(choice)
    }

    // nil means the approved source is gone. A display never has a window inclusion list.
    func included(_ source: ShareSource) -> [ShareWindow]? {
        switch source {
        case .window(let selected):
            let matches = windows.filter { selected.sameOwner(as: $0) }
            return matches.count == 1 ? matches : nil
        case .display(let selected):
            guard displays.contains(selected) else { return nil }
            return []
        }
    }
}

@MainActor
func protectedFrame<Image>(_ source: ShareSource, read: () async throws -> ShareScene,
                           capture: (ShareScene, [ShareWindow]) async throws -> Image,
                           encode: (Image) -> Data?, active: () -> Bool, pace: () async -> Void = {}) async -> Reply {
    func checked(_ scene: ShareScene) throws -> [ShareWindow] {
        guard !scene.isPrivate else { throw Uncertain.privacy }
        guard let windows = scene.included(source) else { throw Uncertain.sourceLost }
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
            // Never send a display frame captured with an outdated privacy filter.
            if case .display(let display) = source,
               before.excludedPIDs != after.excludedPIDs || before.displayExceptions(display) != after.displayExceptions(display) {
                continue
            }
            guard let bytes = encode(image) else { return .paused }
            return active() ? .frame(bytes) : .stop
        }
        return .unavailable
    } catch Uncertain.sourceLost { return .unavailable }
    catch { return .paused }
}

func fittedSize(_ size: CGSize, maxHeight: CGFloat = 1280) -> CGSize? {
    guard size.width.isFinite, size.height.isFinite, size.width >= 1, size.height >= 1 else { return nil }
    let scale = min(1, 1280 / size.width, maxHeight / size.height)
    func even(_ value: CGFloat) -> CGFloat { max(2, 2 * floor(value * scale / 2)) }
    return CGSize(width: even(size.width), height: even(size.height))
}

func jpeg(_ image: CGImage) -> Data? {
    let bytes = NSMutableData()
    guard image.width <= 1280, image.height <= 1280,
          let writer = CGImageDestinationCreateWithData(bytes, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(writer, image, [kCGImageDestinationLossyCompressionQuality: 0.78] as CFDictionary)
    return CGImageDestinationFinalize(writer) ? bytes as Data : nil
}

private enum Uncertain: Error { case privacy, sourceLost }

func sessionReady(_ session: [String: Any]?, frontmost: String?) -> Bool {
    unlocked(session) && !authOwner(frontmost)
}

@MainActor
private func sessionReady() -> Bool {
    CGPreflightScreenCaptureAccess() && sessionReady(CGSessionCopyCurrentDictionary() as? [String: Any],
        frontmost: NSWorkspace.shared.frontmostApplication?.bundleIdentifier)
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

// AppKit can omit launchDate, even for a regular app. Pin the same kernel identity on every read.
func processBirth(_ pid: pid_t) -> UInt64? {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    guard pid > 1, proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size,
          info.pbi_pid == UInt32(pid), info.pbi_uid == getuid(), info.pbi_start_tvsec > 0,
          info.pbi_start_tvsec < UInt64.max / 1_000_000, info.pbi_start_tvusec < 1_000_000 else { return nil }
    return info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec
}

typealias WindowApp = (bundle: String, regular: Bool, name: String?)

func classifyWindows(_ raw: [[String: Any]], shareable: [ScreenWindow], displays: [ShareDisplay],
                     ownPID: pid_t, content: SCShareableContent? = nil, birth: (pid_t) -> UInt64? = processBirth,
                     application: (pid_t) -> WindowApp?) throws -> ShareScene {
    guard Set(displays.map(\.id)).count == displays.count else { throw Uncertain.privacy }
    let normal = NSWindow.Level.normal.rawValue
    var visible: [String] = []
    var hidden = Set<CGWindowID>()
    var owners: [CGWindowID: pid_t] = [:]
    var normalIDs: [CGWindowID] = []
    var apps: [pid_t: WindowApp] = [:]
    var protectedWindows: [CGWindowID: (pid: pid_t, frame: CGRect)] = [:]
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
        guard let sharing = info[kCGWindowSharingState as String] as? UInt32 else { throw Uncertain.privacy }
        if sharing == CGWindowSharingType.none.rawValue { protectedWindows[id] = (pid, frame) }
        guard let app = apps[pid] ?? application(pid) else { continue }
        apps[pid] = app
        visible.append(app.bundle)
        if layer == normal && protectedWindows[id] == nil { normalIDs.append(id) }
    }
    var byID: [CGWindowID: ScreenWindow] = [:]
    for window in shareable where window.onScreen && !window.frame.isEmpty {
        guard window.id > 0, byID.updateValue(window, forKey: window.id) == nil else { throw Uncertain.privacy }
        if let pid = window.pid, let owner = owners[window.id], pid != owner { throw Uncertain.privacy }
        guard !hidden.contains(window.id), window.pid != ownPID else { continue }
        if let bundle = window.appId { visible.append(bundle) }
    }
    // CG's on-screen list is front to back. SCK's order need not agree.
    var births: [pid_t: UInt64] = [:]
    let windows = normalIDs.compactMap { id -> ShareWindow? in
        guard let window = byID[id], window.layer == normal, window.frame.width > 1, window.frame.height > 1,
              let pid = window.pid, owners[id] == pid, let app = apps[pid], app.regular,
              window.appId == app.bundle, !privateOwner(app.bundle),
              app.bundle.range(of: #"\A[A-Za-z0-9._-]{1,255}\z"#, options: .regularExpression) != nil else { return nil }
        // Cache failures too. Omit only that app's candidates, never its privacy observations.
        if births[pid] == nil { births[pid] = birth(pid) ?? 0 }
        guard let identity = births[pid], identity > 0 else { return nil }
        return ShareWindow(id: id, pid: pid, appId: app.bundle, birth: identity, frame: window.frame,
                           appName: displayAppName(app.name, bundle: app.bundle))
    }
    var scene = ShareScene(windows: windows, displays: displays, visibleOwners: visible, content: content)
    scene.protectedWindows = protectedWindows
    scene.missingBirth = births.values.contains(0)
    return scene
}

@available(macOS 15.2, *) @MainActor
private func inspect() async throws -> ShareScene {
    guard sessionReady() else { throw Uncertain.privacy }
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    // CG also sees non-shareable windows, including system authentication UI.
    guard let raw = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[String: Any]] else { throw Uncertain.privacy }
    let shareable = content.windows.map { window in
        ScreenWindow(id: window.windowID, pid: window.owningApplication?.processID,
                     appId: window.owningApplication?.bundleIdentifier, layer: window.windowLayer,
                     frame: window.frame, onScreen: window.isOnScreen)
    }
    let displays = content.displays.filter { CGDisplayIsActive($0.displayID) != 0 }
        .map { ShareDisplay(id: $0.displayID, frame: $0.frame) }
    var scene = try classifyWindows(raw, shareable: shareable, displays: displays,
                                    ownPID: getpid(), content: content) { pid in
        guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated,
              let bundle = app.bundleIdentifier else { return nil }
        return (bundle, app.activationPolicy == .regular, app.localizedName)
    }
    scene.excludedApps = content.applications.filter { $0.processID == getpid() || excludedDisplayOwner($0.bundleIdentifier) }
    guard sessionReady() else { throw Uncertain.privacy }
    return scene
}

@available(macOS 15.2, *) @MainActor
private func photograph(_ source: ShareSource, _ scene: ShareScene, _ included: [ShareWindow]) async throws -> CGImage {
    guard let content = scene.content else { throw Uncertain.privacy }
    let filter: SCContentFilter
    let maxHeight: CGFloat
    switch source {
    case .window:
        guard let pinned = included.first,
              let window = content.windows.first(where: { $0.windowID == pinned.id }) else { throw Uncertain.privacy }
        filter = SCContentFilter(desktopIndependentWindow: window)
        guard filter.includedWindows.map(\.windowID) == [pinned.id] else { throw Uncertain.privacy }
        maxHeight = 1280
    case .display(let selected):
        guard CGDisplayIsActive(selected.id) != 0,
              let display = content.displays.first(where: { $0.displayID == selected.id }) else { throw Uncertain.sourceLost }
        let protectedIDs = scene.displayExceptions(selected)
        let exceptions = content.windows.filter { protectedIDs.contains($0.windowID) }
        // A window we cannot explicitly exclude is not safe to capture. Exceptions must not
        // belong to an excluded application, because ScreenCaptureKit would add them back.
        guard Set(exceptions.map(\.windowID)) == protectedIDs else { throw Uncertain.privacy }
        filter = SCContentFilter(display: display, excludingApplications: scene.excludedApps, exceptingWindows: exceptions)
        filter.includeMenuBar = true
        guard filter.includedDisplays.map(\.displayID) == [selected.id], filter.includeMenuBar,
              protectedIDs.isDisjoint(with: filter.includedWindows.map(\.windowID)) else { throw Uncertain.privacy }
        maxHeight = 720
    }
    let scale = CGFloat(filter.pointPixelScale)
    guard let size = fittedSize(CGSize(width: filter.contentRect.width * scale, height: filter.contentRect.height * scale),
                                maxHeight: maxHeight) else { throw Uncertain.privacy }
    let config = SCStreamConfiguration()
    config.width = Int(size.width)
    config.height = Int(size.height)
    config.capturesAudio = false
    config.showsCursor = false
    config.ignoreShadowsDisplay = true
    config.ignoreShadowsSingleWindow = true
    if case .window = source { config.includeChildWindows = false }
    guard sessionReady() else { throw Uncertain.privacy }
    return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
}

func validAgent(_ agent: String) -> Bool {
    agent.utf8.count <= 255 && agent.range(of: #"\A@[A-Za-z0-9._=+/-]+:[A-Za-z0-9.\[\]:-]+\z"#,
                                          options: .regularExpression) != nil
}

struct MouseEdge {
    var number, pid, state, tag: Int64
    var clicks: Int
    var held: Bool
    var timestamp: TimeInterval
    var physical: Bool {
        // Mouse event numbers are opaque signed IDs that must match exactly across both edges.
        number != 0 && pid == 0 && state == CGEventSourceStateID.hidSystemState.rawValue && tag == 0 && clicks == 1
    }
}

struct ClickGate {
    var visibleSince: TimeInterval = .infinity
    private var down: MouseEdge?
    mutating func press(_ edge: MouseEdge?) -> Bool {
        down = nil
        guard let edge, edge.physical, edge.held, edge.timestamp >= visibleSince + 0.35 else { return false }
        down = edge
        return true
    }
    mutating func release(_ edge: MouseEdge?) -> Bool {
        defer { down = nil }
        guard let down, let edge, edge.physical, !edge.held, edge.number == down.number else { return false }
        return edge.timestamp > down.timestamp && edge.timestamp - down.timestamp <= 5
    }
}

// No target/action, key equivalent or default. Only a matched pair of physical edges can advance either step.
@MainActor private final class PhysicalButton: NSButton {
    var accept, reject: (() -> Void)?
    var gate = ClickGate()
    private var hover = false { didSet { needsDisplay = true } }

    private func edge(_ event: NSEvent, _ type: CGEventType) -> MouseEdge? {
        // HID state is live, not part of the event. Sample it before AppKit layout and hit testing.
        let held = CGEventSource.buttonState(.hidSystemState, button: .left)
        guard let window, event.window === window, window.isVisible, window.isOnActiveSpace,
              window.occlusionState.contains(.visible), event.buttonNumber == 0,
              event.modifierFlags.intersection([.command, .option, .control, .shift]).isEmpty,
              bounds.intersection(visibleRect).contains(convert(event.locationInWindow, from: nil)),
              let cg = event.cgEvent, cg.type == type else { return nil }
        return MouseEdge(number: cg.getIntegerValueField(.mouseEventNumber),
                         pid: cg.getIntegerValueField(.eventSourceUnixProcessID),
                         state: cg.getIntegerValueField(.eventSourceStateID),
                         tag: cg.getIntegerValueField(.eventSourceUserData), clicks: event.clickCount,
                         held: held, timestamp: event.timestamp)
    }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func performClick(_ sender: Any?) { reject?() }
    override func accessibilityPerformPress() -> Bool { reject?(); return false }
    override func mouseDown(with event: NSEvent) {
        let pressed = gate.press(edge(event, .leftMouseDown))
        isHighlighted = true
        if !pressed { reject?() }
    }
    override func mouseUp(with event: NSEvent) {
        let accepted = gate.release(edge(event, .leftMouseUp))
        isHighlighted = false
        if accepted { accept?() } else { reject?() }
    }
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        guard !isBordered else { return }
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.inVisibleRect, .activeAlways, .mouseEnteredAndExited],
                                      owner: self, userInfo: nil))
    }
    override func mouseEntered(with event: NSEvent) { hover = true }
    override func mouseExited(with event: NSEvent) { hover = false }
    override func draw(_ dirtyRect: NSRect) {
        if isBordered { return super.draw(dirtyRect) }
        NSColor.controlAccentColor.withAlphaComponent(isHighlighted ? 0.22 : hover ? 0.10 : 0).setFill()
        NSBezierPath(roundedRect: bounds.insetBy(dx: 3, dy: 1), xRadius: 8, yRadius: 8).fill()
    }
}

@MainActor private final class StopButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

@available(macOS 15.2, *) @MainActor
private final class Share: NSObject {
    private let agent: String
    private let mediaE2EE: Bool
    private let nativeVideo: Bool
    private let parent: pid_t
    private let picker = NSPanel(contentRect: .zero, styleMask: [.titled, .nonactivatingPanel], backing: .buffered, defer: false)
    private let hint = NSTextField(wrappingLabelWithString: "")
    private let hintIcon = NSImageView()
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

    init(agent: String, parent: pid_t, mediaE2EE: Bool, nativeVideo: Bool = false) {
        self.mediaE2EE = mediaE2EE
        self.nativeVideo = nativeVideo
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
            let result = preflight(try? await inspect())
            guard !stopped else { return }
            switch result {
            case .success(let scene): showChoices(scene)
            case .failure(let reason): finish(.preflight(reason))
            }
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
        case .stop, .unavailable, .preflight: return finish(reply)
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

    private func label(_ text: String, frame: NSRect, in view: NSView, font: NSFont = .systemFont(ofSize: 13),
                       color: NSColor = .labelColor, wrap: NSLineBreakMode = .byWordWrapping) {
        let field = NSTextField(wrappingLabelWithString: text)
        field.frame = frame
        field.font = font
        field.textColor = color
        field.lineBreakMode = wrap
        view.addSubview(field)
    }

    private func instruction(rejected: Bool) {
        hint.stringValue = rejected ? "Click not accepted. Pause, then click once\nwith this Mac’s mouse or trackpad."
                                    : "Use this Mac’s mouse or trackpad.\nRemote clicks won’t work."
        hint.textColor = rejected ? .labelColor : .secondaryLabelColor
        hintIcon.image = NSImage(systemSymbolName: rejected ? "exclamationmark.triangle.fill" : "computermouse",
                                 accessibilityDescription: nil)
        hintIcon.contentTintColor = rejected ? .systemOrange : .secondaryLabelColor
    }

    private func present(_ title: String, body: NSView, buttons: [PhysicalButton], share: PhysicalButton? = nil) {
        let recipient = NSTextField(wrappingLabelWithString: "With \(agent)")
        recipient.font = .systemFont(ofSize: 13)
        recipient.lineBreakMode = .byCharWrapping
        recipient.preferredMaxLayoutWidth = 496
        recipient.frame = NSRect(x: 20, y: body.frame.height + 82, width: 496, height: ceil(recipient.intrinsicContentSize.height))
        let view = NSView(frame: NSRect(x: 0, y: 0, width: 536, height: recipient.frame.maxY + 44))
        view.addSubview(recipient)
        label(title, frame: NSRect(x: 20, y: recipient.frame.maxY + 4, width: 380, height: 26), in: view,
              font: .systemFont(ofSize: 19, weight: .semibold))
        let audio = NSTextField(labelWithString: "No system audio")
        audio.frame = NSRect(x: 404, y: recipient.frame.maxY + 8, width: 116, height: 18)
        audio.font = .systemFont(ofSize: 13)
        audio.textColor = .secondaryLabelColor
        audio.alignment = .right
        view.addSubview(audio)
        body.setFrameOrigin(NSPoint(x: 20, y: 66))
        view.addSubview(body)
        hintIcon.frame = NSRect(x: 22, y: 23, width: 20, height: 20)
        hint.frame = NSRect(x: 48, y: 16, width: 266, height: 34)
        hint.font = .systemFont(ofSize: 12)
        instruction(rejected: false)
        view.addSubview(hintIcon)
        view.addSubview(hint)
        let cancel = StopButton(title: "Cancel", target: self, action: #selector(stop))
        cancel.keyEquivalent = "\u{1b}"
        cancel.controlSize = .large
        cancel.frame = NSRect(x: share == nil ? 426 : 320, y: 15, width: 92, height: 36)
        view.addSubview(cancel)
        if let share { view.addSubview(share) }
        picker.setContentSize(view.frame.size)
        picker.contentView = view
        if !picker.isVisible { picker.center() }
        picker.displayIfNeeded()
        picker.orderFrontRegardless()
        let now = ProcessInfo.processInfo.systemUptime
        for button in buttons {
            button.reject = { [weak self] in self?.instruction(rejected: true) }
            button.gate.visibleSince = now
        }
    }

    private func row(_ choice: ShareChoice, frame: NSRect, in view: NSView, selectable: Bool) {
        let row = NSView(frame: frame)
        let icon = NSImageView(frame: NSRect(x: 14, y: 14, width: 26, height: 26))
        let symbol: String
        switch choice.source {
        case .window: symbol = "macwindow"
        case .display: symbol = "display"
        }
        icon.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
        icon.symbolConfiguration = .init(pointSize: 19, weight: .medium)
        icon.contentTintColor = .controlAccentColor
        row.addSubview(icon)
        label(choice.title, frame: NSRect(x: 50, y: 27, width: 390, height: 19), in: row,
              font: .systemFont(ofSize: 14, weight: .semibold))
        label(choice.detail, frame: NSRect(x: 50, y: 8, width: 390, height: 17), in: row,
              font: .systemFont(ofSize: 12), color: .secondaryLabelColor)
        if selectable {
            let arrow = NSImageView(frame: NSRect(x: frame.width - 34, y: 19, width: 16, height: 16))
            arrow.image = NSImage(systemSymbolName: "chevron.right", accessibilityDescription: nil)
            arrow.contentTintColor = .secondaryLabelColor
            row.addSubview(arrow)
        }
        view.addSubview(row)
    }

    private func showChoices(_ scene: ShareScene) {
        picker.title = "MindRoom Chat"
        picker.hidesOnDeactivate = false
        picker.level = .modalPanel
        picker.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        let choices = scene.choices
        let rowHeight: CGFloat = 54
        let height = CGFloat(choices.count) * rowHeight
        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 496, height: min(5 * rowHeight, height)))
        if height > scroll.frame.height {
            scroll.scrollerStyle = .legacy // Keep the scroll affordance visible without cutting through a row.
            scroll.hasVerticalScroller = true
        }
        scroll.backgroundColor = .controlBackgroundColor
        scroll.wantsLayer = true
        scroll.layer?.cornerRadius = 12
        scroll.layer?.masksToBounds = true
        let list = NSView(frame: NSRect(x: 0, y: 0, width: scroll.contentSize.width, height: height))
        scroll.documentView = list
        var buttons: [PhysicalButton] = []
        for (index, choice) in choices.enumerated() {
            let frame = NSRect(x: 0, y: height - CGFloat(index + 1) * rowHeight, width: list.frame.width, height: rowHeight)
            row(choice, frame: frame, in: list, selectable: true)
            // One hit target across the entire row, including both labels and the icon.
            let button = PhysicalButton(frame: frame)
            button.isBordered = false
            button.clipsToBounds = true // Otherwise the tracking area can span the entire scroll viewport.
            button.setAccessibilityLabel("\(choice.title), \(choice.detail)")
            button.accept = { [weak self] in self?.confirm(choice) }
            list.addSubview(button)
            buttons.append(button)
        }
        list.scroll(NSPoint(x: 0, y: height - scroll.frame.height))
        present("Choose what to share", body: scroll, buttons: buttons)
    }

    private func confirm(_ choice: ShareChoice) {
        let title, detail, subject: String
        let liveOption: CGFloat = nativeVideo ? 118 : 0
        switch choice.source {
        case .window:
            title = "Share this window?"
            detail = "This whole window, including future changes and content behind other windows."
            subject = "this window"
        case .display:
            title = "Share this whole display?"
            detail = "The whole display: menu bar, notifications and newly opened windows. Sensitive content can still appear. Close private apps or share one window instead."
            subject = "this whole display"
        }
        let warning: CGFloat = mediaE2EE ? 0 : 40
        let disclosure = liveOption + warning
        let body = NSView(frame: NSRect(x: 0, y: 0, width: 496, height: 136 + disclosure))
        row(choice, frame: NSRect(x: 0, y: 82 + disclosure, width: 496, height: 54), in: body, selectable: false)
        label(detail, frame: NSRect(x: 0, y: 32 + disclosure, width: 496, height: 40), in: body)
        label("Viewing may expose sensitive text. No control is granted.",
              frame: NSRect(x: 0, y: 4 + disclosure, width: 496, height: 20), in: body, font: .systemFont(ofSize: 13, weight: .medium))
        if !mediaE2EE {
            label("This call isn’t end-to-end encrypted. The call server can see what you share and hear call audio.",
                  frame: NSRect(x: 0, y: liveOption, width: 496, height: warning), in: body, font: .systemFont(ofSize: 13, weight: .medium))
        }

        func approval(_ title: String, mode: ShareMode, frame: NSRect) -> PhysicalButton {
            let button = PhysicalButton(frame: frame)
            button.title = title
            button.controlSize = .large
            button.bezelStyle = .rounded
            button.accept = { [weak self] in
                guard let self else { return }
                self.picker.orderOut(nil)
                Task {
                    guard !self.stopped, let current = try? await inspect(), !self.stopped,
                          current.canStart(choice) else { return self.unavailable() }
                    await self.begin(choice.source, mode: mode)
                }
            }
            return button
        }

        let stills = approval("Share stills", mode: .stills, frame: NSRect(x: 416, y: 15, width: 102, height: 36))
        stills.bezelColor = .controlAccentColor
        var buttons = [stills]
        if liveOption > 0 {
            let divider = NSBox(frame: NSRect(x: 0, y: 112, width: 496, height: 1))
            divider.boxType = .separator
            body.addSubview(divider)
            label("OpenAI live view", frame: NSRect(x: 0, y: 80, width: 330, height: 22), in: body,
                  font: .systemFont(ofSize: 15, weight: .semibold))
            label("OpenAI can watch \(subject) as it changes, even during silence. Stop ends the live view, not the call. OpenAI can still use what it already saw in this conversation.",
                  frame: NSRect(x: 0, y: 0, width: 330, height: 74), in: body, color: .secondaryLabelColor)
            let live = approval("Start live view", mode: .openAILiveVideo, frame: NSRect(x: 350, y: 52, width: 146, height: 36))
            body.addSubview(live)
            buttons.append(live)
        }
        present(title, body: body, buttons: buttons, share: stills)
    }

    private func begin(_ source: ShareSource, mode: ShareMode) async {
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
        // The call panel, not this local Stop control, knows whether the agent admitted a sample.
        let target: String
        switch source {
        case .window: target = "window"
        case .display: target = "whole display"
        }
        let status = mode == .openAILiveVideo ? "OpenAI live view controls: \(target)" : "Stills controls: \(target)"
        label("\(status)\n\(agent)", frame: NSRect(x: 14, y: 0, width: 434, height: height - 8), in: view,
              font: .monospacedSystemFont(ofSize: 13, weight: .medium), wrap: .byCharWrapping)
        let stop = StopButton(title: "Stop", target: self, action: #selector(stop))
        stop.bezelColor = .systemRed
        stop.frame = NSRect(x: 448, y: (height - 32) / 2, width: 86, height: 32)
        view.addSubview(stop)
        panel.orderFrontRegardless()
        // Let AppKit report the initial exposure before authorizing publication.
        if !active { try? await Task.sleep(for: .seconds(frameInterval)) }
        guard active, sessionReady(), panel.windowNumber > 0 else { return unavailable() }
        selected = source
        send(.selected(source, panel.windowNumber, mode))
    }
}

func shareLaunchFlags(_ args: [String]) -> (mediaE2EE: Bool, nativeVideo: Bool)? {
    switch args {
    case []: return (true, false)
    case ["--no-media-e2ee"]: return (false, false)
    case ["--native-video"]: return (true, true)
    case ["--no-media-e2ee", "--native-video"]: return (false, true)
    default: return nil
    }
}

#if !COPILOT_CAPTURE_TEST
private let launch: Void = MainActor.assumeIsolated {
    let args = CommandLine.arguments
    guard #available(macOS 15.2, *), args.count >= 5,
          args[1] == "--parent-pid",
          let parent = pid_t(args[2]), parent > 1, parent == getppid(), args[3] == "--agent", validAgent(args[4]),
          let flags = shareLaunchFlags(Array(args.dropFirst(5)))
        else { exit(2) }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let share = Share(agent: args[4], parent: parent, mediaE2EE: flags.mediaE2EE, nativeVideo: flags.nativeVideo)
    share.start()
    withExtendedLifetime(share) { app.run() }
}
#endif
