import AppKit
import CoreFoundation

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
private final class MeetingGlass: NSVisualEffectView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

@MainActor
private final class MeetingSurface: NSView {
    private var dragStart: (pointer: NSPoint, frame: NSRect)?
    private var moved = false
    var dragging: Bool { dragStart != nil }
    var saveAnchor: ((CGPoint?) -> Void)?
    var rowWidths = [NSLayoutConstraint]()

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
private final class MeetingMeterTrack: NSView {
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
final class MeetingPanel {
    enum CaptureState: String {
        case recording = "Recording", paused = "Paused", reconnecting = "Reconnecting audio", holding = "Recording stopped"
    }

    private let panel = MeetingPanelWindow(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                                          backing: .buffered, defer: false)
    private var timer: Timer?
    private weak var promptStatus: NSTextField?
    private static let anchorKey = "meeting.panel.topRight.v1"
    private static let bluetoothWarning = "Using this Bluetooth mic may lower headphone audio quality."
    private var preferredAnchor: CGPoint? = {
        guard let values = UserDefaults.standard.array(forKey: MeetingPanel.anchorKey) as? [NSNumber], values.count == 2,
              values.allSatisfy({ CFGetTypeID($0) != CFBooleanGetTypeID() && $0.doubleValue.isFinite }) else { return nil }
        return CGPoint(x: values[0].doubleValue, y: values[1].doubleValue)
    }()
    private var width: CGFloat = 0
    private var remembersAnchor = false
    private var wantsVisible = false
    private var updatePromptMic: ((MeetingMicMenu, Bool, Bool) -> Void)?
    var promptMic: MeetingInputPin? { promptPicker?.micPin }
    var promptApp: MeetingApp? { selectedPromptApp?() }
    private weak var promptPicker: MeetingPicker?
    private var selectedPromptApp: (() -> MeetingApp?)?
    private var updateCapture: ((CaptureState, Int, MeetingMicMenu, MeetingInputPin?, String?, String?, Bool, Bool, Int?) -> Void)?
    private var meterUpdate: ((MeetingLane, MeetingLane, Bool) -> Void)?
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
        meterUpdate = nil
        updatePromptMic = nil
        selectedPromptApp = nil
        promptPicker = nil
        wantsVisible = false
        panel.orderOut(nil)
        panel.contentView = nil
    }

    // Keep the same consent controls and choices if the trigger is unreadable after permission returns.
    func setPromptVisible(_ visible: Bool) {
        wantsVisible = visible
        if visible { refit() }
        if !visible { panel.orderOut(nil) }
    }

    func showMicInputUnavailable() {
        guard let promptStatus else { return }
        promptStatus.stringValue = "Not recording. Couldn’t verify mic activity. Try again."
        setPromptVisible(true)
    }

    func promptInputs(_ menu: MeetingMicMenu, initial: Bool = false, clear: Bool = false) {
        updatePromptMic?(menu, initial, clear)
    }

    func prompt(app: MeetingApp?, choices: [MeetingApp], micUsers: Set<MeetingProcessID>, config: MeetingConfig, manual: Bool,
                appChanged: @escaping () -> Void, transcribe: @escaping (MeetingApp, String, MeetingInputPin, Bool) -> Void, dismiss: @escaping (MeetingApp?) -> Void) {
        hide()
        let width: CGFloat = config.supportsPrivacyHold ? 380 : 356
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
        selectedPromptApp = selectedApp
        let micPicker = picker("Choose a microphone", options: [])
        promptPicker = micPicker
        let warning = label(Self.bluetoothWarning)
        warning.isHidden = true
        let destination = picker("Choose who can read them", options: config.destinations.map { option in
            let name = config.destinations.filter { $0.label == option.label }.count > 1
                ? "\(option.label) (\(option.id))" : option.label
            return (option.personal == true ? "Private · " : "Shared · ") + name
        })
        if let index = config.destinations.firstIndex(where: { $0.id == config.defaultID && $0.personal == true }) {
            destination.selectItem(at: index + 1)
        }
        let privacy = NSButton(checkboxWithTitle: "Keep the last 10 seconds private until released", target: nil, action: nil)
        privacy.state = .off
        let start = button("Transcribe") { [weak destination, weak micPicker, weak privacy] in
            let index = (destination?.indexOfSelectedItem ?? 0) - 1
            guard config.destinations.indices.contains(index), let target = selectedApp(), let pin = micPicker?.micPin else { return }
            transcribe(target, config.destinations[index].id, pin, config.supportsPrivacyHold && privacy?.state == .on)
        }
        start.bezelColor = .controlAccentColor
        let cancel = button("Dismiss") { dismiss(selectedApp()) }
        cancel.keyEquivalent = "\u{1b}"

        let audience = label("")
        let update: (_ resize: Bool) -> Void = { [weak self, weak start, weak destination, weak audience, weak warning, weak micPicker] resize in
            let index = (destination?.indexOfSelectedItem ?? 0) - 1
            let room = config.destinations.indices.contains(index) ? config.destinations[index] : nil
            if let room {
                audience?.stringValue = room.personal == true
                    ? "The transcript and any notes go to your personal assistant room."
                    : "People with access to this room can read the transcript and any notes."
            } else {
                audience?.stringValue = "Choose a conversation before you transcribe."
            }
            let pin = micPicker?.micPin
            start?.isEnabled = selectedApp() != nil && room != nil && pin != nil
            let hidden = pin?.bluetooth != true
            let changed = warning?.isHidden != hidden
            warning?.isHidden = hidden
            if resize || changed { self?.refit() }
        }
        appPicker.changed = { appChanged(); update(false) }
        micPicker.changed = { update(false) }
        updatePromptMic = { [weak micPicker] menu, initial, clear in
            let preferred = menu.defaultPin.flatMap { $0.bluetooth ? nil : $0 }
            micPicker?.updateMics(menu, selected: clear ? nil : initial ? preferred : micPicker?.micPin)
            update(false)
        }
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
                 label("Records the microphone you choose and all audio from the selected app, including every browser tab. You can change the mic during recording. If it disconnects, recording pauses instead of switching mics."),
                 micPicker, warning]
        if manual { body.append(label("Use Stop to end recording. Closing a tab may not stop it.")) }
        if config.supportsPrivacyHold {
            body += [privacy, label("Live transcription is delayed by at least 10 seconds for both your mic and the app audio. Discard can remove more unsent speech, but cannot recall audio already released.")]
        }
        body += [label("Transcript & notes", bold: true), destination, audience, row([NSView(), cancel, start])]
        show(body, width: width, remember: true)
    }

    func capture(app: String, personal: Bool, protected: Bool, toggle: @escaping () -> Void, stop: @escaping () -> Void,
                 discard: @escaping () -> Void, open: @escaping () -> Void, choose: @escaping (MeetingInputPin) -> Void,
                 confirm: @escaping () -> Void, cancel: @escaping () -> Void, settings: @escaping () -> Void) {
        hide()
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
        // Keep discard away from the top-right Stop target, even when the pill refits.
        let discardButton = button("Discard remaining", discard)
        discardButton.bezelColor = .systemRed
        let discardControls = row([discardButton, NSView()])
        discardControls.isHidden = true
        let pauseTitle = protected ? "Discard recent & pause" : "Pause"
        let toggleButton = button(pauseTitle, toggle)
        let appLabel = NSTextField(labelWithString: "\(personal ? "Private" : "Shared") · \(app)")
        appLabel.font = .systemFont(ofSize: 12)
        appLabel.lineBreakMode = .byTruncatingTail
        appLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        appLabel.toolTip = app
        let micTrack = MeetingMeterTrack(), appTrack = MeetingMeterTrack()
        [micTrack, appTrack].forEach {
            $0.widthAnchor.constraint(equalToConstant: 46).isActive = true
            $0.heightAnchor.constraint(equalToConstant: 4).isActive = true
            $0.setAccessibilityElement(false)
        }
        let micName = NSTextField(labelWithString: "")
        micName.font = .systemFont(ofSize: 11)
        micName.lineBreakMode = .byTruncatingTail
        micName.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let micPicker = picker("Choose a microphone", options: [])
        micPicker.changed = { [weak micPicker] in if let pin = micPicker?.micPin { choose(pin) } }
        let note = label("")
        let confirmation = row([NSView(), button("Cancel", cancel), button("Use mic", confirm)])
        let hint = label("")
        hint.preferredMaxLayoutWidth = 196
        let settingsButton = button("Open Settings", settings)
        settingsButton.isHidden = true
        let hints = row([hint, NSView(), settingsButton])
        [micPicker, note, confirmation, hints].forEach { $0.isHidden = true }
        let meters = row([label("Mic", size: 11), micTrack, micName, NSView(), label("App", size: 11), appTrack])
        updateCapture = { [weak self] status, elapsed, menu, pin, explanation, proposal, sleeping, offRecord, remaining in
            let title = offRecord ? "Off the record · recording paused" : status.rawValue
            let holding = status == .holding
            let changed = state.stringValue != title
            if changed {
                state.stringValue = title
                indicator.textColor = status == .recording ? .systemRed : .secondaryLabelColor
                toggleButton.title = status == .paused ? "Resume" : pauseTitle
                stopButton.isHidden = holding
                discardControls.isHidden = !holding
                toggleButton.isHidden = holding
                meters.isHidden = holding
                duration.isHidden = holding || offRecord
            }
            let time = String(format: "%02d:%02d", elapsed / 60, elapsed % 60)
            if duration.stringValue != time { duration.stringValue = time }
            let input = menu.inputs.first { $0.pin == pin }
            let name = input?.label ?? ""
            if name != micName.stringValue {
                micName.stringValue = name
                micName.toolTip = name
                micName.setAccessibilityLabel("Microphone: \(name)")
            }
            let paused = status == .paused
            toggleButton.isEnabled = !paused || (!sleeping && input != nil)
            micPicker.isEnabled = !sleeping
            if paused { micPicker.updateMics(menu, selected: pin) }
            let privacyNote = remaining.map { ms in
                ms > 0 ? "Sending in \((ms + 999) / 1000)s" : "Sending remaining audio"
            } ?? (protected && !paused ? "10s private hold active" : nil)
            let text = [privacyNote, explanation, proposal, (proposal != nil || (paused && pin?.bluetooth == true))
                ? Self.bluetoothWarning : nil].compactMap { $0 }.joined(separator: "\n")
            let resize = changed || micPicker.isHidden == paused || note.stringValue != text || confirmation.isHidden == (proposal != nil)
            micPicker.isHidden = !paused
            note.isHidden = text.isEmpty
            if note.stringValue != text { note.stringValue = text }
            confirmation.isHidden = proposal == nil
            if resize { self?.refit() }
        }
        meterUpdate = { [weak self] mic, remote, checkSystemAudio in
            micTrack.level = mic.level
            appTrack.level = remote.level
            let text = [mic.silent ? "No mic signal" : nil, remote.silent ? "No app audio" : nil]
                .compactMap { $0 }.joined(separator: " · ")
            guard hint.stringValue != text || settingsButton.isHidden == checkSystemAudio else { return }
            hint.stringValue = text
            hints.isHidden = text.isEmpty
            settingsButton.isHidden = !checkSystemAudio
            self?.refit()
        }
        show([row([indicator, state, duration, NSView(), stopButton]),
              row([appLabel, NSView(), toggleButton, button("Open room", open)]),
              meters, micPicker, note, discardControls, confirmation, hints], width: protected ? 380 : 332, remember: true)
    }

    func tick(state: CaptureState, elapsed: Int, menu: MeetingMicMenu, pin: MeetingInputPin?,
              note: String?, proposal: String?, sleeping: Bool, offRecord: Bool, remainingMs: Int?) {
        updateCapture?(state, elapsed, menu, pin, note, proposal, sleeping, offRecord, remainingMs)
        if state != .recording { updateMeters(mic: .init(), remote: .init(), checkSystemAudio: false) }
    }

    func updateMeters(mic: MeetingLane, remote: MeetingLane, checkSystemAudio: Bool) {
        meterUpdate?(mic, remote, checkSystemAudio)
    }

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

    private func show(_ views: [NSView], width: CGFloat, remember: Bool = false) {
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
        // Hidden arranged views can detach. Keep each width constraint on the row itself.
        surface.rowWidths = views.map { view in
            let constraint = view.widthAnchor.constraint(equalToConstant: width - 28)
            // Allow compression while dragging onto a narrower screen, before the next refit.
            constraint.priority = NSLayoutConstraint.Priority(999)
            return constraint
        }
        NSLayoutConstraint.activate(surface.rowWidths)
        panel.contentView = surface
        self.width = width
        remembersAnchor = remember
        wantsVisible = true
        if remember {
            surface.saveAnchor = { [weak self] anchor in
                if let anchor, anchor.x.isFinite, anchor.y.isFinite {
                    self?.preferredAnchor = anchor
                    UserDefaults.standard.set([Double(anchor.x), Double(anchor.y)], forKey: Self.anchorKey)
                }
                self?.refit()
            }
        }
        refit()
    }

    func refit() {
        guard wantsVisible, let surface = panel.contentView as? MeetingSurface, !surface.dragging else { return }
        let main = NSScreen.main
        let areas = (main.map { [$0] } ?? []) + NSScreen.screens.filter { $0 != main }
        let frames = areas.map(\.visibleFrame)
        let anchor = remembersAnchor ? preferredAnchor : nil
        guard let fitted = meetingPanelFrame(size: CGSize(width: width, height: 1), anchor: anchor,
                                             visibleFrames: frames) else { return }
        let limit = surface.widthAnchor.constraint(equalToConstant: fitted.width)
        limit.isActive = true
        let rowWidth = max(1, fitted.width - 28)
        for constraint in surface.rowWidths {
            constraint.constant = rowWidth
            (constraint.firstItem as? NSTextField)?.preferredMaxLayoutWidth = rowWidth
        }
        let height = ceil(surface.fittingSize.height)
        limit.isActive = false
        guard let frame = meetingPanelFrame(size: CGSize(width: fitted.width, height: height), anchor: anchor,
                                            visibleFrames: frames) else { return }
        if frame != panel.frame { panel.setFrame(frame, display: true) }
        if !panel.isVisible { panel.orderFrontRegardless() }
    }
}
