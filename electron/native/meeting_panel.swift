import AppKit
import CoreFoundation
import QuartzCore

@MainActor
final class MeetingPanel {
    enum CaptureState: String {
        case recording = "Recording", paused = "Paused", reconnecting = "Reconnecting audio"
    }

    private let panel = MeetingPanelWindow(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                                          backing: .buffered, defer: false)
    private let icon: NSImage?
    private let showsCompletionProgress: Bool
    private let strings: [String: String]
    // This pin belongs only to the panel, not to capture or watcher activity.
    private var ended: (id: String, destination: MeetingDestination)?
    private var timer: Timer?
    #if MEETING_PANEL_TEST
    var testWindow: NSPanel { panel }
    var testExpiration: Timer? { timer }
    #endif
    private weak var progressDetail: NSTextField?
    private weak var spinner: NSProgressIndicator?
    private weak var stillProgress: NSImageView?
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
    private var updateCapture: ((CaptureState, Int, MeetingMicMenu, MeetingInputPin?, String?, String?, Bool) -> Void)?
    private var meterUpdate: ((MeetingLane, MeetingLane, Bool) -> Void)?
    private(set) var showingToast = false

    init(icon: NSImage? = nil, showsCompletionProgress: Bool = true, languages: [String] = Locale.preferredLanguages) {
        self.icon = icon
        self.showsCompletionProgress = showsCompletionProgress
        strings = languages.lazy.compactMap { code -> [String: String]? in
            let language = Locale.Language(identifier: code)
            let base = language.languageCode?.identifier ?? "en"
            let key = base == "zh" && language.maximalIdentifier.contains("-Hant") ? "zh-TW" : base
            return meetingPanelStrings[key]
        }.first ?? meetingPanelStrings["en", default: [:]]
        panel.title = "Meeting transcription"
        panel.animationBehavior = .none
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.allowsToolTipsWhenApplicationIsInactive = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.becomesKeyOnlyIfNeeded = true
        panel.autorecalculatesKeyViewLoop = true
        panel.isReleasedWhenClosed = false
        panel.sharingType = .none
    }

    func hide() {
        ended = nil
        clearContent()
    }

    private func clearContent() {
        timer?.invalidate()
        timer = nil
        showingToast = false
        progressDetail = nil
        spinner?.stopAnimation(nil)
        spinner = nil
        stillProgress = nil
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
                appChanged: @escaping () -> Void, transcribe: @escaping (MeetingApp, String, MeetingInputPin) -> Void, dismiss: @escaping (MeetingApp?) -> Void) {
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
        let start = button("Transcribe") { [weak destination, weak micPicker] in
            let index = (destination?.indexOfSelectedItem ?? 0) - 1
            guard config.destinations.indices.contains(index), let target = selectedApp(), let pin = micPicker?.micPin else { return }
            transcribe(target, config.destinations[index].id, pin)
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
                 label("Records the microphone you choose and all audio from the selected app, including every browser tab. You can change the mic during recording. If it disconnects, recording pauses instead of switching mics. Echo cancellation may use other Mac audio as a temporary reference, but only the selected app is recorded as meeting playback."),
                 micPicker, warning]
        if manual { body.append(label("Use Stop to end recording. Closing a tab may not stop it.")) }
        body += [label("Transcript & notes", bold: true), destination, audience, row([NSView(), cancel, start])]
        show(body, width: width, remember: true)
    }

    func capture(app: String, personal: Bool, toggle: @escaping () -> Void, stop: @escaping () -> Void,
                 open: @escaping () -> Void, choose: @escaping (MeetingInputPin) -> Void,
                 confirm: @escaping () -> Void, cancel: @escaping () -> Void, settings: @escaping () -> Void) {
        hide()
        let state = label("", size: 14, bold: true)
        let indicator = label("●", size: 12)
        indicator.setAccessibilityElement(false)
        let brand = MeetingBrand(icon: icon)
        state.maximumNumberOfLines = 1
        state.lineBreakMode = .byTruncatingTail
        state.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let duration = NSTextField(labelWithString: "00:00")
        duration.font = .monospacedDigitSystemFont(ofSize: 12, weight: .medium)
        duration.textColor = .secondaryLabelColor
        duration.alignment = .right
        duration.setContentCompressionResistancePriority(.required, for: .horizontal)
        duration.setAccessibilityLabel("Elapsed recording time")
        duration.widthAnchor.constraint(equalToConstant: 52).isActive = true
        let stopButton = capsule("Stop", symbol: "stop.fill", style: .critical, stop)
        let toggleButton = capsule("Pause", symbol: "pause.fill", toggle)
        let pauseIcon = toggleButton.image
        let resumeIcon = symbol("play.fill")
        let toggleWidth = max(toggleButton.intrinsicContentSize.width, MeetingButton.capsuleWidth("Resume", image: resumeIcon))
        toggleButton.widthAnchor.constraint(equalToConstant: toggleWidth).isActive = true
        let appLabel = NSTextField(labelWithString: "\(personal ? "Private" : "Shared") · \(app)")
        appLabel.font = .systemFont(ofSize: 11.5)
        appLabel.textColor = .secondaryLabelColor
        appLabel.lineBreakMode = .byTruncatingTail
        appLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        appLabel.toolTip = app
        let micTrack = MeetingMeterTrack(), appTrack = MeetingMeterTrack()
        [micTrack, appTrack].forEach {
            $0.widthAnchor.constraint(equalToConstant: 46).isActive = true
            $0.heightAnchor.constraint(equalToConstant: 4).isActive = true
            $0.setAccessibilityElement(false)
        }
        func meterCaption(_ title: String) -> NSTextField {
            let caption = NSTextField(labelWithString: title)
            caption.font = .systemFont(ofSize: 11)
            caption.textColor = .secondaryLabelColor
            caption.setContentCompressionResistancePriority(.required, for: .horizontal)
            return caption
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
        updateCapture = { [weak self] status, elapsed, menu, pin, explanation, proposal, sleeping in
            if state.stringValue != status.rawValue {
                state.stringValue = status.rawValue
                indicator.textColor = status == .recording ? .systemRed : .secondaryLabelColor
                toggleButton.title = status == .paused ? "Resume" : "Pause"
                toggleButton.image = status == .paused ? resumeIcon : pauseIcon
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
            let text = [explanation, proposal, (proposal != nil || (paused && pin?.bluetooth == true))
                ? Self.bluetoothWarning : nil].compactMap { $0 }.joined(separator: "\n")
            let resize = micPicker.isHidden == paused || note.stringValue != text || confirmation.isHidden == (proposal != nil)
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
        show([row([brand, indicator, state, NSView(), duration, toggleButton, stopButton]),
              row([appLabel, NSView(), capsule("Open room", symbol: "arrow.up.right.square", open)]),
              row([meterCaption("Mic"), micTrack, micName, NSView(), meterCaption("App"), appTrack]),
              micPicker, note, confirmation, hints], width: 384, remember: true)
    }

    func tick(state: CaptureState, elapsed: Int, menu: MeetingMicMenu, pin: MeetingInputPin?,
              note: String?, proposal: String?, sleeping: Bool) {
        updateCapture?(state, elapsed, menu, pin, note, proposal, sleeping)
        if state != .recording { updateMeters(mic: .init(), remote: .init(), checkSystemAudio: false) }
    }

    func updateMeters(mic: MeetingLane, remote: MeetingLane, checkSystemAudio: Bool) {
        meterUpdate?(mic, remote, checkSystemAudio)
    }

    func stopping() {
        let title = text("stopping")
        show([label(title, size: 14, bold: true)], width: 304, remember: true)
        announce(title)
        // Draw before the synchronous audio teardown can stall AppKit's run loop.
        panel.displayIfNeeded()
        CATransaction.flush()
    }

    func finishing(session: String, destination: MeetingDestination) {
        hide()
        ended = (session, destination)
        guard showsCompletionProgress else { return }
        let indicator = NSProgressIndicator(frame: .zero)
        indicator.style = .spinning
        indicator.controlSize = .small
        indicator.setAccessibilityElement(false)
        let still = NSImageView(image: symbol("hourglass") ?? NSImage())
        still.setAccessibilityElement(false)
        still.contentTintColor = .secondaryLabelColor
        let signal = NSView()
        signal.widthAnchor.constraint(equalToConstant: 18).isActive = true
        signal.heightAnchor.constraint(equalToConstant: 18).isActive = true
        for icon in [indicator, still] as [NSView] {
            icon.frame = NSRect(x: 1, y: 1, width: 16, height: 16)
            signal.addSubview(icon)
        }
        spinner = indicator
        stillProgress = still
        let detail = label(text("sending"))
        detail.heightAnchor.constraint(greaterThanOrEqualToConstant: 30).isActive = true
        progressDetail = detail
        refreshAppearance()
        completionCard(title: text("stopped"), detail: detail, signal: signal)
        announce(detail.stringValue)
        // Existing budgets: up to 120s to drain (including early admission), 15s to leave,
        // and 90s to confirm in Matrix. Leave margin for the pipes and scheduling.
        expire(after: 240) { panel in
            panel.updateCompletion(session: session, stage: .unconfirmed)
        }
    }

    func updateCompletion(session: String, stage: MeetingCompletionStage) {
        guard ended?.id == session else { return }
        if stage == .preparing {
            guard let detail = progressDetail, detail.stringValue != text("preparing") else { return }
            detail.stringValue = text("preparing")
            refit()
            announce(detail.stringValue)
            return
        }
        ended = nil
        guard progressDetail != nil else { return }
        clearContent()
        let title = text(stage.rawValue)
        completionCard(title: title)
        announce(title)
        expire(after: 6)
    }

    func saved(session: String, room: String, event: String, partial: Bool, open: @escaping (String, String) -> Void) {
        guard let ended, ended.id == session, ended.destination.id == room, !event.isEmpty else { return }
        hide()
        let title = text(partial ? "savedWithGaps" : "saved")
        let action = capsule(text("open"), symbol: "arrow.up.right.square", style: .primary) {}
        let icon = NSImageView(image: symbol(partial ? "exclamationmark.triangle.fill" : "checkmark.circle.fill") ?? NSImage())
        icon.contentTintColor = partial ? .systemOrange : .systemGreen
        icon.setAccessibilityElement(false)
        let detail = label(partial ? "\(ended.destination.label)\n\(text("gap"))" : ended.destination.label)
        completionCard(title: title, detail: detail, signal: icon, action: action)
        onCard(action) { panel in
            panel.hide()
            open(ended.destination.id, event)
        }
        announce(title)
        showingToast = true
        expire(after: 6)
    }

    private func completionCard(title: String, detail: NSTextField? = nil, signal: NSView? = nil, action: NSButton? = nil) {
        let close = capsule("", symbol: "xmark") {}
        close.toolTip = text("dismissStatus")
        close.setAccessibilityLabel(text("dismissStatus"))
        close.keyEquivalent = "\u{1b}"
        let heading = label(title, size: 14, bold: true)
        var items = [row([signal, heading, NSView(), close].compactMap { $0 }) as NSView]
        if let detail { items.append(detail) }
        if let action { items.append(row([NSView(), action])) }
        show(items, width: 304, remember: true)
        onCard(close) { $0.clearContent() }
    }

    private func onCard(_ button: MeetingButton, perform: @escaping (MeetingPanel) -> Void) {
        let content = panel.contentView
        button.perform = { [weak self, weak content] in
            guard let self, let content, self.panel.contentView === content else { return }
            perform(self)
        }
    }

    private func announce(_ message: String) {
        guard panel.isVisible else { return }
        NSAccessibility.post(element: NSApp as Any, notification: .announcementRequested,
                             userInfo: [.announcement: message, .priority: NSAccessibilityPriorityLevel.medium.rawValue])
    }

    func refreshAppearance() {
        (panel.contentView as? MeetingSurface)?.updateAppearance()
        let reduced = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        spinner?.isHidden = reduced
        stillProgress?.isHidden = !reduced
        if reduced { spinner?.stopAnimation(nil) } else { spinner?.startAnimation(nil) }
    }

    func toast(_ text: String, action: String? = nil, perform: (() -> Void)? = nil) {
        hide()
        var items: [NSView] = [label(text, size: 14, bold: true)]
        if let action, let perform { items.append(row([NSView(), button(action, perform)])) }
        show(items, width: 332)
        showingToast = true
        expire(after: 6)
    }

    private func expire(after seconds: TimeInterval, _ action: @escaping @MainActor @Sendable (MeetingPanel) -> Void = { $0.clearContent() }) {
        let timer = Timer(timeInterval: seconds, repeats: false) { [weak self] timer in
            MainActor.assumeIsolated {
                guard let self, self.timer === timer else { return }
                action(self)
            }
        }
        self.timer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    private func text(_ key: String) -> String { strings[key] ?? meetingPanelStrings["en"]?[key] ?? key }

    private func show(_ views: [NSView], width: CGFloat, remember: Bool = false) {
        let surface = MeetingSurface(frame: .zero)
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
        if frame != panel.frame {
            panel.setFrame(frame, display: true)
            panel.invalidateShadow()
        }
        if !panel.isVisible { panel.orderFrontRegardless() }
    }
}
