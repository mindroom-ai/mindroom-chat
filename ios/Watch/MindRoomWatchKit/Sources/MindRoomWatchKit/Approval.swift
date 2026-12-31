import Foundation

public enum ApprovalStatus: String, Equatable, Sendable {
    case pending, approved, denied, expired
}

/// A tool call waiting for a person's OK, sent as an approval event or a marked notice.
public struct ApprovalCard: Equatable, Sendable {
    public static let eventType = "io.mindroom.tool_approval"
    public static let responseEventType = "io.mindroom.tool_approval_response"

    private let wireType: String
    public let eventId: String
    public let sender: String
    public let threadId: String
    public let toolName: String
    public let agentName: String?
    /// Every argument, sorted by name, values as text (JSON for anything that is not a string).
    public let arguments: [Argument]
    public let argumentsTruncated: Bool
    public let status: ApprovalStatus
    public let expiresAt: Date?
    /// The one person who may decide, when the backend names one.
    public let approverUserId: String?
    /// False when the watch cannot show all there is to review (cut-short arguments, the time a scheduled
    /// call will run): then only Deny is offered.
    public let approvable: Bool

    public struct Argument: Equatable, Sendable {
        public let key: String
        public let value: String
    }

    public static func isApprovalEvent(_ event: JSON) -> Bool {
        let type = event["type"] as? String
        return type == eventType || (type == "m.room.message" &&
            (jsonBool(event.content[eventType]) == true || jsonBool(event.newContent?[eventType]) == true))
    }

    /// The card, or nil for any other event, including an edit of a card.
    public static func parse(_ event: JSON, viewer: String, trust: TrustedAccounts = TrustedAccounts()) -> ApprovalCard? {
        guard !event.isRedacted, let sender = event["sender"] as? String,
              trust.isAgent(sender, viewer: viewer) else { return nil }
        guard isApprovalEvent(event), let type = event["type"] as? String, event.replacedEventId == nil,
              let eventId = event.eventId else { return nil }
        let content = event.content
        guard let toolName = content["tool_name"] as? String,
              let status = ApprovalStatus(rawValue: content["status"] as? String ?? "") else { return nil }
        let threadId = content["thread_id"] as? String
            ?? (event.relation?["rel_type"] as? String == "m.thread" ? event.relation?["event_id"] as? String : nil)
            ?? eventId
        // Cut-short arguments come in full inline (`full_arguments`) or as a file the watch does not read:
        // then the watch cannot show everything, so the card can only be denied here.
        let fullArguments = content["full_arguments"] as? JSON
        let truncated = content["arguments_truncated"] as? Bool == true && fullArguments == nil
        // A scheduled call's card says when it will run (`scheduled_for`), which the watch does not show.
        let scheduled = content["approval_target"] as? String == "scheduled_call"
        let arguments = (fullArguments ?? content["arguments"] as? JSON ?? [:])
            .map { Argument(key: $0.key, value: text(of: $0.value)) }
            .sorted { $0.key < $1.key }
        return ApprovalCard(
            wireType: type, eventId: eventId, sender: sender, threadId: threadId, toolName: toolName,
            agentName: content["agent_name"] as? String, arguments: arguments,
            argumentsTruncated: truncated,
            status: status, expiresAt: (content["expires_at"] as? String).flatMap(parseDate),
            approverUserId: content["approver_user_id"] as? String, approvable: (content["approvable"] as? Bool ?? true) && !truncated && !scheduled)
    }

    /// The id of the card an `m.replace` edit of a card changes.
    public static func editTarget(_ event: JSON) -> String? {
        isApprovalEvent(event) ? event.replacedEventId : nil
    }

    /// The card with the newest edit's status applied (only the card sender's own edits count); a pending
    /// card past its expiry is expired.
    public func applying(edits: [JSON], now: Date) -> ApprovalCard {
        let newest = edits
            .filter { ApprovalCard.editTarget($0) == eventId && $0["type"] as? String == wireType && $0["sender"] as? String == sender }
            .max { $0.timestamp < $1.timestamp }
        var status = (newest?.newContent?["status"] as? String).flatMap(ApprovalStatus.init(rawValue:)) ?? self.status
        if status == .pending, let expiresAt, expiresAt <= now { status = .expired }
        return ApprovalCard(wireType: wireType, eventId: eventId, sender: sender, threadId: threadId, toolName: toolName, agentName: agentName,
                            arguments: arguments, argumentsTruncated: argumentsTruncated, status: status, expiresAt: expiresAt,
                            approverUserId: approverUserId, approvable: approvable)
    }
}

/// The content of the `io.mindroom.tool_approval_response` the web client sends for Approve or Deny.
public func approvalResponseContent(cardId: String, threadId: String, approve: Bool) -> JSON {
    [
        "status": approve ? "approved" : "denied",
        "reason": NSNull(),
        "m.relates_to": [
            "rel_type": "m.thread",
            "event_id": threadId,
            "is_falling_back": true,
            "m.in_reply_to": ["event_id": cardId],
        ] as JSON,
    ]
}

private func text(of value: Any) -> String {
    if let string = value as? String { return string }
    if JSONSerialization.isValidJSONObject(value),
       let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) {
        return String(decoding: data, as: UTF8.self)
    }
    return "\(value)"
}

private func parseDate(_ value: String) -> Date? {
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return fractional.date(from: value) ?? ISO8601DateFormatter().date(from: value)
}

/// MindRoom's agents: accounts whose localpart starts with `mindroom_`, on the person's own homeserver
/// (as the web client's `isMindroomAgentUserIdForViewer`).
public enum MindRoomAgent {
    public static func isAgent(_ userId: String?, viewer: String) -> Bool {
        guard let userId, hasAgentName(userId) else { return false }
        return sameServer(userId, viewer)
    }

    /// Whether an account is named as MindRoom names its agents, on any homeserver. Anyone can register such
    /// a name elsewhere, so it tells how a reply was written and nothing about whom to trust.
    static func hasAgentName(_ userId: String) -> Bool {
        userId.dropFirst().split(separator: ":").first?.lowercased().hasPrefix("mindroom_") ?? false
    }

    static func sameServer(_ userId: String, _ viewer: String) -> Bool {
        guard let target = server(userId) else { return false }
        return target == server(viewer)
    }

    private static func server(_ userId: String) -> Substring? {
        guard userId.first == "@", let colon = userId.firstIndex(of: ":"),
              colon > userId.index(after: userId.startIndex) else { return nil }
        let server = userId[userId.index(after: colon)...]
        return server.isEmpty || userId.contains(where: \.isWhitespace) ? nil : server
    }
}
