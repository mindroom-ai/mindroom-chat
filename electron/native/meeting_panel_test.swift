import AppKit

@main
@MainActor
private enum MeetingPanelTests {
    static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        expect(!NSScreen.screens.isEmpty, "Meeting panel tests need an AppKit screen")
        let recorder = MeetingPanel(languages: ["en"])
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
        close?.performClick(nil)
        recorder.updateCompletion(session: a, stage: .preparing)
        expect(!window.isVisible, "A dismissed progress panel must not reopen on update")
        saved(a, room: "!other:example.org")
        expect(!window.isVisible, "A different destination must not replace dismissed progress")
        saved(a)
        expect(hasLabel("Transcript saved with gaps") && button("Open transcript") != nil && recorder.showingToast,
               "Confirmed partial save must retain its durable Open action and warning")
        button("Open transcript")?.performClick(nil)
        expect(opened?.0 == destination.id && opened?.1 == "$example-row" && !window.isVisible,
               "Open must use the pinned room and event, and close the toast")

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
        print("Meeting panel tests passed: nonactivating controls, pinned progress, dismissal, terminal outcomes and stale actions")
    }

    private static func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
        guard condition() else {
            FileHandle.standardError.write(Data("FAIL: \(message)\n".utf8))
            exit(1)
        }
    }
}
