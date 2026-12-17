import AppKit

@MainActor
private final class MeetingPanelWindow: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

@MainActor
private final class MeetingButton: NSButton {
    var perform: (() -> Void)?
    @objc func invoke() { perform?() }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var needsPanelToBecomeKey: Bool { true }
}

@MainActor
private final class MeetingPicker: NSPopUpButton {
    var changed: (() -> Void)?
    @objc func invoke() { changed?() }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override var needsPanelToBecomeKey: Bool { true }
}

@MainActor
private final class MeetingGlass: NSVisualEffectView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

private func clamp(_ frame: NSRect, to area: NSRect) -> NSRect {
    let x = max(area.minX, min(area.maxX - frame.width, frame.minX))
    let y = max(area.minY, min(area.maxY - frame.height, frame.minY))
    return NSRect(x: x, y: y, width: frame.width, height: frame.height)
}

@MainActor
private final class MeetingSurface: NSView {
    private var dragStart: (pointer: NSPoint, frame: NSRect)?

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        dragStart = window.map { (NSEvent.mouseLocation, $0.frame) }
    }
    override func mouseDragged(with event: NSEvent) {
        let pointer = NSEvent.mouseLocation
        guard let dragStart, let window,
              let screen = NSScreen.screens.first(where: { $0.frame.contains(pointer) }) ?? window.screen else { return }
        // Use the original pointer offset, not the last (possibly clamped) window frame.
        let frame = dragStart.frame.offsetBy(dx: pointer.x - dragStart.pointer.x, dy: pointer.y - dragStart.pointer.y)
        window.setFrameOrigin(clamp(frame, to: screen.visibleFrame).origin)
    }
    override func mouseUp(with event: NSEvent) { dragStart = nil }
}

@MainActor
final class MeetingPanel {
    enum CaptureState: String {
        case recording = "Recording", paused = "Paused", reconnecting = "Reconnecting audio"
    }

    private let panel = MeetingPanelWindow(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                                          backing: .buffered, defer: false)
    private var timer: Timer?
    private weak var promptStatus: NSTextField?
    private var updateCapture: ((CaptureState, Int) -> Void)?
    var showingToast: Bool { timer != nil }

    init() {
        panel.title = "Meeting transcription"
        panel.animationBehavior = .none
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.becomesKeyOnlyIfNeeded = true
        panel.autorecalculatesKeyViewLoop = true
        panel.isReleasedWhenClosed = false
        panel.sharingType = .none
    }

    func hide() {
        timer?.invalidate()
        timer = nil
        promptStatus = nil
        updateCapture = nil
        panel.orderOut(nil)
        panel.contentView = nil
    }

    // Keep the same consent controls and choices if the trigger is unreadable after permission returns.
    func setPromptVisible(_ visible: Bool) {
        if visible && !panel.isVisible { panel.orderFrontRegardless() }
        if !visible { panel.orderOut(nil) }
    }

    func showMicInputUnavailable() {
        guard let promptStatus else { return }
        promptStatus.stringValue = "Not recording. Couldn’t verify mic activity. Try again."
        place(width: panel.frame.width, anchor: panel.frame)
        setPromptVisible(true)
    }

    func prompt(app: MeetingApp?, choices: [MeetingApp], micUsers: Set<MeetingProcessID>, config: MeetingConfig, manual: Bool,
                transcribe: @escaping (MeetingApp, String) -> Void, dismiss: @escaping (MeetingApp?) -> Void) {
        hide()
        let width: CGFloat = 356
        let titleText = app.map { manual ? $0.name : "\($0.name) is using the microphone" } ?? "Choose a meeting app"
        let title = label(titleText, size: 17, bold: true)
        let appPicker = picker("Select an app", options: choices.map { choice in
            let status = micUsers.contains(choice.identity) ? "Mic in use · " : ""
            return "\(status)\(choice.name) (\(choice.pid))"
        })
        let selectedApp: () -> MeetingApp? = { [weak appPicker] in
            let index = (appPicker?.indexOfSelectedItem ?? 0) - 1
            return app ?? (choices.indices.contains(index) ? choices[index] : nil)
        }
        let destination = picker("Choose who can read them", options: config.destinations.map { option in
            let name = config.destinations.filter { $0.label == option.label }.count > 1
                ? "\(option.label) (\(option.id))" : option.label
            return (option.personal == true ? "Private · " : "Shared · ") + name
        })
        if let index = config.destinations.firstIndex(where: { $0.id == config.defaultID && $0.personal == true }) {
            destination.selectItem(at: index + 1)
        }
        let start = button("Transcribe") { [weak destination] in
            let index = (destination?.indexOfSelectedItem ?? 0) - 1
            guard config.destinations.indices.contains(index), let target = selectedApp() else { return }
            transcribe(target, config.destinations[index].id)
        }
        start.bezelColor = .controlAccentColor
        let cancel = button("Dismiss") { dismiss(selectedApp()) }
        cancel.keyEquivalent = "\u{1b}"

        let audience = label("")
        let update: (_ resize: Bool) -> Void = { [weak self, weak start, weak destination, weak audience] resize in
            let index = (destination?.indexOfSelectedItem ?? 0) - 1
            let room = config.destinations.indices.contains(index) ? config.destinations[index] : nil
            if let room {
                audience?.stringValue = room.personal == true
                    ? "The transcript and any notes go to your personal assistant room."
                    : "People with access to this room can read the transcript and any notes."
            } else {
                audience?.stringValue = "Choose a conversation before you transcribe."
            }
            start?.isEnabled = selectedApp() != nil && room != nil
            if resize, let self { self.place(width: width, anchor: self.panel.frame) }
        }
        appPicker.changed = { update(false) }
        destination.changed = { update(true) }
        update(false)

        let mic = NSImageView(image: NSImage(systemSymbolName: "mic.fill", accessibilityDescription: nil) ?? NSImage())
        mic.contentTintColor = .secondaryLabelColor
        mic.setAccessibilityElement(false)
        let header = row([mic, label(manual ? "MANUAL TRANSCRIPTION" : "MIC ACTIVITY", size: 10, bold: true), NSView()])
        let observed = manual && app.map { micUsers.contains($0.identity) } == true
        let status = label(observed ? "Microphone in use. Not recording." : "Not recording.")
        promptStatus = status
        var body: [NSView] = [header, title, status]
        if app == nil { body.append(appPicker) }
        body += [label("Audio", bold: true),
                 label("Your default microphone and all audio from the selected app. For a browser, that includes every tab.")]
        if manual { body.append(label("Use Stop to end recording. Closing a tab may not stop it.")) }
        body += [label("Transcript & notes", bold: true), destination, audience, row([NSView(), cancel, start])]
        show(body, width: width)
    }

    func capture(app: String, personal: Bool, toggle: @escaping () -> Void, stop: @escaping () -> Void, open: @escaping () -> Void) {
        let state = label("", size: 14, bold: true)
        let indicator = label("●", size: 12)
        indicator.setAccessibilityElement(false)
        let duration = NSTextField(labelWithString: "00:00")
        duration.font = .monospacedDigitSystemFont(ofSize: 12, weight: .medium)
        duration.textColor = .secondaryLabelColor
        duration.setAccessibilityLabel("Elapsed recording time")
        duration.widthAnchor.constraint(equalToConstant: 52).isActive = true
        let stopButton = button("Stop", stop)
        stopButton.bezelColor = .systemRed
        let toggleButton = button("Pause", toggle)
        let appLabel = NSTextField(labelWithString: "\(personal ? "Private" : "Shared") · \(app)")
        appLabel.font = .systemFont(ofSize: 12)
        appLabel.lineBreakMode = .byTruncatingTail
        appLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        appLabel.toolTip = app
        updateCapture = { status, elapsed in
            if state.stringValue != status.rawValue {
                state.stringValue = status.rawValue
                indicator.textColor = status == .recording ? .systemRed : status == .paused ? .secondaryLabelColor : .systemOrange
                toggleButton.title = status == .paused ? "Resume" : "Pause"
            }
            let time = String(format: "%02d:%02d", elapsed / 60, elapsed % 60)
            if duration.stringValue != time { duration.stringValue = time }
        }
        tick(state: .recording, elapsed: 0)
        show([row([indicator, state, duration, NSView(), stopButton]),
              row([appLabel, NSView(), toggleButton, button("Open room", open)])], width: 332, anchor: panel.frame)
    }

    func tick(state: CaptureState, elapsed: Int) { updateCapture?(state, elapsed) }

    func toast(_ text: String, action: String? = nil, perform: (() -> Void)? = nil) {
        hide()
        var items: [NSView] = [label(text, size: 14, bold: true)]
        if let action, let perform { items.append(row([NSView(), button(action, perform)])) }
        show(items, width: 332)
        let timer = Timer(timeInterval: 6, repeats: false) { [weak self] _ in MainActor.assumeIsolated { self?.hide() } }
        self.timer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    private func label(_ text: String, size: CGFloat = 12, bold: Bool = false) -> NSTextField {
        let view = NSTextField(wrappingLabelWithString: text)
        view.font = .systemFont(ofSize: size, weight: bold ? .semibold : .regular)
        view.textColor = bold ? .labelColor : .secondaryLabelColor
        return view
    }

    private func button(_ title: String, _ action: @escaping () -> Void) -> MeetingButton {
        let view = MeetingButton(title: title, target: nil, action: nil)
        view.perform = action
        view.target = view
        view.action = #selector(MeetingButton.invoke)
        view.bezelStyle = .rounded
        view.setContentCompressionResistancePriority(.required, for: .horizontal)
        return view
    }

    private func picker(_ placeholder: String, options: [String]) -> MeetingPicker {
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

    private func row(_ views: [NSView]) -> NSStackView {
        let stack = NSStackView(views: views)
        stack.distribution = .fill
        stack.alignment = .centerY
        stack.spacing = 8
        return stack
    }

    private func show(_ views: [NSView], width: CGFloat, anchor: NSRect? = nil) {
        // Use an opaque surface when Reduce Transparency is on; don't dim the text or controls.
        let solid = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
        let surface = MeetingSurface(frame: .zero)
        surface.wantsLayer = true
        surface.layer?.cornerCurve = .continuous
        surface.layer?.cornerRadius = 17
        surface.layer?.masksToBounds = true
        surface.layer?.borderWidth = 1
        panel.effectiveAppearance.performAsCurrentDrawingAppearance {
            surface.layer?.borderColor = NSColor.separatorColor.cgColor
            if solid { surface.layer?.backgroundColor = NSColor.windowBackgroundColor.cgColor }
        }
        if !solid {
            let glass = MeetingGlass(frame: surface.bounds)
            glass.material = .hudWindow
            glass.blendingMode = .behindWindow
            glass.state = .active
            glass.autoresizingMask = [.width, .height]
            surface.addSubview(glass)
        }
        let stack = NSStackView(views: views)
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 7
        stack.translatesAutoresizingMaskIntoConstraints = false
        surface.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: 14),
            stack.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -14),
            stack.topAnchor.constraint(equalTo: surface.topAnchor, constant: 12),
            stack.bottomAnchor.constraint(equalTo: surface.bottomAnchor, constant: -12),
        ])
        for view in views {
            (view as? NSTextField)?.preferredMaxLayoutWidth = width - 28
            view.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
        }
        panel.contentView = surface
        place(width: width, anchor: anchor)
        panel.orderFrontRegardless()
    }

    private func place(width: CGFloat, anchor: NSRect?) {
        let anchoredScreen = anchor.flatMap { frame in
            NSScreen.screens.first { $0.frame.contains(NSPoint(x: frame.midX, y: frame.midY)) }
        }
        guard let content = panel.contentView,
              let area = (anchoredScreen ?? NSScreen.main ?? NSScreen.screens.first)?.visibleFrame else { return }
        let limit = content.widthAnchor.constraint(equalToConstant: width)
        limit.isActive = true
        let height = ceil(content.fittingSize.height)
        limit.isActive = false
        // Resize around the existing top-right corner, including after the user moves the panel.
        let x = (anchor?.maxX ?? area.maxX - 14) - width
        let y = (anchor?.maxY ?? area.maxY - 16) - height
        panel.setFrame(clamp(NSRect(x: x, y: y, width: width, height: height), to: area), display: true)
    }
}
