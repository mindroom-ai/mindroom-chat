import Foundation

struct MeetingApp: Equatable {
    let identity: MeetingProcessID
    let bundle: String
    let name: String
    var pid: pid_t { identity.pid }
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
