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
}

@MainActor
private final class MeetingPicker: NSPopUpButton {
    var changed: (() -> Void)?
    @objc func invoke() { changed?() }
}

@MainActor
final class MeetingPanel {
    private let panel = MeetingPanelWindow(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                                          backing: .buffered, defer: false)
    private var timer: Timer?
    private var pillLabel: MeetingButton?
    private var controls: NSStackView?
    var showingToast: Bool { timer != nil }

    init() {
        panel.animationBehavior = .none
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.isMovableByWindowBackground = true
        panel.isReleasedWhenClosed = false
        panel.sharingType = .none
    }

    func hide() {
        timer?.invalidate()
        timer = nil
        pillLabel = nil
        controls = nil
        panel.orderOut(nil)
        panel.contentView = nil
    }

    func prompt(app: MeetingApp?, choices: [MeetingApp], config: MeetingConfig, manual: Bool,
                transcribe: @escaping (MeetingApp, String) -> Void, dismiss: @escaping (MeetingApp?) -> Void) {
        hide()
        let title = label(app.map { "Meeting in \($0.name)" } ?? "Choose a meeting app", title: true)
        let appPicker = picker("Select an app", options: choices.map { "\($0.name) (\($0.pid))" })
        let destination = picker("Choose a destination", options: config.destinations.map { option in
            let name = config.destinations.filter { $0.label == option.label }.count > 1
                ? "\(option.label) (\(option.id))" : option.label
            return (option.personal == true ? "Private · " : "Shared · ") + name
        })
        if let index = config.destinations.firstIndex(where: { $0.id == config.defaultID }) {
            destination.selectItem(at: index + 1)
        }
        let start = button(manual ? "Start, I’ll stop it" : "Transcribe") { [weak appPicker, weak destination] in
            guard let destination, config.destinations.indices.contains(destination.indexOfSelectedItem - 1) else { return }
            let index = (appPicker?.indexOfSelectedItem ?? 0) - 1
            guard let target = app ?? (choices.indices.contains(index) ? choices[index] : nil) else { return }
            transcribe(target, config.destinations[destination.indexOfSelectedItem - 1].id)
        }
        let audience = label("Choose who will have access to the transcript.")
        let update: () -> Void = { [weak self, weak start, weak appPicker, weak destination, weak audience] in
            let index = (destination?.indexOfSelectedItem ?? 0) - 1
            if config.destinations.indices.contains(index) {
                audience?.stringValue = config.destinations[index].personal == true
                    ? "Private conversation. The transcript and any notes go to your personal assistant room."
                    : "Shared conversation. People with access to this room can read the transcript and any notes."
            } else {
                audience?.stringValue = "Choose who will have access to the transcript."
            }

            start?.isEnabled = (app != nil || (appPicker?.indexOfSelectedItem ?? 0) > 0)
                && (destination?.indexOfSelectedItem ?? 0) > 0
            self?.place(width: 332, opacity: 1)
        }
        appPicker.changed = update
        destination.changed = update
        update()
        if !manual { start.keyEquivalent = "\r" }
        start.bezelColor = .controlAccentColor
        let cancel = button("Dismiss") { [weak appPicker] in
            let index = (appPicker?.indexOfSelectedItem ?? 0) - 1
            dismiss(app ?? (choices.indices.contains(index) ? choices[index] : nil))
        }
        cancel.keyEquivalent = "\u{1b}"
        let note = label("Transcribe your default microphone and all audio from the selected app. If it’s a browser, that includes every tab.")
        var body: [NSView] = [title, note]
        if manual {
            body.append(label("When starting manually, use Stop to end transcription. Closing a browser tab may not stop recording."))
        }
        if app == nil { body.append(appPicker) }
        body += [destination, audience, row([cancel, start])]
        show(body, width: 332)
    }

    func capture(app: String, paused: Bool, elapsed: Int, expanded: Bool = false,
                 toggle: @escaping () -> Void, stop: @escaping () -> Void, open: @escaping () -> Void) {
        let previousExpansion = controls.map { !$0.isHidden } ?? expanded
        timer?.invalidate()
        timer = nil
        let actions = row([button(paused ? "Resume" : "Pause", toggle), button("Stop", stop), button("Open", open)])
        actions.isHidden = !previousExpansion
        let summary = button("") { [weak self, weak actions] in
            guard let self, let actions else { return }
            actions.isHidden.toggle()
            self.place(width: 282, opacity: actions.isHidden ? 0.9 : 1)
        }
        summary.isBordered = false
        summary.heightAnchor.constraint(equalToConstant: 18).isActive = true
        summary.alignment = .left
        summary.lineBreakMode = .byTruncatingTail
        summary.toolTip = "Show or hide meeting controls"
        pillLabel = summary
        controls = actions
        tick(app: app, paused: paused, elapsed: elapsed)
        show([summary, actions], width: 282, opacity: actions.isHidden ? 0.9 : 1)
    }

    func tick(app: String, paused: Bool, elapsed: Int) {
        let duration = String(format: "%d:%02d", elapsed / 60, elapsed % 60)
        let state = paused ? "Paused" : "Live"
        let title = "\(state) · \(duration) · \(app)"
        guard let pillLabel, pillLabel.title != title else { return }
        pillLabel.attributedTitle = NSAttributedString(string: title, attributes: [
            .foregroundColor: NSColor.labelColor, .font: NSFont.systemFont(ofSize: NSFont.systemFontSize, weight: .medium),
        ])
        pillLabel.setAccessibilityLabel("\(title), meeting controls")
    }

    func toast(_ text: String, action: String? = nil, perform: (() -> Void)? = nil) {
        hide()
        var items: [NSView] = [label(text, title: true)]
        if let action, let perform { items.append(button(action, perform)) }
        show(items, width: 332)
        let timer = Timer(timeInterval: 6, repeats: false) { [weak self] _ in MainActor.assumeIsolated { self?.hide() } }
        self.timer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    private func label(_ text: String, title: Bool = false) -> NSTextField {
        let view = NSTextField(wrappingLabelWithString: text)
        view.font = title ? .systemFont(ofSize: 14, weight: .semibold) : .systemFont(ofSize: 12)
        view.textColor = title ? .labelColor : .secondaryLabelColor
        return view
    }

    private func button(_ title: String, _ action: @escaping () -> Void) -> MeetingButton {
        let view = MeetingButton(title: title, target: nil, action: nil)
        view.perform = action
        view.target = view
        view.action = #selector(MeetingButton.invoke)
        view.bezelStyle = .rounded
        return view
    }

    private func picker(_ placeholder: String, options: [String]) -> MeetingPicker {
        let view = MeetingPicker(frame: .zero, pullsDown: false)
        view.target = view
        view.action = #selector(MeetingPicker.invoke)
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
        stack.spacing = 8
        return stack
    }

    private func show(_ views: [NSView], width: CGFloat, opacity: CGFloat = 1) {
        let surface = NSVisualEffectView(frame: .zero)
        surface.material = .hudWindow
        surface.blendingMode = .behindWindow
        surface.state = .active
        surface.wantsLayer = true
        surface.layer?.cornerRadius = 14
        surface.layer?.masksToBounds = true
        let stack = NSStackView(views: views)
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        surface.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: surface.leadingAnchor, constant: 12),
            stack.trailingAnchor.constraint(equalTo: surface.trailingAnchor, constant: -12),
            stack.topAnchor.constraint(equalTo: surface.topAnchor, constant: 10),
            stack.bottomAnchor.constraint(equalTo: surface.bottomAnchor, constant: -10),
        ])
        for view in views { view.widthAnchor.constraint(lessThanOrEqualTo: stack.widthAnchor).isActive = true }
        panel.contentView = surface
        place(width: width, opacity: opacity)
        panel.orderFrontRegardless()
    }

    private func place(width: CGFloat, opacity: CGFloat) {
        guard let content = panel.contentView, let area = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame else { return }
        let limit = content.widthAnchor.constraint(equalToConstant: width)
        limit.isActive = true
        let size = NSSize(width: width, height: ceil(content.fittingSize.height))
        limit.isActive = false
        panel.alphaValue = opacity
        panel.setFrame(NSRect(x: area.minX + 12, y: area.maxY - 16 - size.height,
                              width: size.width, height: size.height), display: true)
    }
}
