import AppKit

@MainActor
final class MeetingPanelWindow: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

@MainActor
final class MeetingButton: NSButton {
    enum CapsuleStyle { case secondary, primary, critical }

    var perform: (() -> Void)?
    var capsuleStyle: CapsuleStyle?
    private var hover = false { didSet { needsDisplay = true } }
    private static let capsuleFont = NSFont.systemFont(ofSize: 11, weight: .semibold)

    @objc func invoke() { perform?() }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var needsPanelToBecomeKey: Bool { true }

    private static func capsuleMetrics(_ title: String, _ image: NSImage?) -> (text: NSSize, icon: NSSize, gap: CGFloat) {
        let text = (title as NSString).size(withAttributes: [.font: capsuleFont])
        return (NSSize(width: ceil(text.width), height: ceil(text.height)), image?.size ?? .zero,
                !title.isEmpty && image != nil ? 5 : 0)
    }

    static func capsuleWidth(_ title: String, image: NSImage?) -> CGFloat {
        let (text, icon, gap) = capsuleMetrics(title, image)
        return max(26, ceil(text.width + icon.width + gap) + (title.isEmpty ? 12 : 20))
    }

    override var intrinsicContentSize: NSSize {
        guard capsuleStyle != nil else { return super.intrinsicContentSize }
        return NSSize(width: Self.capsuleWidth(title, image: image), height: 25)
    }

    func capsuleContentRects(in bounds: NSRect) -> (image: NSRect, title: NSRect) {
        let (text, icon, gap) = Self.capsuleMetrics(title, image)
        let x = bounds.midX - (text.width + icon.width + gap) / 2
        let rtl = userInterfaceLayoutDirection == .rightToLeft
        return (NSRect(x: x + (rtl ? text.width + gap : 0), y: bounds.midY - icon.height / 2,
                       width: icon.width, height: icon.height),
                NSRect(x: x + (rtl ? 0 : icon.width + gap), y: bounds.midY - text.height / 2,
                       width: text.width, height: text.height))
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        guard capsuleStyle != nil else { return }
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.inVisibleRect, .activeAlways, .mouseEnteredAndExited],
                                      owner: self, userInfo: nil))
    }
    override func mouseEntered(with event: NSEvent) {
        if capsuleStyle != nil { hover = true } else { super.mouseEntered(with: event) }
    }
    override func mouseExited(with event: NSEvent) {
        if capsuleStyle != nil { hover = false } else { super.mouseExited(with: event) }
    }
    override func highlight(_ flag: Bool) {
        super.highlight(flag)
        needsDisplay = true
    }
    override var focusRingMaskBounds: NSRect { capsuleStyle != nil ? bounds : super.focusRingMaskBounds }
    override func drawFocusRingMask() {
        if capsuleStyle != nil { pill.fill() } else { super.drawFocusRingMask() }
    }
    private var pill: NSBezierPath {
        NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2)
    }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    var capsuleColors: (foreground: NSColor, fill: NSColor) {
        guard isEnabled else { return (.disabledControlTextColor, NSColor.labelColor.withAlphaComponent(0.04)) }
        switch capsuleStyle {
        case .primary:
            return (.white, NSColor(srgbRed: 0.15, green: isHighlighted ? 0.28 : hover ? 0.38 : 0.34, blue: 0.73, alpha: 1))
        case .critical:
            return (.white, NSColor(srgbRed: isHighlighted ? 0.50 : hover ? 0.72 : 0.65, green: 0.10, blue: 0.14, alpha: 1))
        default:
            let ink = NSColor.labelColor
            return (ink.withAlphaComponent(1), ink.withAlphaComponent(isHighlighted ? 0.20 : hover ? 0.15 : 0.10))
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard capsuleStyle != nil else { return super.draw(dirtyRect) }
        // Keep the native button behavior, but don't let an inactive cell dim enabled controls.
        let (foreground, fill) = capsuleColors
        fill.setFill()
        pill.fill()
        let rects = capsuleContentRects(in: bounds)
        if let image {
            let palette = NSImage.SymbolConfiguration(paletteColors: [foreground])
            let tinted = image.withSymbolConfiguration(image.symbolConfiguration.applying(palette)) ?? image
            tinted.draw(in: rects.image, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
        }
        (title as NSString).draw(in: rects.title, withAttributes: [.font: Self.capsuleFont, .foregroundColor: foreground])
    }
}

@MainActor
final class MeetingBrand: NSImageView {
    private let hasIcon: Bool

    init(icon: NSImage?) {
        hasIcon = icon != nil
        super.init(frame: .zero)
        image = icon ?? NSImage(systemSymbolName: "waveform", accessibilityDescription: nil)
        imageScaling = .scaleProportionallyUpOrDown
        widthAnchor.constraint(equalToConstant: 22).isActive = true
        heightAnchor.constraint(equalToConstant: 22).isActive = true
        setAccessibilityElement(false)
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

    var rimColor: NSColor? {
        guard hasIcon, effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua else { return nil }
        return NSColor.white.withAlphaComponent(0.25)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        if let rimColor {
            rimColor.setFill()
            NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 5, yRadius: 5).fill()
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

    func capsule(_ title: String, symbol name: String, style: MeetingButton.CapsuleStyle = .secondary,
                 _ action: @escaping () -> Void) -> MeetingButton {
        let view = button(title, action)
        view.capsuleStyle = style
        view.isBordered = false
        view.focusRingType = .exterior
        view.image = symbol(name)
        view.imagePosition = title.isEmpty ? .imageOnly : .imageLeading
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
