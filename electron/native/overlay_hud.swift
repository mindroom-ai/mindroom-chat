import AppKit
import QuartzCore

private func plain(_ text: String, limit: Int) -> String? {
    let forbidden = CharacterSet.controlCharacters.union(.newlines)
    let clean = String(text.unicodeScalars.filter { !forbidden.contains($0) }).trimmingCharacters(in: .whitespaces)
    return clean.isEmpty || clean.unicodeScalars.count > limit ? nil : clean
}

struct Draw: Decodable {
    let id: String
    let ttlMs: Int?
    let primitives: [Primitive]
}

struct Confirmation: Decodable {
    let requestId, summary: String
    let detail: String?
    let x, y: CGFloat
    let timeoutMs: Int
    // Never lengthen a shorter remaining helper deadline.
    var duration: Int { min(60000, timeoutMs) }
    var valid: Bool {
        duration > 0 && plain(summary, limit: 120) == summary &&
            (detail.map { plain($0, limit: 160) == $0 } ?? true)
    }
}

// overlay_windows wire order: Electron treats only the final two panels as interactive.
func overlayWindowIds(canvases: [Int], close: Int, confirmation: Int) -> [Int] {
    canvases + [close, confirmation]
}

@MainActor
protocol OverlaySurface: AnyObject {
    var stopWindows: [CGWindowID] { get set }
    func prepare() -> [Int]
    func add(_ draw: Draw, dismiss: @escaping () -> Void) -> Bool
    func remove(_ id: String, animated: Bool)
    func show(_ prompt: Confirmation, decide: @escaping (Bool) -> Void) -> Bool
    func hideConfirmation()
}

// Only the surface can originate a click. All lifetimes, including queued callbacks,
// are serialized here with stdin, topology changes and expiry on the main queue.
@MainActor
final class OverlaySession: NSObject {
    private let surface: OverlaySurface
    private let emit: ([String: Any]) -> Void
    private var groups: [(id: String, token: UUID, cancel: () -> Void)] = []
    private var pending: (id: String, deadline: Double, cancel: () -> Void)?
    private var recent: [String] = []
    var now = { ProcessInfo.processInfo.systemUptime }
    var schedule: (Int, @escaping () -> Void) -> (() -> Void) = { delay, fire in
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + .milliseconds(delay))
        timer.setEventHandler(handler: fire)
        timer.resume()
        return { timer.cancel() }
    }

    init(surface: OverlaySurface, emit: @escaping ([String: Any]) -> Void) {
        self.surface = surface
        self.emit = emit
    }

    @objc func invalidate(_ note: Notification? = nil) {
        for group in groups { remove(group.id, reason: "failed") }
        if let pending { resolve(pending.id, "cancel") }
    }

    func install() -> Bool {
        invalidate()
        let ids = surface.prepare()
        guard (3...32).contains(ids.count), Set(ids).count == ids.count,
              ids.allSatisfy({ $0 > 0 && UInt32(exactly: $0) != nil }) else { return false }
        emit(["type": "overlay_windows", "windowIds": ids])
        return true
    }

    @objc func screensChanged(_ note: Notification) { if !install() { exit(1) } }

    func receive(_ line: Data) {
        guard line.count <= 32768, let object = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
              let type = object["type"] as? String else { return }
        let decoder = JSONDecoder()
        switch type {
        case "stop_windows":
            if let ids = object["windowIds"] as? [CGWindowID], ids.count <= 32, !ids.contains(0) {
                surface.stopWindows = ids
            }
        case "draw":
            guard let id = object["id"] as? String else { return }
            guard pending == nil, id.wholeMatch(of: #/[a-zA-Z0-9_-]{1,64}/#) != nil,
                  let draw = try? decoder.decode(Draw.self, from: line), draw.id == id,
                  (1...10).contains(draw.primitives.count) else { dismissed(id, "failed"); return }
            let token = UUID()
            remove(id)
            guard surface.add(draw, dismiss: { [weak self] in self?.remove(id, token, reason: "user") }) else {
                dismissed(id, "failed"); return
            }
            if groups.count == 20 { remove(groups[0].id, reason: "expired") }
            let timer = schedule(max(1000, min(60000, draw.ttlMs ?? 10000))) { [weak self] in
                self?.remove(id, token, reason: "expired", animated: true)
            }
            groups.append((id, token, timer))
            emit(["type": "annotation_shown", "id": id])
        case "clear":
            if let id = object["id"] as? String { remove(id, animated: true) }
            else if object["id"] == nil { for group in groups { remove(group.id, animated: true) } }
        case "confirm_show":
            guard let id = object["requestId"] as? String else { return }
            if id == pending?.id { resolve(id, "cancel"); return }
            let uuid = id.replacingOccurrences(of: "-", with: "").lowercased()
            guard pending == nil, (UUID(uuidString: id) != nil || id.utf8.count == 32),
                  uuid.wholeMatch(of: #/[a-f0-9]{12}4[a-f0-9]{3}[89ab][a-f0-9]{15}/#) != nil,
                  !recent.contains(uuid), let prompt = try? decoder.decode(Confirmation.self, from: line),
                  prompt.requestId == id, prompt.valid else { result(id, "cancel"); return }
            recent.append(uuid)
            if recent.count > 256 { recent.removeFirst() }
            let deadline = now() + Double(prompt.duration) / 1000
            guard surface.show(prompt, decide: { [weak self] approve in
                self?.resolve(id, approve ? "approve" : "cancel")
            }) else { result(id, "cancel"); return }
            let timer = schedule(prompt.duration) { [weak self] in self?.resolve(id, "timeout") }
            pending = (id, deadline, timer)
        case "confirm_cancel":
            if let id = object["requestId"] as? String { resolve(id, "cancel") }
        case "quit": exit(0)
        default: break
        }
    }

    private func remove(_ id: String, _ token: UUID? = nil, reason: String? = nil, animated: Bool = false) {
        guard let index = groups.firstIndex(where: { $0.id == id && (token == nil || $0.token == token) }) else { return }
        groups.remove(at: index).cancel()
        surface.remove(id, animated: animated)
        if let reason { dismissed(id, reason) }
    }
    private func dismissed(_ id: String, _ reason: String) {
        emit(["type": "annotation_dismissed", "id": id, "reason": reason])
    }
    private func resolve(_ id: String, _ decision: String) {
        guard let active = pending, active.id == id else { return }
        pending = nil
        active.cancel()
        surface.hideConfirmation()
        result(id, decision == "approve" && now() >= active.deadline ? "timeout" : decision)
    }
    private func result(_ id: String, _ decision: String) {
        emit(["type": "confirm_result", "requestId": id, "decision": decision])
    }
}

struct Display {
    let frame, visible: CGRect
    let primaryHeight: CGFloat
    var scale: CGFloat = 2

    func contains(_ x: CGFloat, _ y: CGFloat) -> Bool {
        // Test half-open *Quartz* bounds before reflecting Y, including the top row.
        frame.minX <= x && x < frame.maxX && primaryHeight - frame.maxY <= y && y < primaryHeight - frame.minY
    }
    func local(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
        CGPoint(x: x - frame.minX, y: primaryHeight - y - frame.minY)
    }
    func appKit(_ rect: CGRect) -> CGRect {
        CGRect(x: rect.minX, y: primaryHeight - rect.maxY, width: rect.width, height: rect.height)
    }
    func clamp(_ rect: CGRect) -> CGRect {
        let area = visible.insetBy(dx: 8, dy: 8)
        return CGRect(x: max(area.minX, min(area.maxX - rect.width, rect.minX.rounded())),
                      y: max(area.minY, min(area.maxY - rect.height, rect.minY.rounded())),
                      width: rect.width, height: rect.height)
    }
}

private func ink(_ rgb: Int, alpha: CGFloat = 1) -> CGColor {
    NSColor(srgbRed: CGFloat(rgb >> 16) / 255, green: CGFloat(rgb >> 8 & 255) / 255,
            blue: CGFloat(rgb & 255) / 255, alpha: alpha).cgColor
}

private struct Palette {
    let dark: Bool
    var surface: CGColor { ink(dark ? 0x202329 : 0xf8fafc, alpha: 0.98) }
    var text: CGColor { ink(dark ? 0xf8fafc : 0x172033) }
    var muted: CGColor { ink(dark ? 0xc1c9d5 : 0x475569) }
}

private func caption(_ text: String, _ color: CGColor, width: CGFloat, scale: CGFloat,
                     size: CGFloat = 12.5, wrap: Bool = false) -> CATextLayer {
    let string = NSAttributedString(string: text, attributes: [
        .font: NSFont.systemFont(ofSize: size, weight: .medium), .foregroundColor: NSColor(cgColor: color)!
    ])
    let layer = CATextLayer()
    layer.string = string
    layer.contentsScale = scale
    layer.isWrapped = wrap
    layer.truncationMode = wrap ? .none : .end
    let measured = string.boundingRect(with: CGSize(width: wrap ? width : 10000, height: 10000),
                                       options: [.usesLineFragmentOrigin, .usesFontLeading])
    layer.frame = CGRect(x: 0, y: 0, width: wrap ? width : min(width, ceil(measured.width) + 2),
                         height: ceil(measured.height) + 2)
    return layer
}

private func animate(_ layer: CALayer, _ key: String, from: Double, to: Double, seconds: Double) {
    let animation = CABasicAnimation(keyPath: key)
    animation.fromValue = from
    animation.toValue = to
    animation.duration = seconds
    animation.timingFunction = CAMediaTimingFunction(name: seconds > 1 ? .linear : .easeOut)
    layer.add(animation, forKey: key)
}

struct Primitive: Decodable {
    enum Kind: String, Decodable { case rect, circle, arrow, label }
    enum Color: String, Decodable {
        case blue, amber, red, green, violet, neutral
        var rgb: Int {
            switch self {
            case .blue: return 0x398bff
            case .amber: return 0xf59e0b
            case .red: return 0xef4444
            case .green: return 0x22c55e
            case .violet: return 0xa78bfa
            case .neutral: return 0x94a3b8
            }
        }
    }
    let kind: Kind
    let color: Color?
    let text: String?
    let x, y, width, height, cx, cy, r, x1, y1, x2, y2, strokeWidth, fillAlpha: CGFloat?

    func anchored(in screen: Display) -> Bool {
        switch kind {
        case .rect, .label: return screen.contains(x ?? .nan, y ?? .nan)
        case .circle: return screen.contains(cx ?? .nan, cy ?? .nan)
        case .arrow: return screen.contains(x1 ?? .nan, y1 ?? .nan)
        }
    }

    func render(on screen: Display, dark: Bool, motion: Bool) -> CALayer? {
        let rgb = (color ?? .blue).rgb
        let path = CGMutablePath()
        switch kind {
        case .rect:
            guard let x, let y, let width, let height, width > 0, height > 0, screen.contains(x, y),
                  x + width <= screen.frame.maxX, y + height <= screen.primaryHeight - screen.frame.minY else { return nil }
            let rect = CGRect(origin: screen.local(x, y + height), size: CGSize(width: width, height: height))
            path.addRoundedRect(in: rect, cornerWidth: 6, cornerHeight: 6)
        case .circle:
            guard let cx, let cy, let r, screen.contains(cx, cy) else { return nil }
            let radius = min(600, max(4, r))
            path.addEllipse(in: CGRect(origin: screen.local(cx, cy), size: .zero).insetBy(dx: -radius, dy: -radius))
        case .arrow:
            guard let x1, let y1, let x2, let y2, screen.contains(x1, y1), screen.contains(x2, y2),
                  x1 != x2 || y1 != y2 else { return nil }
            let a = screen.local(x1, y1), b = screen.local(x2, y2)
            let angle = atan2(a.y - b.y, a.x - b.x)
            path.move(to: a)
            path.addLine(to: b)
            for theta in [angle + 0.52, angle - 0.52] {
                path.move(to: b)
                path.addLine(to: CGPoint(x: b.x + 13 * cos(theta), y: b.y + 13 * sin(theta)))
            }
        case .label:
            guard let x, let y, screen.contains(x, y), let text, let clean = plain(text, limit: 160),
                  screen.visible.width > 48, screen.visible.height > 48 else { return nil }
            let palette = Palette(dark: dark)
            let title = caption("Guide  ·  " + clean, palette.text, width: screen.visible.width - 40, scale: screen.scale)
            let layer = CALayer()
            let point = screen.local(x, y)
            let global = CGRect(x: x, y: point.y + screen.frame.minY - 28, width: title.frame.width + 22, height: 28)
            layer.frame = screen.clamp(global).offsetBy(dx: -screen.frame.minX, dy: -screen.frame.minY)
            layer.backgroundColor = palette.surface
            layer.cornerRadius = 14
            layer.borderColor = ink(rgb)
            layer.borderWidth = 1.5
            title.frame.origin = CGPoint(x: 11, y: floor((28 - title.frame.height) / 2))
            layer.addSublayer(title)
            return layer
        }
        let shape = CAShapeLayer()
        // Keep the small vector's backing store local without changing the path's display coordinates.
        let region = path.boundingBoxOfPath.insetBy(dx: -5, dy: -5).integral
        shape.bounds = region
        shape.position = CGPoint(x: region.midX, y: region.midY)
        shape.contentsScale = screen.scale
        shape.path = path
        shape.lineJoin = .round
        shape.lineCap = .round
        shape.lineWidth = max(1, min(8, strokeWidth ?? 2.5))
        shape.strokeColor = ink(rgb)
        shape.fillColor = ink(rgb, alpha: kind == .arrow ? 0 : max(0, min(0.35, fillAlpha ?? 0.1)))
        if motion { animate(shape, "strokeEnd", from: 0, to: 1, seconds: 0.18) }
        return shape
    }
}

// The other two processes keep their Stop panels at .floating. Preserve their
// z-order even between position updates, including while the user drags Stop.
let overlayLevel = NSWindow.Level(rawValue: NSWindow.Level.floating.rawValue - 1)

func clearOfStops(_ rect: CGRect, _ stops: [CGRect]) -> Bool {
    !stops.contains { $0.intersects(rect.insetBy(dx: -6, dy: -6)) }
}

struct ConfirmationPill {
    let layer = CALayer()
    let cancel, approve: CGRect

    init?(_ prompt: Confirmation, on screen: Display, dark: Bool, motion: Bool, stops: [CGRect] = []) {
        let palette = Palette(dark: dark)
        let width = min(352, screen.visible.width - 270)
        guard width >= 140, screen.contains(prompt.x, prompt.y) else { return nil }
        let summary = caption("MindRoom  ·  " + prompt.summary, palette.text, width: width, scale: screen.scale, wrap: true)
        let detail = prompt.detail.map { caption($0, palette.muted, width: width, scale: screen.scale, size: 11.5, wrap: true) }
        let labels = summary.frame.height + (detail.map { $0.frame.height + 2 } ?? 0)
        let height = max(50, labels + 20)
        let y = screen.primaryHeight - prompt.y
        let top = y + 12 + height <= screen.visible.maxY - 8
        let proposed = CGRect(x: prompt.x - (width + 240) / 2, y: top ? y + 12 : y - 12 - height,
                              width: width + 240, height: height)
        guard height + 16 <= screen.visible.height else { return nil }
        let anchor = screen.clamp(proposed)
        let options = [anchor] + stops.flatMap { stop in
            [stop.minY - 8 - height, stop.maxY + 8].map { edge in
                screen.clamp(anchor.offsetBy(dx: 0, dy: edge - anchor.minY))
            }
        }
        guard let safe = options.filter({ clearOfStops($0, stops) }).min(by: {
            abs($0.midY - anchor.midY) < abs($1.midY - anchor.midY)
        }) else { return nil }
        layer.frame = safe
        layer.backgroundColor = palette.surface
        layer.borderColor = palette.muted
        layer.borderWidth = 1
        layer.cornerRadius = 21
        var labelY = floor((height - labels) / 2)
        for label in [detail, summary].compactMap({ $0 }) {
            label.frame.origin = CGPoint(x: 18, y: labelY)
            layer.addSublayer(label)
            labelY += label.frame.height + 2
        }
        let ring = CAShapeLayer()
        ring.frame = layer.bounds
        ring.contentsScale = screen.scale
        ring.path = CGPath(ellipseIn: CGRect(x: width + 25, y: height / 2 - 8, width: 16, height: 16), transform: nil)
        ring.fillColor = nil
        ring.strokeColor = palette.muted
        ring.lineWidth = 2
        layer.addSublayer(ring)
        if motion {
            ring.strokeEnd = 0
            animate(ring, "strokeEnd", from: 1, to: 0, seconds: Double(prompt.duration) / 1000)
        }
        func button(_ title: String, _ frame: CGRect, primary: Bool) {
            let pill = CALayer()
            pill.frame = frame
            pill.cornerRadius = 15
            pill.backgroundColor = primary ? ink(0x1d4ed8) : ink(0x7f8fa2, alpha: 0.18)
            let label = caption(title, primary ? ink(0xffffff) : palette.text, width: frame.width, scale: screen.scale)
            label.frame.origin = CGPoint(x: floor((frame.width - label.frame.width) / 2), y: floor((30 - label.frame.height) / 2))
            pill.addSublayer(label)
            layer.addSublayer(pill)
        }
        cancel = CGRect(x: width + 54, y: floor(height / 2) - 15, width: 94, height: 30)
        approve = CGRect(x: width + 156, y: cancel.minY, width: 74, height: 30)
        button("Cancel (Esc)", cancel, primary: false)
        button("Approve", approve, primary: true)
    }
}

struct MouseEdge {
    let number, pid, state, userData: Int64
    let held: Bool
    let timestamp: Double
    var physical: Bool {
        // Mouse event numbers are opaque signed IDs that must match exactly across both edges.
        number != 0 && pid == 0 && state == Int64(CGEventSourceStateID.hidSystemState.rawValue) && userData == 0
    }
}

struct ClickGate {
    var visibleSince: Double
    private var down: MouseEdge?
    init(visibleSince: Double) { self.visibleSince = visibleSince }
    mutating func press(_ edge: MouseEdge?) {
        down = nil
        guard let edge, edge.physical, edge.held, edge.timestamp >= visibleSince + 0.35 else { return }
        down = edge
    }
    mutating func release(_ edge: MouseEdge?) -> Bool {
        defer { down = nil }
        guard let down, let edge, edge.physical, !edge.held else { return false }
        return edge.number == down.number && edge.timestamp > down.timestamp
    }
}

// No NSButton target/action or accessibilityPerformPress approval path. Check both
// original CGEvents, not just the release or a potentially unrelated currentEvent.
@MainActor
private final class ClickView: NSView {
    var cancel = CGRect.zero, approve = CGRect.zero
    var decide: ((Bool) -> Void)?
    var gate = ClickGate(visibleSince: .infinity)
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        return cancel.contains(local) || approve.contains(local) ? self : nil
    }
    private func approvalEdge(_ event: NSEvent, type: CGEventType) -> MouseEdge? {
        guard let window, event.window === window, window.isVisible, window.isOnActiveSpace,
              window.occlusionState.contains(.visible), approve.contains(convert(event.locationInWindow, from: nil)),
              event.modifierFlags.intersection([.command, .option, .control, .shift]).isEmpty,
              event.buttonNumber == 0, event.clickCount == 1, let cg = event.cgEvent, cg.type == type else { return nil }
        return MouseEdge(number: cg.getIntegerValueField(.mouseEventNumber),
                         pid: cg.getIntegerValueField(.eventSourceUnixProcessID),
                         state: cg.getIntegerValueField(.eventSourceStateID),
                         userData: cg.getIntegerValueField(.eventSourceUserData),
                         held: CGEventSource.buttonState(.hidSystemState, button: .left), timestamp: event.timestamp)
    }
    override func mouseDown(with event: NSEvent) {
        gate.press(approvalEdge(event, type: .leftMouseDown))
        if cancel.contains(convert(event.locationInWindow, from: nil)) { decide?(false) }
    }
    override func mouseUp(with event: NSEvent) {
        if gate.release(approvalEdge(event, type: .leftMouseUp)) { decide?(true) }
    }
}

@MainActor
private final class Panel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    // AppKit must not push the canvas down to fit within the visible (menu-free) frame.
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
    var dark: Bool { effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua }
    init(canvas: Bool = false) {
        super.init(contentRect: CGRect(x: 0, y: 0, width: 20, height: 20), styleMask: [.borderless, .nonactivatingPanel],
                   backing: .buffered, defer: false)
        animationBehavior = .none
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false
        level = overlayLevel
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        isReleasedWhenClosed = false
        ignoresMouseEvents = canvas
        contentView?.wantsLayer = true
    }
    func present(_ view: ClickView, at frame: CGRect) -> Bool {
        setFrame(frame, display: false)
        contentView = view
        displayIfNeeded()
        orderFrontRegardless()
        view.gate.visibleSince = ProcessInfo.processInfo.systemUptime
        return isVisible && isOnActiveSpace
    }
}

@MainActor
private final class NativeSurface: OverlaySurface {
    private let close = Panel(), confirmation = Panel()
    private var screens: [(display: Display, panel: Panel)] = []
    private var groups: [(id: String, display: Display, layers: [CALayer], dismiss: () -> Void)] = []
    private var monitor: Any?
    private var hover: String?
    var stopWindows: [CGWindowID] = [] { didSet { checkStops() } }
    private var watch: DispatchSourceTimer?

    // Metadata only, queried by the specific Control/Share HUD window numbers
    // supplied on our private pipe. No screen enumeration or image capture.
    private func stopFrames() -> [CGRect]? {
        guard let display = screens.first?.display else { return nil }
        var result: [CGRect] = []
        for id in stopWindows {
            guard let info = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]],
                  let record = info.first, record[kCGWindowNumber as String] as? CGWindowID == id,
                  let bounds = record[kCGWindowBounds as String] as? NSDictionary,
                  let rect = CGRect(dictionaryRepresentation: bounds as CFDictionary) else { return nil }
            result.append(display.appKit(rect))
        }
        return result
    }

    private func checkStops() {
        if !confirmation.isVisible && !close.isVisible {
            watch?.cancel()
            watch = nil
            return
        }
        if watch == nil {
            let timer = DispatchSource.makeTimerSource(queue: .main)
            timer.schedule(deadline: .now() + .milliseconds(100), repeating: .milliseconds(100))
            timer.setEventHandler { [weak self] in self?.checkStops() }
            watch = timer
            timer.resume()
        }
        let panel = confirmation.isVisible ? confirmation : close
        if stopFrames().map({ clearOfStops(panel.frame, $0) }) != true {
            // Never relocate an approval target under a moving pointer.
            if panel === close { updateHover() }
            else { (panel.contentView as? ClickView)?.decide?(false) }
        }
    }
    private var motion: Bool { !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    func prepare() -> [Int] {
        guard let primary = NSScreen.screens.first else { return [] }
        var panels = screens.map(\.panel)
        for panel in panels { panel.orderOut(nil); panel.contentView?.layer?.sublayers = nil }
        screens = NSScreen.screens.map { screen in
            let panel = panels.isEmpty ? Panel(canvas: true) : panels.removeFirst()
            panel.setFrame(screen.frame, display: false)
            let display = Display(frame: screen.frame, visible: screen.visibleFrame,
                                  primaryHeight: primary.frame.height, scale: screen.backingScaleFactor)
            return (display, panel)
        }
        for panel in panels { panel.close() }
        return overlayWindowIds(canvases: screens.map { $0.panel.windowNumber },
                                close: close.windowNumber, confirmation: confirmation.windowNumber)
    }

    func add(_ draw: Draw, dismiss: @escaping () -> Void) -> Bool {
        let matches = screens.filter { draw.primitives.first?.anchored(in: $0.display) == true }
        guard matches.count == 1, let (display, panel) = matches.first, let root = panel.contentView?.layer else { return false }
        let dark = panel.dark, animate = motion
        let layers = draw.primitives.compactMap { $0.render(on: display, dark: dark, motion: animate) }
        guard layers.count == draw.primitives.count, panel.frame == display.frame else { return false }
        // Bound the short fade tail even if groups are replaced faster than 220 ms.
        if let current = root.sublayers, current.count + layers.count > 200 {
            for old in current where old.opacity == 0 { old.removeFromSuperlayer() }
        }
        layers.forEach(root.addSublayer)
        panel.displayIfNeeded()
        panel.order(.below, relativeTo: 0) // Keep other floating HUDs (especially Stop) above guidance.
        CATransaction.flush()
        guard panel.isVisible, panel.isOnActiveSpace else {
            layers.forEach { $0.removeFromSuperlayer() }; return false
        }
        groups.append((draw.id, display, layers, dismiss))
        updateHover()
        return true
    }

    func remove(_ id: String, animated: Bool) {
        guard let index = groups.firstIndex(where: { $0.id == id }) else { return }
        for layer in groups.remove(at: index).layers {
            if animated && motion && !confirmation.isVisible {
                layer.opacity = 0
                animate(layer, "opacity", from: 1, to: 0, seconds: 0.22)
                DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(220)) { [weak layer] in layer?.removeFromSuperlayer() }
            } else { layer.removeFromSuperlayer() }
        }
        updateHover()
    }

    private func updateHover() {
        close.orderOut(nil)
        hover = nil
        if groups.isEmpty || confirmation.isVisible {
            if let monitor { NSEvent.removeMonitor(monitor); self.monitor = nil }
        } else if monitor == nil {
            monitor = NSEvent.addGlobalMonitorForEvents(matching: .mouseMoved) { [weak self] _ in self?.moved() }
        }
    }

    private func moved() {
        guard monitor != nil, !confirmation.isVisible else { return }
        let mouse = NSEvent.mouseLocation
        if close.isVisible && close.frame.contains(mouse) { return }
        for group in groups.reversed() {
            let display = group.display
            for layer in group.layers {
                let bounds = (layer as? CAShapeLayer)?.path?.boundingBoxOfPath ?? layer.frame
                let rect = bounds.offsetBy(dx: display.frame.minX, dy: display.frame.minY)
                guard rect.insetBy(dx: -8, dy: -8).contains(mouse) else { continue }
                let frame = display.clamp(CGRect(x: rect.maxX - 14, y: rect.maxY - 14, width: 20, height: 20))
                if hover == group.id && close.frame == frame { return }
                guard let stops = stopFrames(), clearOfStops(frame, stops) else { updateHover(); return }
                let view = ClickView(frame: CGRect(origin: .zero, size: frame.size))
                view.cancel = view.bounds
                view.decide = { _ in group.dismiss() }
                view.wantsLayer = true
                view.layer?.cornerRadius = 10
                view.layer?.backgroundColor = ink(0x202329)
                let symbol = NSImage(systemSymbolName: "xmark", accessibilityDescription: "Dismiss")
                let icon = NSImageView(frame: view.bounds.insetBy(dx: 4, dy: 4))
                icon.image = symbol
                icon.contentTintColor = .white
                view.addSubview(icon)
                hover = group.id
                _ = close.present(view, at: frame)
                checkStops()
                return
            }
        }
        if hover != nil { updateHover() }
    }

    func show(_ prompt: Confirmation, decide: @escaping (Bool) -> Void) -> Bool {
        let matches = screens.filter { $0.display.contains(prompt.x, prompt.y) }
        guard matches.count == 1, let stops = stopFrames(),
              let pill = ConfirmationPill(prompt, on: matches[0].display, dark: confirmation.dark,
                                          motion: motion, stops: stops) else { return false }
        for screen in screens { screen.panel.orderOut(nil) }
        close.orderOut(nil)
        let view = ClickView(frame: pill.layer.bounds)
        view.approve = pill.approve
        view.cancel = pill.cancel
        view.decide = { [weak self] approve in
            guard let self, approve, let current = self.stopFrames(),
                  clearOfStops(self.confirmation.frame, current) else { decide(false); return }
            decide(true)
        }
        let frame = pill.layer.frame
        pill.layer.frame.origin = .zero
        view.layer = pill.layer
        view.wantsLayer = true
        guard confirmation.present(view, at: frame) else { hideConfirmation(); return false }
        updateHover()
        // The session registers its pending callback when show returns.
        DispatchQueue.main.async { [weak self] in self?.checkStops() }
        return true
    }

    func hideConfirmation() {
        confirmation.orderOut(nil)
        confirmation.contentView = nil
        for (display, panel) in screens where groups.contains(where: { $0.display.frame == display.frame }) {
            panel.order(.below, relativeTo: 0)
        }
        updateHover()
    }
}

#if !OVERLAY_HUD_TEST
private let overlayEntrypoint: Void = MainActor.assumeIsolated {
    let args = CommandLine.arguments
    guard args.count == 3, args[1] == "--parent-pid", let pid = pid_t(args[2]), pid > 1, getppid() == pid else { exit(2) }
    let watchdog = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .global())
    watchdog.setEventHandler { exit(0) }
    watchdog.setRegistrationHandler { if getppid() != pid { exit(0) } }
    watchdog.resume()
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let session = OverlaySession(surface: NativeSurface()) { event in
        do {
            var data = try JSONSerialization.data(withJSONObject: event)
            data.append(10)
            try FileHandle.standardOutput.write(contentsOf: data)
        } catch { exit(1) }
    }
    NotificationCenter.default.addObserver(session, selector: #selector(OverlaySession.screensChanged),
                                          name: NSApplication.didChangeScreenParametersNotification, object: nil)
    for name in [NSWorkspace.willSleepNotification, NSWorkspace.screensDidSleepNotification,
                 NSWorkspace.sessionDidResignActiveNotification] {
        NSWorkspace.shared.notificationCenter.addObserver(session, selector: #selector(OverlaySession.invalidate),
                                                        name: name, object: nil)
    }
    guard session.install() else { exit(1) }
    DispatchQueue.global(qos: .userInitiated).async {
        var line = Data()
        while true {
            let chunk = FileHandle.standardInput.availableData
            if chunk.isEmpty { exit(0) }
            for byte in chunk {
                if byte == 10 {
                    let command = line
                    DispatchQueue.main.sync { session.receive(command) }
                    line.removeAll(keepingCapacity: true)
                } else {
                    guard line.count < 32768 else { exit(1) }
                    line.append(byte)
                }
            }
        }
    }
    withExtendedLifetime((watchdog, session)) { app.run() }
}
#endif
