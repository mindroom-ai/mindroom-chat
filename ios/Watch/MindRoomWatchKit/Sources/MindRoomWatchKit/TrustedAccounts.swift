import Foundation

/// A privileged room binding's separate trust for voice-echo folding and agent behavior.
public struct TrustedAccounts: Equatable, Sendable {
    public static let routerEventType = "io.mindroom.router"
    public static let accountsEventType = "io.mindroom.accounts"
    /// The bound steward and its joined roster members on the viewer's homeserver. No prefix is required.
    public let foldAccounts: Set<String>
    public let agents: Set<String>
    public let ownerUserId: String?

    public init() { self.init(foldAccounts: []) }

    init(foldAccounts: Set<String> = [], agents: Set<String> = [], ownerUserId: String? = nil) {
        self.foldAccounts = foldAccounts
        self.agents = agents
        self.ownerUserId = ownerUserId
    }

    public func isAgent(_ userId: String?, viewer: String) -> Bool {
        MindRoomAgent.isAgent(userId, viewer: viewer) ||
            (userId.map { MindRoomAgent.sameServer($0, viewer) && agents.contains($0) } ?? false)
    }

    public static func inRoom(state: [JSON], viewer: String) -> TrustedAccounts {
        var createEvent: JSON?
        var powerLevelsEvent: JSON?
        var bindingEvent: JSON?
        var rosters: [String: JSON] = [:]
        var memberships: [String: String] = [:]
        for event in state {
            guard let type = event["type"] as? String, let key = event["state_key"] as? String else { continue }
            if event.isRedacted && type != "m.room.member" { continue }
            switch type {
            case "m.room.create" where key.isEmpty: createEvent = event
            case "m.room.power_levels" where key.isEmpty: powerLevelsEvent = event
            case routerEventType where key.isEmpty: bindingEvent = event
            case accountsEventType where !key.isEmpty: rosters[key] = event
            case "m.room.member" where !key.isEmpty: memberships[key] = event.content["membership"] as? String ?? ""
            default: break
            }
        }
        guard let bound = trustedBoundUserId(binding: bindingEvent, powerLevels: powerLevelsEvent, create: createEvent) else {
            return TrustedAccounts()
        }
        let roster = rosters[bound].flatMap { $0["sender"] as? String == bound ? $0 : nil }
        let ids = Set((roster?.content["accounts"] as? [Any] ?? []).compactMap { $0 as? String })
        let localIds = ids.filter { MindRoomAgent.sameServer($0, viewer) }
        let foldAccounts = localIds.filter { memberships[$0] == "join" }.union([bound])
        guard MindRoomAgent.isAgent(bound, viewer: viewer) else {
            return TrustedAccounts(foldAccounts: foldAccounts)
        }
        let owner = (roster?.content["owner_user_id"] as? String).flatMap { ids.contains($0) ? $0 : nil }
        let agents = localIds.filter { memberships[$0] == nil || memberships[$0] == "join" }.union([bound])
        return TrustedAccounts(foldAccounts: foldAccounts, agents: agents, ownerUserId: owner)
    }

    private static func trustedBoundUserId(binding: JSON?, powerLevels: JSON?, create: JSON?) -> String? {
        guard let binding,
              let userId = binding.content["user_id"] as? String, !userId.isEmpty,
              binding["sender"] as? String == userId,
              let rawLevels = powerLevels?.content else { return nil }
        let eventsMap = rawLevels["events"] as? JSON
        let usersMap = rawLevels["users"] as? JSON
        guard let stateDefault = jsonNumber(rawLevels["state_default"]),
              let usersDefault = jsonNumber(rawLevels["users_default"]),
              let eventLevel = jsonNumber(eventsMap?[routerEventType]),
              let userLevel = jsonNumber(usersMap?[userId]) else { return nil }
        let defaultUser = usersDefault ?? 0
        let writeLevel = eventLevel ?? stateDefault ?? 50
        guard writeLevel > defaultUser else { return nil }
        if creators(from: create).contains(userId) { return userId }
        return (userLevel ?? defaultUser) >= writeLevel ? userId : nil
    }

    private static func creators(from createEvent: JSON?) -> Set<String> {
        guard let createEvent else { return [] }
        let roomVersion = createEvent.content["room_version"] as? String ?? "1"
        guard hasPrivilegedCreators(roomVersion) else { return [] }
        var result = Set<String>()
        if let sender = createEvent["sender"] as? String, !sender.isEmpty { result.insert(sender) }
        if let additional = createEvent.content["additional_creators"] as? [Any] {
            for case let id as String in additional { result.insert(id) }
        }
        return result
    }

    private static func hasPrivilegedCreators(_ roomVersion: String) -> Bool {
        if roomVersion == "org.matrix.hydra.11" { return true }
        guard !roomVersion.isEmpty, roomVersion.unicodeScalars.allSatisfy({ ("0"..."9").contains($0) }) else { return false }
        return Int(roomVersion).map { $0 >= 12 } ?? true
    }
}
