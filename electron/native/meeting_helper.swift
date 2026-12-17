import AppKit
import AVFoundation
import CoreAudio
import Darwin

// Serialize events without letting a stalled Electron pipe block native Stop/Pause controls.
private final class MeetingOutput: @unchecked Sendable {
    private let writer = DispatchQueue(label: "meeting.stdout")
    private let lock = NSLock()
    private var budget = MeetingOutputBudget()

    var canEmitAudio: Bool {
        lock.lock()
        defer { lock.unlock() }
        // Only the main loop produces reliable frames; the writer can only free space here.
        return budget.reliable <= MeetingOutputBudget.reliableLimit - MeetingOutputBudget.maxFrameBytes
    }

    @discardableResult
    func emit(_ type: String, _ fields: [String: Any], sideLimit: Int? = nil, failed: @escaping @Sendable () -> Void) -> Bool {
        let side = sideLimit != nil
        if side {
            guard lock.try() else { return false }
            guard !budget.side, budget.reliable == 0 else { lock.unlock(); return false }
        }
        var message = fields
        message["type"] = type
        guard var bytes = try? JSONSerialization.data(withJSONObject: message, options: .withoutEscapingSlashes),
              bytes.count < MeetingOutputBudget.maxFrameBytes else {
            if side { lock.unlock() } else { failed() }
            return false
        }
        bytes.append(10)
        let size = bytes.count
        if !side { lock.lock() }
        guard budget.reserve(size, sideLimit: sideLimit) else {
            lock.unlock()
            if !side { failed() }
            return false
        }
        lock.unlock()
        let line = bytes
        writer.async { [self] in
            defer { lock.lock(); budget.release(size, sideLimit: sideLimit); lock.unlock() }
            if type == "telemetry" {
                var fd = pollfd(fd: STDOUT_FILENO, events: Int16(POLLOUT), revents: 0)
                let ready = poll(&fd, 1, 0)
                if ready == 0 || (ready < 0 && errno == EINTR) { return }
                if ready < 0 || fd.revents & Int16(POLLERR | POLLHUP | POLLNVAL) != 0 { failed(); return }
                guard fd.revents & Int16(POLLOUT) != 0 else { return }
            }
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
        return true
    }
}

@MainActor
private final class MeetingHelper {
    private struct Prompt {
        let token = UUID()
        let offerID: String
        let app: MeetingApp?
        let manual: Bool
    }

    private let process: MeetingProcesses
    private let panel = MeetingPanel()
    private let output = MeetingOutput()
    private var activity: NSObjectProtocol?
    private var mode: MeetingActivity = .none
    private var slowTimer: Timer?
    private var fastTimer: Timer?
    private var observations = [(NotificationCenter, NSObjectProtocol)]()
    private var shuttingDown = false
    private var sleep = MeetingSleep()
    private var inputReader = MeetingInputReader()
    private var waitingPermission = false
    private var config = MeetingConfig() { didSet { updateActivity() } }
    private var episodes = MeetingEpisodes()
    private var prompt: Prompt?
    private var session: MeetingSession? { didSet { updateActivity() } }
    private var ended = [(id: String, destination: MeetingDestination)]()
    private var microphone = "unknown"
    private var systemAudio = "unknown"

    init(parent: pid_t) { process = MeetingProcesses(parent: parent) }

    private func updateActivity() {
        let desired = MeetingActivity.desired(shuttingDown: shuttingDown, sleeping: sleep.sleeping,
            running: session?.paused == false && session?.audio != nil && session?.ending == nil, managing: episodes.tracking || session != nil)
        guard mode != desired else { return }
        if let activity { ProcessInfo.processInfo.endActivity(activity); self.activity = nil }
        fastTimer?.invalidate()
        fastTimer = nil
        mode = desired
        switch desired {
        case .none: break
        case .observing:
            activity = ProcessInfo.processInfo.beginActivity(options: .userInitiatedAllowingIdleSystemSleep,
                                                            reason: "Watch or manage meetings")
        case .recording:
            activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .idleSystemSleepDisabled],
                                                            reason: "Record meeting audio")
            let timer = Timer(timeInterval: 0.1, repeats: true) { [weak self] timer in
                MainActor.assumeIsolated {
                    if self?.fastTimer === timer { self?.meterTick() }
                }
            }
            fastTimer = timer
            RunLoop.main.add(timer, forMode: .common)
        }
    }

    func observe() {
        let workspace = NSWorkspace.shared.notificationCenter
        func add(_ center: NotificationCenter, _ name: Notification.Name,
                 _ action: @escaping @MainActor @Sendable (MeetingHelper, Notification) -> Void) {
            let token = center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                MainActor.assumeIsolated { if let self { action(self, note) } }
            }
            observations.append((center, token))
        }
        add(workspace, NSWorkspace.didTerminateApplicationNotification) { helper, note in
            if let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication {
                helper.appExited(pid: app.processIdentifier)
            }
        }
        add(workspace, NSWorkspace.willSleepNotification) { helper, _ in helper.willSleep() }
        add(workspace, NSWorkspace.didWakeNotification) { helper, _ in
            if helper.session?.privacy != nil, !helper.sleep.sleeping { helper.willSleep() }
            helper.wake()
        }
        add(workspace, NSWorkspace.screensDidWakeNotification) { helper, _ in helper.wake() }
        add(.default, NSApplication.didChangeScreenParametersNotification) { helper, _ in helper.panel.refit() }
        let timer = Timer(timeInterval: 0.25, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
        slowTimer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    private var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

    private func willSleep() {
        guard sleep.suspend(continuous: ContinuousClock().now, uptime: now) else { return }
        updateActivity()
        if prompt != nil { cancelPrompt() }
        guard let active = session else { return }
        active.proposal = nil
        active.interruptedBySleep = !active.paused && active.audio != nil
        if active.privacy != nil {
            active.discardAudio()
            if !active.paused { reportGap(active) }
            if let ending = active.ending { end(active, reason: ending.reason, error: ending.error); return }
        } else if (try? active.closeAudio(now: now, final: finalAudio(active, allowed: true))) == true {
            active.discardedDuringRepair = true
        }
        updateActivity()
        updateChoices(active, inventory: active.inventory)
        publishDevices(active)
        updateSession(active)
    }

    private func wake() {
        panel.refit()
        guard sleep.wake() else { return }
        session?.prepareWake(now: now)
        updateActivity()
        status()
        tick()
    }

    func status() {
        microphone = micPermission()
        let version = ProcessInfo.processInfo.operatingSystemVersion
        emit("status", ["supported": true, "unsupportedReason": NSNull(),
                        "osVersion": "\(version.majorVersion).\(version.minorVersion).\(version.patchVersion)",
                        "watcherEnabled": config.enabled, "supportsPrivacyHold": true,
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

    @discardableResult
    private func emit(_ type: String, _ fields: [String: Any], sideLimit: Int? = nil) -> Bool {
        output.emit(type, fields, sideLimit: sideLimit) { [weak self] in DispatchQueue.main.async { self?.quit() } }
    }

    func command(_ command: MeetingCommand) {
        switch command {
        case .configure(let next):
            if !next.matchesConsent(config), prompt != nil { cancelPrompt() }
            if let session, !consented(session, by: next) {
                end(session, reason: "user-stop")
            }
            episodes.configure(next, idle: session == nil)
            config = next
            status()
        case .prompt(let pid):
            guard let offerID = config.offerID, !config.enabled else { return }
            guard !sleep.sleeping, session == nil, prompt == nil else {
                emit("prompt-dismissed", ["offerId": offerID]); return
            }
            let snapshot = process.snapshot(ignoring: config.ignored)
            let app = pid.flatMap { pid in snapshot.apps.first { $0.pid == pid } }
            guard pid == nil || app != nil, showPrompt(app, manual: true, snapshot: snapshot) else {
                emit("prompt-dismissed", ["offerId": offerID]); return
            }
        case .pause(let id): if let session, session.id == id { pause(session, true, intentional: true) }
        case .resume(let id): if let session, session.id == id { resume(session, native: false) }
        case .setInputDevice(let id, let revision, let device):
            if let session, session.id == id { selectLive(session, revision: revision, device: device) }
        case .stop(let id): if let session, session.id == id { finish(session, reason: "user-stop") }
        case .discardAndEnd(let id): if let session, session.id == id { discardAndEnd(session) }
        case .saved(let id, let room, let event):
            guard let event, !event.isEmpty, session == nil, prompt == nil,
                  let index = ended.firstIndex(where: { $0.id == id && $0.destination.id == room })
            else { return }
            let destination = ended.remove(at: index).destination
            panel.toast("Saved to \(destination.label)", action: "Open transcript") { [weak self] in self?.open(destination.id, event) }
        case .quit: quit()
        }
    }

    @discardableResult
    private func showPrompt(_ app: MeetingApp?, manual: Bool, snapshot: MeetingSnapshot) -> Bool {
        // Dismiss suppresses the passive episode, not an explicit later manual request.
        let micUsers = manual ? snapshot.micUsers : []
        let choices = manual ? manualMeetingApps(snapshot.apps, micUsers: micUsers)
            : snapshot.apps.filter { !episodes[$0.identity].dismissed }
        guard !sleep.sleeping, let offerID = config.offerID, app.map({ choices.contains($0) }) ?? !choices.isEmpty else { return false }
        let current = Prompt(offerID: offerID, app: app, manual: manual)
        prompt = current
        panel.prompt(app: app, choices: choices, micUsers: micUsers, config: config, manual: manual) { [weak self] in
            self?.refreshPrompt()
        } transcribe: { [weak self] chosen, id, pin, protect in
            self?.consent(token: current.token, app: chosen, id: id, pin: pin, protect: protect)
        } dismiss: { [weak self] chosen in
            guard let self, self.prompt?.token == current.token else { return }
            if let chosen { self.suppress(chosen) }
            self.cancelPrompt()
        }
        refreshPrompt(snapshot: snapshot, initial: true)
        return true
    }

    private func refreshPrompt(snapshot: MeetingSnapshot? = nil, initial: Bool = false, clear: Bool = false) {
        guard prompt != nil, !waitingPermission, !sleep.sleeping else { return }
        let snapshot = snapshot ?? process.snapshot(ignoring: config.ignored)
        let inventory = inputReader.read(excluding: nil)
        panel.promptInputs(MeetingMicMenu(inventory, selected: panel.promptMic,
            suggested: inventory?.suggested(panel.promptApp, snapshot: snapshot, excluding: nil)), initial: initial, clear: clear)
    }

    private func cancelPrompt() {
        let offerID = prompt?.offerID
        dismissPrompt()
        if let offerID { emit("prompt-dismissed", ["offerId": offerID]) }
    }

    private func dismissPrompt() {
        prompt = nil
        waitingPermission = false
        inputReader = MeetingInputReader()
        panel.hide()
    }

    // Called only by the native consent button. Config changes invalidate this exact prompt token.
    private func consent(token: UUID, app: MeetingApp, id: String, pin: MeetingInputPin, protect: Bool) {
        guard !sleep.sleeping, !waitingPermission, let prompt, prompt.token == token, session == nil,
              let destination = config.destination(id), !config.ignored.contains(app.bundle) else { return }
        if micPermission() == "not-determined" {
            let snapshot = process.snapshot(ignoring: config.ignored)
            guard snapshot.apps.contains(app) else { cancelPrompt(); return }
            guard let trigger = snapshot.consentTrigger(for: app, manual: prompt.manual) else {
                panel.showMicInputUnavailable()
                return
            }
            guard trigger else { cancelPrompt(); return }
            guard inputReader.read(excluding: nil)?.resolve(pin) != nil else {
                refreshPrompt(snapshot: snapshot, clear: true); return
            }
            waitingPermission = true
            panel.setPromptVisible(false)
            AVCaptureDevice.requestAccess(for: .audio) { [weak self] _ in
                DispatchQueue.main.async {
                    guard let self, self.prompt?.token == token, !self.sleep.sleeping else { return }
                    self.waitingPermission = false
                    self.status()
                    self.begin(token: token, app: app, destination: destination, pin: pin, protect: protect)
                }
            }
        } else {
            begin(token: token, app: app, destination: destination, pin: pin, protect: protect)
        }
    }

    private func begin(token: UUID, app: MeetingApp, destination: MeetingDestination, pin: MeetingInputPin, protect: Bool) {
        guard !sleep.sleeping, let prompt, prompt.token == token, prompt.offerID == config.offerID,
              config.destination(destination.id) == destination, !config.ignored.contains(app.bundle),
              !protect || config.supportsPrivacyHold else { return }
        // No fallback to a different process if the selected target disappeared while TCC was open.
        let snapshot = process.snapshot(ignoring: config.ignored)
        // The mic trigger can disappear while the system permission sheet is open, before the next tick.
        guard let trigger = snapshot.consentTrigger(for: app, manual: prompt.manual) else {
            panel.showMicInputUnavailable()
            return
        }
        guard trigger else { cancelPrompt(); return }
        guard let inventory = inputReader.read(excluding: nil), inventory.resolve(pin) != nil else {
            refreshPrompt(snapshot: snapshot, clear: true)
            panel.setPromptVisible(true)
            return
        }
        do {
            guard micPermission() == "granted" else { throw MeetingAudioError.microphone }
            guard snapshot.apps.contains(app) else { throw MeetingAudioError.app }
            let next = MeetingSession(app: app, destination: destination, manual: prompt.manual,
                                      usingMic: snapshot.usingMic(app) == true, offerID: prompt.offerID,
                                      privacy: protect ? MeetingPrivacyHold() : nil)
            next.pin = pin
            try startAudio(next, scope: snapshot.scope(app), approval: pin)
            dismissPrompt()
            suppress(app)
            if systemAudio != "unknown" { systemAudio = "unknown"; status() }
            episodes.captureStarted()
            session = next
            var fields: [String: Any] = ["offerId": prompt.offerID, "manual": prompt.manual,
                "sessionId": next.id, "appName": app.name, "bundleId": app.bundle,
                "pid": app.pid, "destinationId": destination.id, "startedAtMs": next.startedAt]
            if protect { fields["privacyWindowMs"] = MeetingPrivacyHold.windowMs }
            emit("session-started", fields)
            showSession(next)
            updateChoices(next, inventory: inventory, snapshot: snapshot)
            publishDevices(next)
            updateSession(next)
        } catch {
            let code = error as? MeetingAudioError ?? .failed
            if code == .unavailable, inputReader.read(excluding: nil)?.resolve(pin) == nil {
                refreshPrompt(snapshot: snapshot, clear: true)
                panel.setPromptVisible(true)
            } else {
                dismissPrompt()
                suppress(app)
                failStartup(code, offerID: prompt.offerID)
            }
        }
    }

    private func startAudio(_ active: MeetingSession, scope: [AudioObjectID]?, approval: MeetingInputPin? = nil) throws {
        guard active.audio == nil, active.ending == nil, !active.paused, !sleep.sleeping, consented(active, by: config),
              let scope, !scope.isEmpty, let pin = active.pin,
              let input = inputReader.read(excluding: nil)?.resolve(pin), pin.mayOpen(approval: approval) else {
            throw MeetingAudioError.unavailable
        }
        guard micPermission() == "granted" else { throw MeetingAudioError.microphone }
        guard process.alive(active.app) else { throw MeetingAudioError.app }
        let audio = MeetingAudio()
        let id = audio.id
        try audio.start(scope: scope, input: input, approval: approval) { [weak self] in
            DispatchQueue.main.async { [weak self] in
                guard let self, !self.sleep.sleeping, let active = self.session, active.audio?.id == id,
                      self.validate(active) else { return }
                self.recover(active)
            }
        }
        guard micPermission() == "granted", process.alive(active.app) else {
            _ = audio.close()
            throw micPermission() == "granted" ? MeetingAudioError.app : MeetingAudioError.microphone
        }
        active.audio = audio
        active.clock.setRecording(true, now: now)
        active.scope = scope
        active.devices = MeetingDevices(excluding: audio.aggregate)
        active.clearRepair()
        active.discardedDuringRepair = false
        panel.updateMeters(mic: .init(), remote: .init(), checkSystemAudio: false)
        updateActivity()
    }

    private func consented(_ active: MeetingSession, by config: MeetingConfig) -> Bool {
        active.offerID == config.offerID && config.destination(active.destination.id) == active.destination &&
            !config.ignored.contains(active.app.bundle) && (active.privacy == nil || config.supportsPrivacyHold)
    }

    private func validateConsent(_ active: MeetingSession) -> Bool {
        guard consented(active, by: config) else { end(active, reason: "user-stop"); return false }
        guard micPermission() == "granted" else {
            end(active, reason: "permission-revoked", error: .microphone); return false
        }
        return true
    }

    private func validate(_ active: MeetingSession) -> Bool {
        guard validateConsent(active) else { return false }
        guard process.alive(active.app) else { finish(active, reason: "app-exited", error: .app); return false }
        return true
    }

    private func showSession(_ active: MeetingSession) {
        panel.capture(app: active.app.name, personal: active.destination.personal == true, protected: active.privacy != nil) { [weak self, weak active] in
            guard let self, let active, self.session === active else { return }
            if active.paused { self.resume(active, native: true) }
            else { self.pause(active, true, intentional: true) }
        } stop: { [weak self, weak active] in
            guard let self, let active, self.session === active else { return }
            self.finish(active, reason: "user-stop")
        } discard: { [weak self, weak active] in
            guard let self, let active, self.session === active, active.ending != nil else { return }
            self.discardAndEnd(active)
        } open: { [weak self, weak active] in
            guard let active, self?.session === active else { return }
            self?.open(active.destination.id, nil)
        } choose: { [weak self, weak active] pin in
            guard let self, let active, self.session === active, active.paused, !self.sleep.sleeping,
                  self.inputReader.read(excluding: nil)?.resolve(pin) != nil else { return }
            active.pin = pin
            active.pauseNote = nil
            self.tick()
        } confirm: { [weak self, weak active] in
            guard let self, let active, self.session === active, let proposal = active.proposal else { return }
            self.selectLive(active, revision: proposal.revision, device: proposal.id, approval: proposal)
        } cancel: { [weak self, weak active] in
            guard let self, let active, self.session === active else { return }
            active.proposal = nil
            self.updateSession(active)
        } settings: { [weak self, weak active] in
            guard let self, let active, self.session === active, active.audio?.remoteHasSignal == false,
                  self.systemAudio != "granted", !active.paused, !self.sleep.sleeping else { return }
            self.emit("open-settings", ["kind": "system-audio"])
        }
    }

    private func updateSession(_ active: MeetingSession) {
        let remaining = active.privacy?.remainingMs
        let state: MeetingPanel.CaptureState = remaining != nil ? .holding :
            active.paused ? .paused : active.audio == nil ? .reconnecting : .recording
        let proposed = active.proposal.flatMap { active.choice($0.id, revision: $0.revision)?.label }
        panel.tick(state: state, elapsed: active.clock.elapsed(now: now), menu: active.menu, pin: active.pin,
                   note: active.pauseNote, proposal: proposed, sleeping: sleep.sleeping,
                   offRecord: active.offRecord, remainingMs: remaining)
    }

    private func pause(_ active: MeetingSession, _ paused: Bool, intentional: Bool = false) {
        if active.ending != nil {
            if paused && intentional { discardAndEnd(active) }
            return
        }
        guard active.paused != paused else { return }
        let discardedSpeech = active.setPaused(paused, intentional: intentional)
        updateActivity()
        // Never export a signal derived from protected samples, even when reporting a discard.
        emit("session-paused", ["sessionId": active.id, "paused": paused, "intentional": active.offRecord,
                               "discardedSpeech": active.privacy == nil ? discardedSpeech : paused && !intentional])
        updateChoices(active, inventory: active.inventory)
        updateSession(active)
    }

    private func resume(_ active: MeetingSession, native: Bool) {
        guard active.paused, active.ending == nil, !sleep.sleeping, validate(active) else { return }
        let snapshot = process.snapshot(ignoring: config.ignored)
        let inventory = inputReader.read(excluding: nil)
        updateChoices(active, inventory: inventory, snapshot: snapshot)
        guard let input = inventory?.resolve(active.pin) else { updateSession(active); return }
        if input.pin.bluetooth && !native {
            panel.setPromptVisible(true)
            updateSession(active)
            return
        }
        active.pauseNote = nil
        pause(active, false)
        pump(active, snapshot: snapshot, inventory: inventory, approval: native ? input.pin : nil)
        if session === active, active.ending == nil { reconcile(active, snapshot: snapshot, inventory: inventory) }
    }

    private func selectLive(_ active: MeetingSession, revision: Int, device: String, approval: MeetingSession.Proposal? = nil) {
        guard !sleep.sleeping, !active.paused, let audio = active.audio, validate(active),
              let requested = active.choice(device, revision: revision) else { return }
        let snapshot = process.snapshot(ignoring: config.ignored)
        let inventory = inputReader.read(excluding: audio.aggregate)
        updateChoices(active, inventory: inventory, snapshot: snapshot)
        let proposal = MeetingSession.Proposal(revision: revision, id: device, pin: requested.pin)
        let approved = approval == proposal && active.proposal == proposal
        active.proposal = nil
        defer { if session === active { updateSession(active) } }
        guard audio.trustedBinding, active.choice(device, revision: revision)?.pin == requested.pin,
              let input = inventory?.resolve(requested.pin), input.isLive(),
              let scope = snapshot.scope(active.app), !scope.isEmpty else { return }
        if input.pin == active.pin { return }
        if input.pin.bluetooth && !approved {
            if approval == nil { active.proposal = proposal }
            return
        }
        recover(active)
        guard session === active else { return }
        active.pin = input.pin
        do { try startAudio(active, scope: scope, approval: approved ? input.pin : nil) }
        catch { handleRepairError(error, active: active, deadline: active.recoverBy ?? now) }
        if session === active, active.ending == nil { reconcile(active, snapshot: snapshot, inventory: inventory) }
    }

    private func recover(_ active: MeetingSession, preserveAudio: Bool = true, waitingForScope: Bool = false) {
        active.proposal = nil
        do {
            try active.rebuildRoute(now: now, waitingForScope: waitingForScope, final: finalAudio(active, allowed: preserveAudio))
        } catch {
            end(active, reason: "error", error: .failed)
            return
        }
        if stopOnOverflow(active) { return }
        updateActivity()
        updateChoices(active, inventory: active.inventory)
        updateSession(active)
    }

    func appExited(pid: pid_t) {
        if let active = session, active.app.pid == pid { finish(active, reason: "app-exited", error: .app) }
        if prompt?.app?.pid == pid { cancelPrompt() }
        episodes.remove(pid: pid)
    }

    func tick() {
        if sleep.sleeping {
            if sleep.missedWake(continuous: ContinuousClock().now, uptime: now) { wake() }
            return
        }
        if micPermission() != microphone { status() }
        guard episodes.tracking || session != nil || prompt != nil else { return }
        let snapshot = process.snapshot(ignoring: config.ignored)
        let inputs = snapshot.micInputs
        // Observe mic episodes even while the stopped session owns a private tail.
        if let inputs { episodes.update(users: inputs.users, unknown: inputs.unknown, now: now) }
        if let active = session {
            if active.ending != nil {
                // The selected app may have exited to trigger Stop. Recheck consent and mic access.
                // Core Audio reports app-audio denials on route operations; there is no public
                // approval query or revocation notification for a stopped process tap.
                guard validateConsent(active) else { return }
                releaseReady(active)
                if session === active { updateSession(active) }
                return
            }
            guard validate(active) else { return }
            if active.shouldAutoEnd(snapshot: snapshot, now: now) { finish(active, reason: "auto-end"); return }
            let inventory = inputReader.read(excluding: active.audio?.aggregate)
            if !active.paused { pump(active, snapshot: snapshot, inventory: inventory) }
            else if inventory?.confirmsLoss(of: active.pin) == true { disconnected(active) }
            if session === active, active.ending == nil {
                releaseReady(active)
                reconcile(active, snapshot: snapshot, inventory: inventory)
            }
            return
        }
        if let current = prompt {
            // An unknown input sample is not a mic-off sample, but it can't authorize a start.
            if let app = current.app, !process.alive(app) ||
                (!current.manual && inputs?[app.identity] == false) {
                cancelPrompt()
            } else { refreshPrompt(snapshot: snapshot) }
            return
        }
        guard !panel.showingToast, let users = inputs?.users else { return }
        let qualified = snapshot.apps.filter { users.contains($0.identity) && episodes.ready($0.identity, now: now) }
        guard !qualified.isEmpty, let target = automaticMeetingApp(qualified, foreground: process.foregroundIdentity()) else { return }
        showPrompt(target, manual: false, snapshot: snapshot)
    }

    private func disconnected(_ active: MeetingSession) {
        active.pin = nil
        active.pauseNote = "Mic disconnected. Choose a microphone, then Resume."
        pause(active, true)
    }

    private func pump(_ active: MeetingSession, snapshot: MeetingSnapshot, inventory: MeetingInputInventory?,
                      approval: MeetingInputPin? = nil) {
        let scope = snapshot.scope(active.app)
        let input: MeetingInput, devices: MeetingDevices
        switch active.observeRoute(scope: scope, inventory: inventory, now: now) {
        case .available(let resolved, let topology): (input, devices) = (resolved, topology)
        case .disconnected: disconnected(active); return
        case .unavailable: end(active, reason: "error", error: .unavailable); return
        case .waitingForScope:
            if active.audio != nil { recover(active, waitingForScope: true) }
            return
        case .reconnecting:
            // A failed inventory read doesn't invalidate the independently checked old binding.
            if active.recoverBy == nil { recover(active) }
            return
        }
        if let audio = active.audio, input.object == audio.boundInput?.object,
           audio.trustedBinding, scope?.isEmpty == false, scope == active.scope {
            // Default and unrelated device changes need not disturb a still-bound input and tap.
            active.devices = devices
            return
        }
        if active.recoverBy == nil { recover(active) }
        guard session === active, active.audio == nil, let deadline = active.recoverBy else { return }
        if !input.pin.mayOpen(approval: approval) {
            pause(active, true)
            return
        }
        do { try startAudio(active, scope: scope, approval: approval) }
        catch { handleRepairError(error, active: active, deadline: deadline) }
    }

    private func handleRepairError(_ error: Error, active: MeetingSession, deadline: TimeInterval) {
        let code = error as? MeetingAudioError ?? .failed
        switch code {
        case .microphone, .systemAudio: end(active, reason: "permission-revoked", error: code)
        case .app: finish(active, reason: "app-exited", error: code)
        case .failed, .unavailable:
            if now >= deadline { end(active, reason: "error", error: code) }
            else if active.pin?.bluetooth == true { pause(active, true) }
        }
    }

    private func updateChoices(_ active: MeetingSession, inventory: MeetingInputInventory?, snapshot: MeetingSnapshot? = nil) {
        let suggested = snapshot.map { snapshot in
            inventory?.suggested(active.app, snapshot: snapshot, excluding: active.audio?.aggregate)
        } ?? inventory?.resolve(active.menu.suggestedPin)
        active.updateChoices(inventory, menu: MeetingMicMenu(inventory, selected: active.pin, suggested: suggested))
    }

    private func reconcile(_ active: MeetingSession, snapshot: MeetingSnapshot, inventory: MeetingInputInventory?) {
        updateChoices(active, inventory: inventory, snapshot: snapshot)
        publishDevices(active)
        updateSession(active)
    }

    private func publishDevices(_ active: MeetingSession) {
        if !active.paused, active.devicesPending, let fields = active.deviceFields,
           emit("input-devices", fields, sideLimit: 32 * 1024) { active.devicesPending = false }
    }

    private func meterTick() {
        guard !sleep.sleeping, let active = session, !active.paused, let audio = active.audio, validate(active) else { return }
        guard audio.trustedBinding else { recover(active, preserveAudio: false); return }
        do { try audio.drain { acceptPCM(active, source: $0, stretch: $1) } }
        catch {
            if active.privacy != nil { end(active, reason: "error", error: .failed) }
            else { recover(active, preserveAudio: false) }
            return
        }
        if stopOnOverflow(active) { return }
        let (mic, remote) = audio.takeMeters(now: now)
        if active.privacy == nil, audio.remoteHasSignal && systemAudio != "granted" { systemAudio = "granted"; status() }
        let check = remote.silent && !audio.remoteHasSignal && systemAudio != "granted"
        panel.updateMeters(mic: mic, remote: remote, checkSystemAudio: check)
        if active.privacy == nil, !active.devicesPending, active.live?.route == audio.id, active.live?.selected != nil {
            emit("telemetry", ["sessionId": active.id, "revision": active.revision,
                               "micLevel": mic.level, "remoteLevel": remote.level, "micSilent": mic.silent,
                               "remoteSilent": remote.silent, "checkSystemAudio": check], sideLimit: 512)
        }
    }

    private func suppress(_ app: MeetingApp) { episodes.suppress(app.identity) }

    private func acceptPCM(_ active: MeetingSession, source: String, stretch: MeetingStretch) {
        active.acceptPCM(source, stretch) { _ = releasePCM(active, source: $0, stretch: $1) }
    }

    private func releasePCM(_ active: MeetingSession, source: String, stretch: MeetingStretch) -> Bool {
        emit("audio-stretch", ["sessionId": active.id, "source": source, "startedAtMs": stretch.startedAtMs,
                               "durationMs": stretch.durationMs, "wavBase64": stretch.wav.base64EncodedString()])
    }

    private func releaseReady(_ active: MeetingSession) {
        if let ending = active.releasePrivate({ output.canEmitAudio && releasePCM(active, source: $0, stretch: $1) }) {
            end(active, reason: ending.reason, error: ending.error)
        }
    }

    private func reportGap(_ active: MeetingSession) { emit("session-gap", ["sessionId": active.id]) }

    private func stopOnOverflow(_ active: MeetingSession) -> Bool {
        guard active.privacy?.overflowed == true else { return false }
        reportGap(active)
        end(active, reason: "error", error: .failed)
        return true
    }

    private func finalAudio(_ active: MeetingSession, allowed: Bool) -> ((String, MeetingStretch) -> Void)? {
        guard allowed, !active.paused, consented(active, by: config), micPermission() == "granted",
              active.audio?.trustedBinding == true else { return nil }
        return { self.acceptPCM(active, source: $0, stretch: $1) }
    }

    private func finish(_ active: MeetingSession, reason: String, error: MeetingAudioError? = nil) {
        guard session === active, active.ending == nil, validateConsent(active) else { return }
        active.beginEnding(reason: reason, error: error, episodes: &episodes)
        updateActivity() // Release the recording assertion before closing into the final drain.
        do { try active.closeAudio(final: finalAudio(active, allowed: !sleep.sleeping)) }
        catch {
            end(active, reason: "error", error: .failed)
            return
        }
        if stopOnOverflow(active) { return }
        active.privacy?.freeze()
        if let remaining = active.privacy?.remainingMs {
            emit("session-holding", ["sessionId": active.id, "remainingMs": remaining])
            updateSession(active)
        } else { end(active, reason: reason, error: error) }
    }

    private func discardAndEnd(_ active: MeetingSession) {
        end(active, reason: active.ending != nil && active.privacy != nil ? "discarded" : "user-stop")
    }

    private func end(_ active: MeetingSession, reason: String, error: MeetingAudioError? = nil) {
        guard session === active else { return }
        active.finishEpisode(&episodes, reason: reason)
        active.discardAudio()
        session = nil
        inputReader = MeetingInputReader()
        updateActivity()
        panel.hide()
        if ended.count == 16 { ended.removeFirst() }
        ended.append((active.id, active.destination))
        emit("session-ended", ["sessionId": active.id, "reason": reason, "errorCode": error.map { $0.rawValue as Any } ?? NSNull()])
        if let error, error != .app { showError(error) }
    }

    private func failStartup(_ error: MeetingAudioError, offerID: String) {
        emit("capture-error", ["offerId": offerID, "errorCode": error.rawValue])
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
        shuttingDown = true
        slowTimer?.invalidate()
        slowTimer = nil
        observations.forEach { $0.0.removeObserver($0.1) }
        observations.removeAll()
        session?.discardAudio()
        session = nil
        updateActivity()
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
        helper.observe()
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
        withExtendedLifetime((parent, signals)) { app.run() }
    }
}
