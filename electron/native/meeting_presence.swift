import Foundation

struct MeetingApp: Equatable {
    let identity: MeetingProcessID
    let bundle: String
    let name: String
    var pid: pid_t { identity.pid }
}

struct MeetingSnapshot {
    struct Stream {
        let object: UInt32
        let lineage: [MeetingProcessID]
        let input: Bool?
    }

    struct MicInputs {
        var users = Set<MeetingProcessID>()
        var unknown = Set<MeetingProcessID>()

        subscript(_ id: MeetingProcessID) -> Bool? {
            if users.contains(id) { return true }
            return unknown.contains(id) ? nil : false
        }
    }

    let apps: [MeetingApp]
    let streams: [Stream]?

    var micInputs: MicInputs? {
        guard let streams else { return nil }
        let appIDs = Set(apps.map(\.identity))
        var inputs = MicInputs()
        // Attribute each stream to its closest eligible app, as for automatic suggestions.
        for stream in streams {
            guard let id = stream.lineage.first(where: appIDs.contains) else { continue }
            if stream.input == true { inputs.users.insert(id) }
            if stream.input == nil { inputs.unknown.insert(id) }
        }
        return inputs
    }

    var micUsers: Set<MeetingProcessID> { micInputs?.users ?? [] }

    func consentTrigger(for app: MeetingApp, manual: Bool) -> Bool? {
        manual ? true : micInputs?[app.identity]
    }

    func scope(_ app: MeetingApp) -> [UInt32]? {
        streams?.filter { $0.lineage.contains(app.identity) }.map(\.object).sorted()
    }

    func usingMic(_ app: MeetingApp) -> Bool? {
        guard let streams else { return nil }
        var input: Bool? = false
        for stream in streams where stream.lineage.contains(app.identity) {
            if stream.input == true { return true }
            if stream.input == nil { input = nil }
        }
        return input
    }
}

private func byIdentity(_ lhs: MeetingApp, _ rhs: MeetingApp) -> Bool {
    (lhs.bundle, lhs.pid, lhs.identity.birth) < (rhs.bundle, rhs.pid, rhs.identity.birth)
}

func manualMeetingApps(_ apps: [MeetingApp], micUsers: Set<MeetingProcessID>) -> [MeetingApp] {
    apps.sorted { lhs, rhs in
        let lhsMic = micUsers.contains(lhs.identity), rhsMic = micUsers.contains(rhs.identity)
        if lhsMic != rhsMic { return lhsMic }
        let order = lhs.name.localizedStandardCompare(rhs.name)
        return order == .orderedSame ? byIdentity(lhs, rhs) : order == .orderedAscending
    }
}

func automaticMeetingApp(_ qualified: [MeetingApp], foreground: MeetingProcessID?) -> MeetingApp? {
    qualified.first { $0.identity == foreground } ?? qualified.min(by: byIdentity)
}

struct MeetingCaptureClock {
    private var accumulated: TimeInterval = 0
    private var started: TimeInterval?

    mutating func setRecording(_ recording: Bool, now: TimeInterval) {
        if recording {
            started = started ?? now
        } else if let started {
            accumulated += now - started
            self.started = nil
        }
    }

    func elapsed(now: TimeInterval) -> Int {
        Int(accumulated + (started.map { now - $0 } ?? 0))
    }
}
