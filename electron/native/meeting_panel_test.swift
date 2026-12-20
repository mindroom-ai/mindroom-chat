import AppKit

@main
@MainActor
private enum MeetingPanelTests {
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        expect(!NSScreen.screens.isEmpty, "Meeting panel tests need an AppKit screen")
        let recorder = MeetingPanel(icon: NSImage(size: NSSize(width: 22, height: 22)), languages: ["en"])
        let window = recorder.testWindow
        expect(window.styleMask.contains(.nonactivatingPanel) && window.becomesKeyOnlyIfNeeded &&
               !window.hidesOnDeactivate && window.sharingType == .none, "Panel must stay nonactivating and shielded")

        var stopped = false
        var opened: (String, String)?
        func capture() {
            recorder.capture(app: String(repeating: "Synthetic app ", count: 20), personal: true,
                toggle: {}, stop: { stopped = true }, open: {}, choose: { _ in }, confirm: {}, cancel: {}, settings: {})
            recorder.tick(state: .recording, elapsed: 6, menu: MeetingMicMenu(nil, selected: nil, suggested: nil),
                          pin: nil, note: nil, proposal: nil, sleeping: false)
        }
        func views(_ root: NSView?) -> [NSView] {
            guard let root, !root.isHidden else { return [] }
            return [root] + root.subviews.flatMap { views($0) }
        }
        func hasLabel(_ value: String) -> Bool {
            views(window.contentView).contains { ($0 as? NSTextField)?.stringValue == value }
        }
        func button(_ name: String) -> NSButton? {
            views(window.contentView).compactMap { $0 as? NSButton }.first {
                $0.title == name || $0.accessibilityLabel() == name
            }
        }
        let destination = MeetingDestination(id: "!garden:example.org", label: "Garden")
        let a = "test-session-a", b = "test-session-b"
        func saved(_ session: String, room: String = "!garden:example.org") {
            recorder.saved(session: session, room: room, event: "$example-row", partial: true) { opened = ($0, $1) }
        }

        capture()
        let stop = button("Stop")
        expect(window.isVisible && hasLabel("Recording") && hasLabel("00:06"), "Actual recording header missing")
        expect(stop?.acceptsFirstMouse(for: nil) == true && stop?.image != nil && button("Pause") != nil,
               "Native recording actions must have a first-click target and a symbol")
        window.contentView?.layoutSubtreeIfNeeded()
        let fields = views(window.contentView).compactMap { $0 as? NSTextField }
        let state = fields.first { $0.stringValue == "Recording" }
        let elapsed = fields.first { $0.stringValue == "00:06" }
        expect(state.map { field in
            guard let font = field.font else { return false }
            let textWidth = (field.stringValue as NSString).size(withAttributes: [.font: font]).width
            return field.frame.width >= textWidth
        } == true,
               "Recording must fit next to the padded controls")
        let timerX = elapsed?.frame.minX
        let pause = button("Pause") as? MeetingButton
        let toggleWidth = pause?.frame.width
        assertCapsule(pause)
        assertCapsule(stop as? MeetingButton)
        assertCapsule(button("Open room") as? MeetingButton)
        recorder.tick(state: .paused, elapsed: 6, menu: MeetingMicMenu(nil, selected: nil, suggested: nil),
                      pin: nil, note: nil, proposal: nil, sleeping: false)
        window.contentView?.layoutSubtreeIfNeeded()
        expect(timerX != nil && elapsed?.frame.minX == timerX && pause?.frame.width == toggleWidth,
               "Changing between Pause and Resume must not move the timer")
        expect(pause?.title == "Resume" && pause?.isEnabled == false,
               "Pause must keep the Resume title and disable it until a mic is available")
        assertCapsule(pause)
        let brand = views(window.contentView).compactMap { $0 as? MeetingBrand }.first
        for appearance in [NSAppearance.Name.aqua, .darkAqua] {
            window.appearance = NSAppearance(named: appearance)
            expect(brand.map { ($0.rimColor != nil) == (appearance == .darkAqua) } == true,
                   "The logo must pick up a rim only on dark glass")
            // Neutral glass samples from the owned light and dark panel renders.
            let tone: CGFloat = (appearance == .darkAqua ? 75 : 199) / 255
            let glass = NSColor(srgbRed: tone, green: tone, blue: tone, alpha: 1)
            assertContrast(button("Open room") as? MeetingButton, over: glass)
            assertContrast(stop as? MeetingButton, over: glass)
            expect(pause.map { $0.capsuleColors.fill.alphaComponent < 0.07 } == true,
                   "Disabled Resume must have a softer fill than an available action")
        }
        window.appearance = nil

        let longMic = MeetingInput(object: 1, uid: "synthetic-mic", label: String(repeating: "Wide microphone ", count: 5), transport: 0)
        let inventory = MeetingInputInventory(topology: .init(input: 1, output: nil, available: [1]), inputs: [longMic],
                                              unresolvedUIDs: [], outputTransport: nil, directions: [:])
        let menu = MeetingMicMenu(inventory, selected: longMic.pin, suggested: nil)
        for captureState in [MeetingPanel.CaptureState.paused, .recording] {
            recorder.tick(state: captureState, elapsed: 6, menu: menu, pin: longMic.pin, note: nil,
                          proposal: captureState == .paused ? "Use this mic?" : nil, sleeping: false)
            window.contentView?.layoutSubtreeIfNeeded()
            let fields = views(window.contentView).compactMap { $0 as? NSTextField }
            expect(fields.contains { $0.stringValue == longMic.label }, "Expected the long mic name in the meter row")
            for text in ["Mic", "App"] {
                let caption = fields.first { $0.stringValue == text }
                expect(caption.map { field in
                    guard let font = field.font else { return false }
                    return field.visibleRect.width >= (text as NSString).size(withAttributes: [.font: font]).width
                } == true, "The \(text) meter caption must stay onscreen after refit with a long mic name")
            }
        }
        stop?.performClick(nil)
        expect(stopped, "Stop did not call the real panel action")

        recorder.stopping()
        expect(window.isVisible && hasLabel("Stopping recording…") && !hasLabel("Recording stopped") &&
               button("Stop") == nil && button("Pause") == nil, "Stop must replace recording controls before audio closes")
        recorder.updateCompletion(session: a, stage: .preparing)
        expect(hasLabel("Stopping recording…"), "Stopping must not accept completion updates before audio closes")

        recorder.finishing(session: a, destination: destination)
        expect(recorder.testWindow === window && window.isVisible && !recorder.showingToast,
               "A clean end should reuse the same panel without blocking the watcher")
        expect(hasLabel("Recording stopped") && hasLabel("Finishing remaining audio…") && button("Stop") == nil,
               "Completed capture must not still look like recording")
        recorder.updateCompletion(session: b, stage: .preparing)
        expect(hasLabel("Finishing remaining audio…"), "Unpinned preparing update changed the panel")
        recorder.updateCompletion(session: a, stage: .preparing)
        expect(window.isVisible && hasLabel("Preparing transcript…"), "Preparing stage hid or failed to update the panel")
        let close = button("Dismiss meeting status")
        expect(close != nil, "Progress needs an accessible close action")
        window.contentView?.layoutSubtreeIfNeeded()
        assertCapsule(close as? MeetingButton)
        close?.performClick(nil)
        recorder.updateCompletion(session: a, stage: .preparing)
        expect(!window.isVisible, "A dismissed progress panel must not reopen on update")
        saved(a, room: "!other:example.org")
        expect(!window.isVisible, "A different destination must not replace dismissed progress")
        saved(a)
        expect(hasLabel("Transcript saved with gaps") && button("Open transcript") != nil && recorder.showingToast,
               "Confirmed partial save must retain its durable Open action and warning")
        let openTranscript = button("Open transcript") as? MeetingButton
        expect(openTranscript?.capsuleStyle == .primary, "The transcript action must have primary emphasis")
        window.contentView?.layoutSubtreeIfNeeded()
        assertCapsule(openTranscript)
        assertContrast(openTranscript, over: .windowBackgroundColor)
        button("Open transcript")?.performClick(nil)
        expect(opened?.0 == destination.id && opened?.1 == "$example-row" && !window.isVisible,
               "Open must use the pinned room and event, and close the toast")

        for dismissProgress in [false, true] {
            recorder.finishing(session: a, destination: destination)
            let oldTimer = recorder.testExpiration
            let oldClose = button("Dismiss meeting status")
            expect(window.isVisible && oldTimer != nil && oldClose != nil, "Expected a live progress pin")
            if dismissProgress { oldClose?.performClick(nil) }
            capture()
            recorder.updateCompletion(session: a, stage: .preparing)
            saved(a)
            oldTimer?.fire()
            oldClose?.performClick(nil)
            expect(window.isVisible && hasLabel("Recording"), "Replaced nonterminal progress must not affect the new recorder")
        }
        for (stage, copy) in [(MeetingCompletionStage.empty, "No transcript was created."),
                              (.failed, "Transcription could not continue."), (.unconfirmed, "Couldn’t confirm the transcript.")] {
            recorder.finishing(session: a, destination: destination)
            recorder.updateCompletion(session: a, stage: stage)
            expect(hasLabel(copy) && button("Open transcript") == nil && !recorder.showingToast,
                   "Non-save terminal display must be honest and not block the watcher")
            let oldTimer = recorder.testExpiration
            capture()
            oldTimer?.fire()
            close?.performClick(nil)
            saved(a)
            expect(window.isVisible && hasLabel("Recording"), "Old callbacks must not replace or hide a new recorder")
        }
        recorder.finishing(session: b, destination: destination)
        recorder.testExpiration?.fire()
        expect(hasLabel("Couldn’t confirm the transcript."), "Orphaned progress needs a finite, unconfirmed outcome")
        recorder.testExpiration?.fire()
        expect(!window.isVisible, "Terminal notice must auto-hide")
        recorder.hide()
        saved(b)
        expect(!window.isVisible, "Owner cleanup invalidates late completion")

        let legacy = MeetingPanel(showsCompletionProgress: false, languages: ["en"])
        legacy.stopping()
        legacy.finishing(session: a, destination: destination)
        expect(!legacy.testWindow.isVisible && legacy.testExpiration == nil,
               "A launcher without completion updates must hide at end without scheduling a timeout")
        legacy.saved(session: a, room: destination.id, event: "$legacy-row", partial: false) { opened = ($0, $1) }
        let legacyOpen = views(legacy.testWindow.contentView).compactMap { $0 as? NSButton }.first { $0.title == "Open transcript" }
        expect(legacy.testWindow.isVisible && legacy.showingToast, "A hidden legacy end must still accept a confirmed save")
        legacyOpen?.performClick(nil)
        expect(opened?.0 == destination.id && opened?.1 == "$legacy-row" && !legacy.testWindow.isVisible,
               "The legacy save action must open the pinned transcript and close the toast")
        print("Meeting panel tests passed: nonactivating controls, pinned progress, dismissal, terminal outcomes and stale actions")
    }

    private static func assertCapsule(_ button: MeetingButton?) {
        guard let button else { return expect(false, "Missing capsule") }
        let rects = button.capsuleContentRects(in: button.bounds)
        let content = rects.title.isEmpty ? rects.image : rects.image.union(rects.title)
        expect(!rects.image.isEmpty && button.bounds.contains(content) &&
               abs(content.midX - button.bounds.midX) < 0.25, "Capsule contents must be inset and centered as a group")
        if !rects.title.isEmpty {
            let gap = max(rects.title.minX - rects.image.maxX, rects.image.minX - rects.title.maxX)
            expect(content.minX - button.bounds.minX >= 9 && gap >= 4 && gap <= 6,
                   "Titled capsules need real side insets and space between the icon and text")
        }
    }

    private static func assertContrast(_ button: MeetingButton?, over glass: NSColor) {
        guard let button else { return expect(false, "Missing capsule") }
        func luminance(_ color: NSColor) -> CGFloat {
            guard let rgb = color.usingColorSpace(.sRGB) else { return .nan }
            func linear(_ value: CGFloat) -> CGFloat {
                value <= 0.04045 ? value / 12.92 : pow((value + 0.055) / 1.055, 2.4)
            }
            return 0.2126 * linear(rgb.redComponent) + 0.7152 * linear(rgb.greenComponent) + 0.0722 * linear(rgb.blueComponent)
        }
        button.effectiveAppearance.performAsCurrentDrawingAppearance {
            let (foreground, fill) = button.capsuleColors
            let background = glass.blended(withFraction: fill.alphaComponent, of: fill.withAlphaComponent(1)) ?? fill
            let f = luminance(foreground), b = luminance(background)
            expect(foreground.alphaComponent == 1 && (max(f, b) + 0.05) / (min(f, b) + 0.05) >= 4.5,
                   "Enabled title and symbol colors need 4.5:1 contrast")
        }
    }

    private static func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
        guard condition() else {
            FileHandle.standardError.write(Data("FAIL: \(message)\n".utf8))
            exit(1)
        }
    }
}
