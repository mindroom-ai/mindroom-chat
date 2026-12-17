import CoreGraphics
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
    var hintAttributionComplete = true

    func hintObjects(for app: MeetingApp) -> [UInt32]? {
        guard hintAttributionComplete, let streams else { return nil }
        let appIDs = Set(apps.map(\.identity))
        var objects = [UInt32]()
        for stream in streams where stream.input != false {
            guard let nearest = stream.lineage.first(where: appIDs.contains) else { return nil }
            if nearest == app.identity {
                guard stream.input == true else { return nil }
                objects.append(stream.object)
            }
        }
        return objects
    }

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

    private var highWater: TimeInterval = 0

    mutating func setRecording(_ recording: Bool, now: TimeInterval) {
        if recording {
            if started == nil { started = now; highWater = 0 }
        } else if started != nil {
            _ = elapsed(now: now)
            accumulated += highWater
            started = nil
        }
    }

    mutating func elapsed(now: TimeInterval) -> Int {
        if let started { highWater = max(highWater, max(0, now - started)) }
        return Int(accumulated + (started == nil ? 0 : highWater))
    }
}

enum MeetingActivity: Equatable {
    case none, observing, recording

    static func desired(shuttingDown: Bool, sleeping: Bool, running: Bool, managing: Bool) -> Self {
        if shuttingDown || sleeping { return .none }
        return running ? .recording : managing ? .observing : .none
    }
}

struct MeetingSleep {
    private var start: (continuous: ContinuousClock.Instant, uptime: TimeInterval)?
    var sleeping: Bool { start != nil }

    mutating func suspend(continuous: ContinuousClock.Instant, uptime: TimeInterval) -> Bool {
        guard !sleeping else { return false }
        start = (continuous, uptime)
        return true
    }

    func missedWake(continuous: ContinuousClock.Instant, uptime: TimeInterval) -> Bool {
        guard let start else { return false }
        return start.continuous.duration(to: continuous) - .seconds(max(0, uptime - start.uptime)) >= .seconds(1)
    }

    mutating func wake() -> Bool {
        guard sleeping else { return false }
        start = nil
        return true
    }
}

func meetingPanelFrame(size: CGSize, anchor: CGPoint?, visibleFrames: [CGRect]) -> CGRect? {
    let areas = visibleFrames.filter {
        !$0.isInfinite && !$0.isNull && $0.size.width > 0 && $0.size.height > 0 &&
            [$0.minX, $0.minY, $0.maxX, $0.maxY, $0.width, $0.height].allSatisfy(\.isFinite)
    }
    guard let first = areas.first, size.width.isFinite, size.height.isFinite,
          size.width > 0, size.height > 0 else { return nil }
    func clamp(_ value: CGFloat, _ minValue: CGFloat, _ maxValue: CGFloat) -> CGFloat {
        min(max(value, minValue), maxValue)
    }
    let point = anchor.flatMap { $0.x.isFinite && $0.y.isFinite ? $0 : nil }
    func distance(_ point: CGPoint, _ area: CGRect) -> CGFloat {
        let dx = point.x - clamp(point.x, area.minX, area.maxX)
        let dy = point.y - clamp(point.y, area.minY, area.maxY)
        return dx * dx + dy * dy
    }
    let area = point.flatMap { point in areas.min { distance(point, $0) < distance(point, $1) } } ?? first
    let anchor = point ?? CGPoint(x: area.maxX - 14, y: area.maxY - 16)
    let width = min(size.width, area.width), height = min(size.height, area.height)
    return CGRect(x: clamp(anchor.x - width, area.minX, area.maxX - width),
                  y: clamp(anchor.y - height, area.minY, area.maxY - height), width: width, height: height)
}
