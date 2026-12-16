import AppKit
import AVFoundation
import CoreAudio
import Darwin

// Serialize events without letting a stalled Electron pipe block native Stop/Pause controls.
private final class MeetingOutput: @unchecked Sendable {
    private let writer = DispatchQueue(label: "meeting.stdout")
    private let lock = NSLock()
    private var queued = 0

    func emit(_ type: String, _ fields: [String: Any], failed: @escaping @Sendable () -> Void) {
        var message = fields
        message["type"] = type
        guard var bytes = try? JSONSerialization.data(withJSONObject: message, options: .withoutEscapingSlashes), bytes.count < 1_300_000 else { failed(); return }
        bytes.append(10)
        let size = bytes.count
        lock.lock()
        guard queued + size <= 4 * 1_300_000 else { lock.unlock(); failed(); return }
        queued += size
        lock.unlock()
        let line = bytes
        writer.async { [self] in
            defer { lock.lock(); queued -= size; lock.unlock() }
            line.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
                var sent = 0
                while sent < raw.count {
                    let count = Darwin.write(STDOUT_FILENO, raw.baseAddress!.advanced(by: sent), raw.count - sent)
                    if count < 0 && errno == EINTR { continue }
                    guard count > 0 else { failed(); return }
                    sent += count
                }
            }
        }
    }
}

@MainActor
private final class MeetingHelper {
    private struct Prompt {
        let token = UUID()
        let app: MeetingApp?
        let manual: Bool
    }

    private let process: MeetingProcesses
    private let panel = MeetingPanel()
    private let output = MeetingOutput()
    private var activity: NSObjectProtocol?
    private var config = MeetingConfig() { didSet { updateActivity() } }
    private var episodes = MeetingEpisodes()
    private var prompt: Prompt?
    private var askingMicrophone = false
    private var session: MeetingSession? { didSet { updateActivity() } }
    private var ended = [(id: String, destination: MeetingDestination)]()
    private var microphone = "unknown"
    private var systemAudio = "unknown"

    init(parent: pid_t) { process = MeetingProcesses(parent: parent) }

    private func updateActivity() {
        if session != nil || episodes.tracking {
            if activity == nil {
                activity = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep,
                                                                reason: "Watch or transcribe meetings")
            }
        } else if let activity {
            ProcessInfo.processInfo.endActivity(activity)
            self.activity = nil
        }
    }

    func status() {
        microphone = micPermission()
        let version = ProcessInfo.processInfo.operatingSystemVersion
        emit("status", ["supported": true, "unsupportedReason": NSNull(),
                        "osVersion": "\(version.majorVersion).\(version.minorVersion).\(version.patchVersion)",
                        "watcherEnabled": config.enabled,
                        "permissions": ["microphone": microphone, "systemAudio": systemAudio]])
    }

    private func micPermission() -> String {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return "granted"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "not-determined"
        @unknown default: return "restricted"
        }
    }

    private func emit(_ type: String, _ fields: [String: Any]) {
        output.emit(type, fields) { [weak self] in DispatchQueue.main.async { self?.quit() } }
    }

    func command(_ command: MeetingCommand) {
        switch command {
        case .configure(let next):
            episodes.configure(next, idle: session == nil)
            let consentChanged = !next.matchesConsent(config)
            config = next
            if consentChanged {
                if let old = prompt {
                    dismissPrompt()
                    if !next.destinations.isEmpty && (old.manual || next.enabled) {
                        let snapshot = process.snapshot(ignoring: next.ignored)
                        if old.app == nil || snapshot.apps.contains(where: { $0.identity == old.app?.identity }) {
                            showPrompt(old.app, manual: old.manual, snapshot: snapshot)
                        }
                    }
                }
                if next.destinations.isEmpty {
                    if let session { finish(session, reason: "user-stop", flush: false) }
                    ended = []
                    panel.hide()
                }
            }
            status()
        case .prompt(let pid):
            guard session == nil, prompt == nil, !config.destinations.isEmpty else { return }
            let snapshot = process.snapshot(ignoring: config.ignored)
            let app = pid.flatMap { pid in snapshot.apps.first { $0.pid == pid } }
            guard pid == nil || app != nil, showPrompt(app, manual: true, snapshot: snapshot) else {
                emit("prompt-dismissed", [:]); return
            }
        case .pause(let id): if let session, session.id == id { pause(session, true) }
        case .resume(let id): if let session, session.id == id { pause(session, false) }
        case .stop(let id): if let session, session.id == id { finish(session, reason: "user-stop") }
        case .saved(let id, let room, let event):
            guard session == nil, prompt == nil, let index = ended.firstIndex(where: { $0.id == id && $0.destination.id == room })
            else { return }
            let destination = ended.remove(at: index).destination
            panel.toast("Saved to \(destination.label)", action: "Open") { [weak self] in self?.open(destination.id, event) }
        case .quit: quit()
        }
    }

    @discardableResult
    private func showPrompt(_ app: MeetingApp?, manual: Bool, snapshot: MeetingProcesses.Snapshot) -> Bool {
        // Dismiss suppresses the passive episode, not an explicit later manual request.
        let choices = snapshot.apps.filter { manual || !episodes[$0.identity].dismissed }
            .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        guard app.map({ choices.contains($0) }) ?? !choices.isEmpty else { return false }
        let current = Prompt(app: app, manual: manual)
        prompt = current
        panel.prompt(app: app, choices: choices, config: config, manual: manual) { [weak self] chosen, id in
            self?.consent(token: current.token, app: chosen, id: id)
        } dismiss: { [weak self] chosen in
            guard let self, self.prompt?.token == current.token else { return }
            if let chosen { self.suppress(chosen) }
            self.cancelPrompt()
        }
        return true
    }

    private func cancelPrompt() {
        let manual = prompt?.manual == true
        dismissPrompt()
        if manual { emit("prompt-dismissed", [:]) }
    }

    private func dismissPrompt() { prompt = nil; panel.hide() }

    // Called only by the native consent button. Config changes invalidate this exact prompt token.
    private func consent(token: UUID, app: MeetingApp, id: String) {
        guard prompt?.token == token, session == nil, !askingMicrophone,
              let destination = config.destination(id), !config.ignored.contains(app.bundle) else { return }
        if micPermission() == "not-determined" {
            askingMicrophone = true
            panel.hide()
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] _ in
                DispatchQueue.main.async {
                    guard let self else { return }
                    self.askingMicrophone = false
                    self.status()
                    self.begin(token: token, app: app, destination: destination)
                }
            }
        } else {
            begin(token: token, app: app, destination: destination)
        }
    }

    private func begin(token: UUID, app: MeetingApp, destination: MeetingDestination) {
        guard let prompt, prompt.token == token, config.destination(destination.id) == destination else { return }
        // No fallback to a different process if the selected target disappeared while TCC was open.
        let snapshot = process.snapshot(ignoring: config.ignored)
        // The mic trigger can disappear while the system permission sheet is open, before the next tick.
        guard snapshot.hasConsentTrigger(for: app, manual: prompt.manual) else { cancelPrompt(); return }
        dismissPrompt()
        suppress(app)
        do {
            guard micPermission() == "granted" else { throw MeetingAudioError.microphone }
            guard snapshot.apps.contains(app) else { throw MeetingAudioError.app }
            let next = MeetingSession(app: app, destination: destination, manual: prompt.manual,
                                      usingMic: snapshot.usingMic(app))
            try startAudio(next, scope: snapshot.scope(app) ?? [])
            episodes.captureStarted()
            session = next
            emit("session-started", ["sessionId": next.id, "appName": app.name, "bundleId": app.bundle,
                                     "pid": app.pid, "destinationId": destination.id, "startedAtMs": next.startedAt])
            showSession(next)
        } catch { failStartup(error as? MeetingAudioError ?? .failed) }
    }

    private func startAudio(_ session: MeetingSession, scope: [AudioObjectID]) throws {
        let audio = MeetingAudio()
        let id = audio.id
        try audio.start(scope: scope) { [weak self] in
            DispatchQueue.main.async { [weak self] in
                guard let self, let active = self.session, active.audio?.id == id else { return }
                self.recover(active, preserveAudio: true)
            }
        }
        session.audio = audio
        session.scope = scope
        session.devices = MeetingDevices(excluding: audio.aggregate)
        session.recoverBy = nil
    }

    private func showSession(_ active: MeetingSession) {
        panel.capture(app: active.app.name, paused: active.paused, elapsed: elapsed(active)) { [weak self, weak active] in
            guard let self, let active, self.session === active else { return }
            self.pause(active, !active.paused)
        } stop: { [weak self, weak active] in
            guard let self, let active, self.session === active else { return }
            self.finish(active, reason: "user-stop")
        } open: { [weak self, weak active] in
            guard let active, self?.session === active else { return }
            self?.open(active.destination.id, nil)
        }
    }

    private func elapsed(_ active: MeetingSession) -> Int { Int(ProcessInfo.processInfo.systemUptime - active.uptime) }

    private func pause(_ active: MeetingSession, _ paused: Bool) {
        guard active.paused != paused else { return }
        active.paused = paused
        if paused {
            active.closeAudio()
            active.recoverBy = nil
        } else {
            recover(active, preserveAudio: false)
        }
        emit("session-paused", ["sessionId": active.id, "paused": paused])
        showSession(active)
    }

    private func recover(_ active: MeetingSession, preserveAudio: Bool) {
        // Recheck permission for asynchronous engine notifications too, not just timer ticks.
        active.rebuildRoute(now: ProcessInfo.processInfo.systemUptime,
                            final: finalAudio(active, allowed: preserveAudio))
    }

    func appExited(pid: pid_t) {
        if let active = session, active.app.pid == pid { finish(active, reason: "app-exited", error: .app) }
        if prompt?.app?.pid == pid { cancelPrompt() }
        episodes.remove(pid: pid)
    }

    func tick() {
        if micPermission() != microphone { status() }
        guard episodes.tracking || session != nil else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let snapshot = process.snapshot(ignoring: config.ignored)
        let users = snapshot.micUsers
        if snapshot.streams != nil { episodes.update(users: users, now: now) }
        if let active = session {
            guard microphone == "granted" else {
                finish(active, reason: "permission-revoked", error: .microphone, flush: false); return
            }
            guard process.alive(active.app) else { finish(active, reason: "app-exited", error: .app); return }
            if active.shouldAutoEnd(snapshot: snapshot, now: now) { finish(active, reason: "auto-end"); return }
            panel.tick(app: active.app.name, paused: active.paused, elapsed: elapsed(active))
            if !active.paused { pump(active, scope: snapshot.scope(active.app), now: now) }
            return
        }
        if let current = prompt {
            if let app = current.app, !process.alive(app) || !snapshot.hasConsentTrigger(for: app, manual: current.manual) {
                cancelPrompt()
            }
            return
        }
        guard !panel.showingToast,
              let target = snapshot.apps.first(where: { users.contains($0.identity) && episodes.ready($0.identity, now: now) }) else { return }
        showPrompt(target, manual: false, snapshot: snapshot)
    }

    private func pump(_ active: MeetingSession, scope: [AudioObjectID]?, now: TimeInterval) {
        if let audio = active.audio {
            if scope != active.scope || active.devices != MeetingDevices(excluding: audio.aggregate) {
                recover(active, preserveAudio: true)
            } else {
                do { try audio.drain { sendStretch(active, source: $0, stretch: $1) } }
                catch { recover(active, preserveAudio: false) }
                if audio.remoteHasSignal && systemAudio != "granted" { systemAudio = "granted"; status() }
                return
            }
        }
        if let deadline = active.recoverBy {
            do {
                try startAudio(active, scope: scope ?? [])
            } catch {
                let code = error as? MeetingAudioError ?? .failed
                if code == .systemAudio || now >= deadline {
                    finish(active, reason: code == .systemAudio ? "permission-revoked" : "error", error: code, flush: false)
                }
            }
        }
    }

    private func suppress(_ app: MeetingApp) { episodes.suppress(app.identity) }

    private func sendStretch(_ active: MeetingSession, source: String, stretch: MeetingStretch) {
        guard !active.paused else { return }
        emit("audio-stretch", ["sessionId": active.id, "source": source, "startedAtMs": max(active.startedAt, stretch.startedAtMs),
                               "durationMs": stretch.durationMs, "wavBase64": stretch.wav.base64EncodedString()])
    }

    private func finalAudio(_ active: MeetingSession, allowed: Bool) -> ((String, MeetingStretch) -> Void)? {
        guard allowed, !active.paused, micPermission() == "granted" else { return nil }
        return { self.sendStretch(active, source: $0, stretch: $1) }
    }

    private func finish(_ active: MeetingSession, reason: String, error: MeetingAudioError? = nil, flush: Bool = true) {
        active.closeAudio(final: finalAudio(active, allowed: flush))
        session = nil
        episodes.finish(active.app.identity, automatically: reason == "auto-end")
        panel.hide()
        if ended.count == 16 { ended.removeFirst() }
        ended.append((active.id, active.destination))
        emit("session-ended", ["sessionId": active.id, "reason": reason, "errorCode": error.map { $0.rawValue as Any } ?? NSNull()])
        if let error, error != .app { showError(error) }
    }

    private func failStartup(_ error: MeetingAudioError) {
        emit("capture-error", ["errorCode": error.rawValue])
        showError(error)
    }

    private func showError(_ error: MeetingAudioError) {
        if error == .systemAudio { systemAudio = "denied" }
        status()
        switch error {
        case .microphone, .systemAudio:
            let mic = error == .microphone
            panel.toast(mic ? "Microphone access is needed." : "System audio access is needed.", action: "Open Settings") { [weak self] in
                self?.emit("open-settings", ["kind": mic ? "microphone" : "system-audio"])
            }
        case .app: panel.toast("The selected app closed.")
        case .unavailable: panel.toast("Audio for the selected app is unavailable.")
        case .failed: panel.toast("Could not capture meeting audio.")
        }
    }

    private func open(_ room: String, _ thread: String?) {
        emit("open-destination", ["roomId": room, "threadId": thread.map { $0 as Any } ?? NSNull()])
    }

    func quit() -> Never {
        session?.audio?.close()
        if let activity { ProcessInfo.processInfo.endActivity(activity) }
        panel.hide()
        exit(0)
    }
}

@main
struct MeetingHelperMain {
    @MainActor static func main() {
        guard CommandLine.arguments.count == 2, let pid = pid_t(CommandLine.arguments[1]), pid > 1, pid != getpid() else { exit(2) }
        signal(SIGPIPE, SIG_IGN)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let helper = MeetingHelper(parent: pid)
        let parent = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .main)
        parent.setEventHandler { helper.quit() }
        parent.setRegistrationHandler { if kill(pid, 0) == -1 && errno == ESRCH { helper.quit() } }
        parent.resume()
        let signals = [SIGTERM, SIGINT].map { number in
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .main)
            source.setEventHandler { helper.quit() }
            source.resume()
            return source
        }
        let terminated = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didTerminateApplicationNotification,
                                                                           object: nil, queue: .main) { note in
            if let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication {
                MainActor.assumeIsolated { helper.appExited(pid: app.processIdentifier) }
            }
        }
        let timer = Timer(timeInterval: 0.25, repeats: true) { _ in MainActor.assumeIsolated { helper.tick() } }
        RunLoop.main.add(timer, forMode: .common)
        DispatchQueue.global(qos: .userInitiated).async {
            var chunk = [UInt8](repeating: 0, count: 16_384)
            var reader = MeetingLineReader()
            while true {
                let count = chunk.withUnsafeMutableBytes { Darwin.read(STDIN_FILENO, $0.baseAddress!, $0.count) }
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else { break }
                for line in reader.append(Data(chunk.prefix(count))) {
                    if let command = MeetingCommand.decode(line) { DispatchQueue.main.sync { helper.command(command) } }
                }
            }
            DispatchQueue.main.async { helper.quit() }
        }
        helper.status()
        withExtendedLifetime((parent, signals, terminated, timer)) { app.run() }
    }
}
