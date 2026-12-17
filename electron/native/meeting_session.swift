import CoreAudio
import Foundation

struct MeetingMicMenu: Equatable {
    let inputs: [MeetingInput]
    let defaultPin: MeetingInputPin?
    let suggestedPin: MeetingInputPin?

    init(_ inventory: MeetingInputInventory?, selected: MeetingInputPin?, suggested: MeetingInput?) {
        let preferred = inventory?.defaultInput?.pin, hint = suggested?.pin
        defaultPin = preferred
        suggestedPin = hint
        let inputs = inventory?.inputs ?? []
        let priority = inputs.filter { $0.pin == selected || $0.pin == preferred || $0.pin == hint }
        let remaining = inputs.filter { !priority.contains($0) }
        let kept = Set((priority + remaining.prefix(max(0, 32 - priority.count))).map(\.uid))
        self.inputs = inputs.filter { kept.contains($0.uid) }
    }

    func title(_ input: MeetingInput) -> String {
        input.label + (input.pin == defaultPin ? " · System default" : "") +
            (input.pin == suggestedPin ? " · Likely app mic" : "")
    }
}

struct MeetingLiveInput: Equatable {
    struct Choice: Equatable {
        let id: String
        let label: String
        let bluetooth: Bool
    }
    let choices: [Choice]
    let inputs: [MeetingInput]
    let selected: String?
    let preferred: String?
    let suggested: String?
    let route: UUID?
}

final class MeetingSession {
    let id = UUID().uuidString
    let app: MeetingApp
    let destination: MeetingDestination
    let offerID: String?
    let startedAt = Int64(Date().timeIntervalSince1970 * 1000)
    var clock = MeetingCaptureClock()
    // Start with no mic history; watcher dismissal never applies to a consented session.
    private var micEpisode = MeetingEpisode()
    private let manual: Bool
    var paused = false
    var audio: MeetingAudio?
    var scope = [AudioObjectID]()
    var devices: MeetingDevices?
    var recoverBy: TimeInterval?
    var wakeUntil: TimeInterval?
    var interruptedBySleep = false
    var pin: MeetingInputPin?
    var pauseNote: String?
    var discardedDuringRepair = false
    var inventory: MeetingInputInventory?
    var menu = MeetingMicMenu(nil, selected: nil, suggested: nil)
    private var tokens = [String: String]() // UID to session-local choice, retained only while present.
    private(set) var revision = 0
    private(set) var live: MeetingLiveInput?
    var devicesPending = false
    struct Proposal: Equatable {
        let revision: Int
        let id: String
        let pin: MeetingInputPin
    }
    var proposal: Proposal?

    func updateChoices(_ inventory: MeetingInputInventory?, menu: MeetingMicMenu) {
        if inventory?.topology != self.inventory?.topology { proposal = nil }
        self.inventory = inventory
        self.menu = menu
        if let inventory {
            let present = Set(inventory.inputs.map(\.uid))
            tokens = tokens.filter { present.contains($0.key) || inventory.mayHaveUnreadableInput(uid: $0.key) }
            // Unknown UIDs can keep otherwise stale tokens alive, within the HAL list bound.
            if inventory.unresolvedUIDs.contains(nil), tokens.count + inventory.inputs.count > 16_384 { tokens.removeAll() }
        }
        let choices = menu.inputs.map { input -> MeetingLiveInput.Choice in
            let id = tokens[input.uid] ?? UUID().uuidString
            tokens[input.uid] = id
            return .init(id: id, label: input.label, bluetooth: input.pin.bluetooth)
        }
        func token(_ pin: MeetingInputPin?) -> String? {
            menu.inputs.first { $0.pin == pin }.flatMap { tokens[$0.uid] }
        }
        let next = MeetingLiveInput(choices: choices, inputs: menu.inputs, selected: token(pin), preferred: token(menu.defaultPin),
                                    suggested: token(menu.suggestedPin), route: audio?.id)
        guard next != live else { return }
        revision += 1
        proposal = nil
        devicesPending = true
        live = next
    }

    func choice(_ id: String, revision: Int) -> MeetingInput? {
        guard revision == self.revision else { return nil }
        return menu.inputs.first { tokens[$0.uid] == id }
    }

    var deviceFields: [String: Any]? {
        guard let live else { return nil }
        return ["sessionId": id, "revision": revision, "running": live.route != nil && live.selected != nil,
                "selectedId": live.selected as Any? ?? NSNull(), "defaultId": live.preferred as Any? ?? NSNull(),
                "suggestedId": live.suggested as Any? ?? NSNull(),
                "devices": live.choices.map { ["id": $0.id, "label": $0.label, "bluetooth": $0.bluetooth] }]
    }

    func prepareWake(now: TimeInterval) {
        if interruptedBySleep, !paused, recoverBy == nil { wakeUntil = now + 10 }
        interruptedBySleep = false
    }

    enum InputObservation: Equatable {
        case available(MeetingInput, MeetingDevices)
        case reconnecting, disconnected, unavailable
    }

    func observeInput(_ inventory: MeetingInputInventory?, now: TimeInterval) -> InputObservation {
        if let inventory, let input = inventory.resolve(pin) { return .available(input, inventory.topology) }
        if inventory?.confirmsLoss(of: pin) == true, now >= (wakeUntil ?? now) { return .disconnected }
        if let deadline = recoverBy ?? wakeUntil, now >= deadline { return .unavailable }
        return .reconnecting
    }

    func clearRepair() {
        recoverBy = nil
        wakeUntil = nil
        interruptedBySleep = false
    }

    init(app: MeetingApp, destination: MeetingDestination, manual: Bool, usingMic: Bool, offerID: String? = nil) {
        self.offerID = offerID
        self.app = app
        self.destination = destination
        self.manual = manual
        micEpisode.update(input: usingMic, now: ProcessInfo.processInfo.systemUptime)
    }

    func shouldAutoEnd(snapshot: MeetingSnapshot, now: TimeInterval) -> Bool {
        guard !manual, let input = snapshot.usingMic(app) else { return false }
        micEpisode.update(input: input, now: now)
        return micEpisode.ended(now: now)
    }

    @discardableResult
    func closeAudio(now: TimeInterval = ProcessInfo.processInfo.systemUptime,
                    final: ((String, MeetingStretch) -> Void)? = nil) -> Bool {
        clock.setRecording(false, now: now)
        let discardedSpeech = audio?.close(final: paused ? nil : final) ?? false
        audio = nil
        return discardedSpeech
    }

    func needsRouteRebuild(scope: [AudioObjectID]?, devices: MeetingDevices) -> Bool {
        scope != self.scope || devices != self.devices || (audio == nil && scope?.isEmpty == false)
    }

    func rebuildRoute(now: TimeInterval, scope: [AudioObjectID]? = nil, devices: MeetingDevices? = nil,
                      final: ((String, MeetingStretch) -> Void)?) {
        // Seal and flush the previous scoped route before a new engine/tap may deliver buffers.
        if closeAudio(now: now, final: final) { discardedDuringRepair = true }
        guard !paused, recoverBy == nil else { return }
        if !manual, scope == [], let devices, devices == self.devices, devices.isKnown {
            // shouldAutoEnd already observed mic-off. An empty scope waits on that clock, not on a tap retry.
            self.scope = []
        } else {
            recoverBy = wakeUntil ?? now + 3
        }
    }
}
