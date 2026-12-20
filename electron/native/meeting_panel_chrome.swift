import AppKit

@MainActor
final class MeetingPanelWindow: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

@MainActor
final class MeetingButton: NSButton {
    var perform: (() -> Void)?
    var capsule = false
    var critical = false
    private var hover = false { didSet { needsDisplay = true } }

    @objc func invoke() { perform?() }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var needsPanelToBecomeKey: Bool { true }

    override var intrinsicContentSize: NSSize {
        let size = super.intrinsicContentSize
        return capsule ? NSSize(width: max(26, size.width + 12), height: 25) : size
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        guard capsule else { return }
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.inVisibleRect, .activeAlways, .mouseEnteredAndExited],
                                      owner: self, userInfo: nil))
    }
    override func mouseEntered(with event: NSEvent) {
        if capsule { hover = true } else { super.mouseEntered(with: event) }
    }
    override func mouseExited(with event: NSEvent) {
        if capsule { hover = false } else { super.mouseExited(with: event) }
    }
    override func highlight(_ flag: Bool) {
        super.highlight(flag)
        needsDisplay = true
    }
    override var focusRingMaskBounds: NSRect { capsule ? bounds : super.focusRingMaskBounds }
    override func drawFocusRingMask() {
        if capsule { pill.fill() } else { super.drawFocusRingMask() }
    }
    private var pill: NSBezierPath {
        NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2)
    }
    override func draw(_ dirtyRect: NSRect) {
        if capsule {
            // White text stays legible on the Stop capsule in both appearances.
            let fill = critical
                ? NSColor(srgbRed: isHighlighted ? 0.50 : hover ? 0.72 : 0.65, green: 0.10, blue: 0.14, alpha: 1)
                : NSColor.labelColor.withAlphaComponent(!isEnabled ? 0.04 : isHighlighted ? 0.19 : hover ? 0.13 : 0.07)
            fill.setFill()
            pill.fill()
        }
        super.draw(dirtyRect)
    }
}

@MainActor
private final class MeetingGlass: NSVisualEffectView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

@MainActor
final class MeetingSurface: NSView {
    private var dragStart: (pointer: NSPoint, frame: NSRect)?
    private var moved = false
    var dragging: Bool { dragStart != nil }
    var saveAnchor: ((CGPoint?) -> Void)?
    var rowWidths = [NSLayoutConstraint]()

    private let glass = MeetingGlass(frame: .zero)

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.cornerCurve = .continuous
        layer?.cornerRadius = 17
        layer?.masksToBounds = true
        layer?.borderWidth = 0.75
        glass.material = .popover
        glass.blendingMode = .behindWindow
        glass.state = .active
        glass.autoresizingMask = [.width, .height]
        addSubview(glass)
        updateAppearance()
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateAppearance()
    }

    func updateAppearance() {
        let opaque = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
        glass.isHidden = opaque
        effectiveAppearance.performAsCurrentDrawingAppearance {
            layer?.borderColor = NSColor.separatorColor.cgColor
            layer?.backgroundColor = opaque ? NSColor.windowBackgroundColor.cgColor : nil
        }
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        dragStart = window.map { (NSEvent.mouseLocation, $0.frame) }
        moved = false
    }
    override func mouseDragged(with event: NSEvent) {
        let pointer = NSEvent.mouseLocation
        guard let dragStart, let window, pointer != dragStart.pointer || moved,
              let screen = NSScreen.screens.first(where: { $0.frame.contains(pointer) }) ?? window.screen else { return }
        // Use the original pointer offset, not the last (possibly clamped) window frame.
        let frame = dragStart.frame.offsetBy(dx: pointer.x - dragStart.pointer.x, dy: pointer.y - dragStart.pointer.y)
        let anchor = CGPoint(x: frame.maxX, y: frame.maxY)
        if let fitted = meetingPanelFrame(size: frame.size, anchor: anchor, visibleFrames: [screen.visibleFrame]) {
            moved = moved || fitted != window.frame
            window.setFrame(fitted, display: true)
        }
    }
    override func mouseUp(with event: NSEvent) {
        dragStart = nil
        saveAnchor?(moved ? window.map { CGPoint(x: $0.frame.maxX, y: $0.frame.maxY) } : nil)
        moved = false
    }
}

@MainActor
final class MeetingMeterTrack: NSView {
    var level = 0.0 { didSet { if oldValue != level { needsDisplay = true } } }
    override var intrinsicContentSize: NSSize { NSSize(width: 46, height: 4) }

    override func draw(_ dirtyRect: NSRect) {
        let reduced = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let rail = NSBezierPath(roundedRect: bounds, xRadius: 2, yRadius: 2)
        NSColor.tertiaryLabelColor.setFill()
        rail.fill()
        rail.addClip()
        let width = reduced ? 8 : bounds.width * level
        NSColor.secondaryLabelColor.setFill()
        NSBezierPath(roundedRect: NSRect(x: 0, y: 0, width: width, height: bounds.height), xRadius: 2, yRadius: 2).fill()
    }
}


@MainActor
final class MeetingPicker: NSPopUpButton {
    var changed: (() -> Void)?
    private var micMenu: MeetingMicMenu?
    var micPin: MeetingInputPin? {
        let index = indexOfSelectedItem - 1
        guard let inputs = micMenu?.inputs, inputs.indices.contains(index) else { return nil }
        return inputs[index].pin
    }

    func updateMics(_ choices: MeetingMicMenu, selected: MeetingInputPin?) {
        if choices != micMenu {
            while numberOfItems > 1 { removeItem(at: numberOfItems - 1) }
            for input in choices.inputs { menu?.addItem(NSMenuItem(title: choices.title(input), action: nil, keyEquivalent: "")) }
            micMenu = choices
        }
        let index = choices.inputs.firstIndex { $0.pin == selected }.map { $0 + 1 } ?? 0
        if indexOfSelectedItem != index { selectItem(at: index) }
    }
    @objc func invoke() { changed?() }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var needsPanelToBecomeKey: Bool { true }
}

@MainActor
extension MeetingPanel {
    func label(_ text: String, size: CGFloat = 12, bold: Bool = false) -> NSTextField {
        let view = NSTextField(wrappingLabelWithString: text)
        view.font = .systemFont(ofSize: size, weight: bold ? .semibold : .regular)
        view.textColor = bold ? .labelColor : .secondaryLabelColor
        return view
    }

    func button(_ title: String, _ action: @escaping () -> Void) -> MeetingButton {
        let view = MeetingButton(title: title, target: nil, action: nil)
        view.perform = action
        view.target = view
        view.action = #selector(MeetingButton.invoke)
        view.bezelStyle = .rounded
        view.setContentCompressionResistancePriority(.required, for: .horizontal)
        return view
    }

    func symbol(_ name: String) -> NSImage? {
        NSImage(systemSymbolName: name, accessibilityDescription: nil)?
            .withSymbolConfiguration(.init(pointSize: 10, weight: .semibold))
    }

    func capsule(_ title: String, symbol name: String, critical: Bool = false, _ action: @escaping () -> Void) -> MeetingButton {
        let view = button(title, action)
        view.capsule = true
        view.critical = critical
        view.isBordered = false
        view.focusRingType = .exterior
        let font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        view.font = font
        view.image = symbol(name)
        view.imagePosition = title.isEmpty ? .imageOnly : .imageLeading
        if critical {
            view.contentTintColor = .white
            view.attributedTitle = NSAttributedString(string: title, attributes: [.foregroundColor: NSColor.white, .font: font])
        }
        return view
    }

    func picker(_ placeholder: String, options: [String]) -> MeetingPicker {
        let view = MeetingPicker(frame: .zero, pullsDown: false)
        view.target = view
        view.action = #selector(MeetingPicker.invoke)
        view.lineBreakMode = .byTruncatingTail
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.addItem(withTitle: placeholder)
        view.menu?.autoenablesItems = false
        view.item(at: 0)?.isEnabled = false
        // AppKit skips duplicate titles in addItem; the selected index is the consent identity.
        for title in options { view.menu?.addItem(NSMenuItem(title: title, action: nil, keyEquivalent: "")) }
        view.selectItem(at: 0)
        view.setAccessibilityLabel(placeholder)
        return view
    }

    func row(_ views: [NSView]) -> NSStackView {
        let stack = NSStackView(views: views)
        stack.distribution = .fill
        stack.alignment = .centerY
        stack.spacing = 8
        return stack
    }
}
