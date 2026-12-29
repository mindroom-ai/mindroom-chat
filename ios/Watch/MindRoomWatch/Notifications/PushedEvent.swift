import Foundation
import MatrixRustSDK
import MindRoomWatchKit

/// What a MindRoom push is about, read with the watch's own client using the push's room and event ids.
/// Its thread is read too, so a notification offers only what the thread screen would.
enum PushedEvent {
    /// `actionable` when the card waits for this person's decision.
    case approval(ApprovalCard, actionable: Bool, roomId: String)
    /// The thread's open question.
    case question(Question, roomId: String, threadId: String)
    case message(sender: String, senderName: String, text: String, roomId: String, threadId: String)

    static let category = "MINDROOM_EVENT"

    /// Keep the originating client even when the event cannot be read, so callers can distinguish stale work from a retry.
    @MainActor
    static func load(
        userInfo: [AnyHashable: Any], session: MatrixSession?, fallbackTitle: String? = nil
    ) async -> (event: PushedEvent?, client: Client?) {
        guard let session, let roomId = userInfo["room_id"] as? String,
              let pushedId = userInfo["event_id"] as? String else { return (nil, nil) }
        if session.client == nil { await session.restore() }
        guard let client = session.client else { return (nil, nil) }
        guard let userId = try? client.userId() else { return (nil, client) }
        var trustContext: (RoomTrust, Task<Void, Never>)?
        func initialRead(in room: Room) async -> [String]? {
            // Read trust beside the event, just as the thread screen does; a failed read keeps the cached trust.
            let trust = RoomTrust.of(roomId, userId: userId, cached: ResolvedCache.get(userId: userId, roomId: roomId))
            trustContext = (trust, Task { await trust.refresh { await roomState(client, roomId: roomId) } })
            return try? await room.loadOrFetchEventJsonWithRelations(eventId: pushedId)
        }

        var room = try? client.getRoom(roomId: roomId)
        var read: [String]?
        if let room { read = await initialRead(in: room) }
        let locked = { (jsons: [String]?) in jsons?.first.flatMap(parse)?["type"] as? String == "m.room.encrypted" }
        if room == nil || locked(read) {
            await session.withTemporarySync(for: client) {
                if room == nil {
                    // A room joined since the watch last synced is not in the local store yet.
                    room = try? client.getRoom(roomId: roomId)
                    for _ in 0..<5 where room == nil {
                        do { try await Task.sleep(for: .seconds(1)) } catch { return }
                        guard session.client === client else { return }
                        room = try? client.getRoom(roomId: roomId)
                    }
                }
                guard let room else { return }
                if read == nil { read = await initialRead(in: room) }
                // Keep the same demand through discovery and the wait for the room's keys.
                for _ in 0..<5 where locked(read) {
                    do { try await Task.sleep(for: .seconds(1)) } catch { return }
                    guard session.client === client else { return }
                    read = try? await room.loadOrFetchEventJsonWithRelations(eventId: pushedId)
                }
            }
        }
        guard !Task.isCancelled, session.client === client, let room, let (trust, trustRead) = trustContext,
              var jsons = read, var event = jsons.first.flatMap(parse) else { return (nil, client) }
        // A finished agent reply is pushed as the edit that finished it: the push is about the reply.
        var eventId = pushedId
        let subject = ThreadSnapshot.pushedEventId(of: event)
        if subject != pushedId, let original = try? await room.loadOrFetchEventJsonWithRelations(eventId: subject),
           let originalEvent = original.first.flatMap(parse) {
            (eventId, jsons, event) = (subject, original, originalEvent)
        }
        let rootId = ThreadSnapshot.threadRootId(of: event)
        let threadJsons = rootId == eventId ? jsons : (try? await room.loadOrFetchEventJsonWithRelations(eventId: rootId)) ?? []
        if let events = threadEvents(threadJsons) {
            if ThreadSnapshot.pushedRequiresRoomTrust(event, related: events.related, viewer: userId) {
                await trustRead.value
            }
            let pushed = threadSnapshot(events, accounts: trust.accounts, userId: userId).pushed(eventId: eventId)
            switch pushed {
            case let .approval(card, actionable): return (.approval(card, actionable: actionable, roomId: roomId), client)
            case let .question(question): return (.question(question, roomId: roomId, threadId: rootId), client)
            case .message: break
            }
        }
        guard !ApprovalCard.isApprovalEvent(event) else { return (nil, client) }
        // The message as its sender's newest edit that can be read says it.
        let sender = event["sender"] as? String
        let latestEdit = jsons.dropFirst().compactMap(parse)
            .filter { edit in
                let relation = (edit["content"] as? [String: Any])?["m.relates_to"] as? [String: Any]
                return relation?["rel_type"] as? String == "m.replace" && relation?["event_id"] as? String == eventId
                    && edit["sender"] as? String == sender && (edit["content"] as? [String: Any])?["m.new_content"] != nil
            }
            .max { ($0["origin_server_ts"] as? Int ?? 0) < ($1["origin_server_ts"] as? Int ?? 0) }
        let content = (latestEdit?["content"] as? [String: Any])?["m.new_content"] as? [String: Any] ?? event["content"] as? [String: Any] ?? [:]
        let text = content["msgtype"] as? String == "m.audio"
            ? AudioCaption.of(content) ?? String(localized: "Voice message")
            : PlainText.of(markdown: content["body"] as? String ?? "")
        let trimmedSender = sender?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let senderName = NotificationSenderName.resolve(
            sender: trimmedSender, memberDisplayName: nil, userInfo: userInfo, fallbackTitle: fallbackTitle
        )
        return (.message(sender: trimmedSender, senderName: senderName, text: text, roomId: roomId, threadId: rootId), client)
    }
}
