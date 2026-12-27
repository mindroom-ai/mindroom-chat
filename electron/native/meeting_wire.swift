import Foundation

struct MeetingDestination: Decodable, Equatable {
    let id: String
    let label: String
    let personal: Bool?

    init(id: String, label: String, personal: Bool? = nil) {
        self.id = id
        self.label = label
        self.personal = personal
    }
}

struct MeetingConfig: Equatable {
    let offerID: String?
    let enabled: Bool
    let observeOnly: Bool
    let ignored: Set<String>
    let destinations: [MeetingDestination]
    let defaultID: String?

    init(enabled: Bool = false, ignored: Set<String> = [], destinations: [MeetingDestination] = [],
         defaultID: String? = nil, observeOnly: Bool = false, offerID: String? = nil) {
        self.offerID = offerID
        self.enabled = enabled
        self.observeOnly = observeOnly
        self.ignored = ignored
        var seen = Set<String>()
        self.destinations = destinations.prefix(20).compactMap { destination in
            let label = destination.label.components(separatedBy: .controlCharacters).joined(separator: " ")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !destination.id.isEmpty, destination.id.utf8.count <= 1024,
                  destination.id.rangeOfCharacter(from: .controlCharacters) == nil, !label.isEmpty,
                  seen.insert(destination.id).inserted else { return nil }
            return MeetingDestination(id: destination.id, label: String(label.prefix(80)), personal: destination.personal)
        }
        self.defaultID = self.destinations.first { $0.id == defaultID && $0.personal == true }?.id
    }

    func matchesConsent(_ other: Self) -> Bool {
        offerID == other.offerID && enabled == other.enabled && ignored == other.ignored && destinations == other.destinations && defaultID == other.defaultID
    }

    func destination(_ id: String?) -> MeetingDestination? { destinations.first { $0.id == id } }
}

enum MeetingCompletionStage: String, Decodable {
    case preparing, empty, failed, unconfirmed
}

struct MeetingMicBinding: Equatable {
    let route: UUID
    let names: [String]

    func fields(sessionID: String, generation: UUID) -> [String: Any] {
        ["sessionId": sessionID, "routeId": route.uuidString, "generation": generation.uuidString, "names": names]
    }
}

enum MeetingMicStatus: String {
    case bound = "mic-bound", failed = "mic-failed", closed = "mic-closed"
}

enum MeetingCommand {
    static let maxBytes = 65_536
    case configure(MeetingConfig), pause(String), resume(String), stop(String, silentEnd: Bool), prompt(Int32?)
    case setInputDevice(session: String, revision: Int, device: String)
    case microphone(session: String, generation: UUID, MeetingMicStatus)
    case completion(session: String, stage: MeetingCompletionStage)
    case saved(session: String, room: String, event: String, partial: Bool), quit

    private struct Message: Decodable {
        let type: String
        let watcherEnabled: Bool?
        let offerId: String?
        let observeOnly: Bool?
        let ignoredBundleIds: [String]?
        let destinations: [MeetingDestination]?
        let defaultDestinationId: String?
        let sessionId: String?
        let revision: Int?
        let deviceId: String?
        let pid: Int32?
        let roomId: String?
        let eventId: String?
        let silentEnd: Bool?
        let generation: UUID?
        let stage: MeetingCompletionStage?
        let partial: Bool?
    }

    static func decode(_ data: Data) -> Self? {
        guard data.count <= maxBytes, let message = try? JSONDecoder().decode(Message.self, from: data) else { return nil }
        switch message.type {
        case "configure":
            guard let enabled = message.watcherEnabled, let destinations = message.destinations,
                  let offerID = message.offerId, UUID(uuidString: offerID) != nil else { return nil }
            return .configure(MeetingConfig(enabled: enabled, ignored: Set(message.ignoredBundleIds ?? []),
                                            destinations: destinations, defaultID: message.defaultDestinationId,
                                            observeOnly: message.observeOnly ?? false, offerID: offerID))
        case "pause": return message.sessionId.map(Self.pause)
        case "resume": return message.sessionId.map(Self.resume)
        case "stop": return message.sessionId.map { .stop($0, silentEnd: message.silentEnd == true) }
        case "prompt-manual":
            guard message.pid.map({ $0 > 0 }) ?? true else { return nil }
            return .prompt(message.pid)
        case "set-input-device":
            guard let session = message.sessionId, UUID(uuidString: session) != nil,
                  let revision = message.revision, (1...9_007_199_254_740_991).contains(revision),
                  let device = message.deviceId, UUID(uuidString: device) != nil else { return nil }
            return .setInputDevice(session: session, revision: revision, device: device)
        case "update-completion":
            guard let session = message.sessionId, UUID(uuidString: session) != nil,
                  let stage = message.stage else { return nil }
            return .completion(session: session, stage: stage)
        case "notify-saved":
            guard let session = message.sessionId, let room = message.roomId,
                  let event = message.eventId, !event.isEmpty else { return nil }
            return .saved(session: session, room: room, event: event, partial: message.partial == true)
        case "quit": return .quit
        default:
            guard let status = MeetingMicStatus(rawValue: message.type), let session = message.sessionId,
                  UUID(uuidString: session) != nil, let generation = message.generation else { return nil }
            return .microphone(session: session, generation: generation, status)
        }
    }
}

// An oversized line is discarded through its newline, never parsed as a valid suffix.
struct MeetingLineReader {
    private var bytes = Data()
    private var dropping = false

    mutating func append(_ chunk: Data) -> [Data] {
        var lines = [Data]()
        let pieces = chunk.split(separator: 10, omittingEmptySubsequences: false)
        for (index, piece) in pieces.enumerated() {
            if !dropping {
                if bytes.count + piece.count <= MeetingCommand.maxBytes { bytes.append(piece) }
                else { bytes = Data(); dropping = true }
            }
            if index < pieces.count - 1 {
                if !dropping && !bytes.isEmpty { lines.append(bytes) }
                bytes = Data()
                dropping = false
            }
        }
        return lines
    }
}

struct MeetingProcessID: Hashable {
    let pid: Int32
    let birth: UInt64
}

struct MeetingEpisode {
    private var since: TimeInterval?
    private var off: TimeInterval?
    var dismissed = false

    mutating func update(input: Bool, now: TimeInterval) {
        if input {
            if ended(now: now) { dismissed = false }
            since = since ?? now
            off = nil
        } else if since != nil || off != nil || dismissed {
            off = off ?? now
            since = nil
        }
    }

    func ready(now: TimeInterval) -> Bool { !dismissed && since.map { now - $0 >= 2.5 } == true }
    func ended(now: TimeInterval) -> Bool { off.map { now - $0 >= 8 } == true }
    var usingMic: Bool { since != nil }
}

struct MeetingEpisodes {
    private var tracked = [MeetingProcessID: MeetingEpisode]()
    private(set) var tracking = false
    private var armed = false

    mutating func configure(_ config: MeetingConfig, idle: Bool) {
        let observing = (config.enabled || config.observeOnly) && !config.destinations.isEmpty
        // Clear passive history on opt-out; explicit Dismiss or Stop while off can still suppress.
        if tracking && !observing { tracked.removeAll() }
        tracking = observing
        armed = idle && config.enabled && tracking
    }

    // Pause only passive consent until Chat finishes delivery, not mic episode observations.
    mutating func captureStarted() { armed = false }
    func ready(_ id: MeetingProcessID, now: TimeInterval) -> Bool { armed && self[id].ready(now: now) }

    subscript(id: MeetingProcessID) -> MeetingEpisode { tracked[id] ?? MeetingEpisode() }

    mutating func update(users: Set<MeetingProcessID>, unknown: Set<MeetingProcessID> = [], now: TimeInterval) {
        guard tracking else { return }
        for id in Set(tracked.keys).union(users) {
            let input = users.contains(id)
            guard input || !unknown.contains(id) else { continue }
            var episode = self[id]
            episode.update(input: input, now: now)
            tracked[id] = episode.ended(now: now) ? nil : episode
        }
    }

    mutating func suppress(_ id: MeetingProcessID) { tracked[id, default: MeetingEpisode()].dismissed = true }

    mutating func finish(_ id: MeetingProcessID, automatically: Bool) {
        // Auto-end has already seen a sustained mic-off. Do not dismiss the next mic episode.
        if automatically { tracked[id] = nil }
        else { suppress(id) }
    }

    mutating func remove(pid: Int32) { tracked = tracked.filter { $0.key.pid != pid } }
}

// The writer holds this reservation through the entire line, but never holds the lock across write().
struct MeetingOutputBudget {
    static let reliableLimit = 4 * 1_300_000
    private(set) var reliable = 0
    private(set) var side = false

    mutating func reserve(_ size: Int, sideLimit: Int?) -> Bool {
        if let sideLimit {
            guard !side, reliable == 0, size <= sideLimit else { return false }
            side = true
        } else {
            guard size <= Self.reliableLimit - reliable else { return false }
            reliable += size
        }
        return true
    }

    mutating func release(_ size: Int, sideLimit: Int?) {
        if sideLimit == nil { reliable -= size }
        else { side = false }
    }
}
