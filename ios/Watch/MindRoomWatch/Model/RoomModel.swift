import Combine
import Foundation
import MatrixRustSDK
import MindRoomWatchKit
import os

private let log = Logger(subsystem: "chat.mindroom.app.watchkitapp", category: "room")

/// One row of the threads list.
struct ThreadRow: Identifiable, Equatable {
    /// The root's event id, or the transaction id of a message still on its way.
    let id: String
    let rootId: String?
    let title: String
    let line: String
    let state: ThreadRowState
    let ts: Int
    /// When the root was sent.
    let rootTs: Int
    /// A voice root's file name: Send follows its own recording by it.
    let voiceFile: String?
}

/// The default room: its threads (and the user's own messages nobody answered yet), new voice
/// messages, resolving.
@MainActor
final class RoomModel: ObservableObject {
    static let pageSize = 30
    /// The roots a page of the thread list asks for: what the homeserver gives when none is named.
    private static let listPageSize: UInt32 = 10

    let room: Room
    let userId: String
    let roomName: String
    @Published private(set) var rows: [ThreadRow] = [] {
        didSet {
            #if DEBUG
            for row in rows.prefix(3) { E2EHooks.log("row \(row.rootId ?? row.id) \(String(describing: row.state)) \(row.voiceFile ?? "")") }
            #endif
        }
    }
    @Published private(set) var gone = false
    @Published private(set) var callDirectory: CallDiscovery.State
    private let callDiscovery: CallDiscovery
    /// Display names of the room's members met so far.
    @Published private(set) var names: [String: String] = [:]
    private var timeline: Timeline?
    private let feed: TimelineFeed
    private var handles: [TaskHandle] = []
    private var refreshing = false
    private var refreshAgain = false
    private var snapshots: [String: ThreadSnapshot] = [:]
    /// What is kept of the events of each listed thread with a voice echo (`ThreadSnapshot.kept`): its snapshot
    /// is built again from them when the room's trust changes. No trust changes the other threads.
    private var keptEvents: [String: ThreadEvents] = [:]
    /// What the thread list said of each thread when its snapshot was read (newest event, reply count), and when.
    private var snapshotReads: [String: (key: String, at: Date)] = [:]
    /// How long a quiet thread's snapshot stands before it is read again (edits, keys that came later).
    private static let snapshotLifetime: TimeInterval = 60
    /// The room's trusted accounts and resolved threads, of one read of its state: an open thread and a
    /// notification read the same object, and any of them may have asked for the read.
    let trust: RoomTrust
    private var resolved: ResolvedRoots { trust.resolved }
    private var stateChanges: AnyCancellable?
    private var callChanges: AnyCancellable?
    /// The list's root of each thread whose row is still what the list says (`ThreadListEntry`): the row is
    /// made again from it when the room's trust changes.
    private var unread: [String: JSON] = [:]
    private var stateRead: Task<Void, Never>?
    /// The thread rows by root, kept when the list cannot be read (offline): what the list says of a thread
    /// (`ThreadListEntry`) until the thread has been read, then its snapshot's row.
    private var threadRows: [String: ThreadRow] = [:]
    /// The person's messages nobody answered, as the last refresh found them.
    private var unanswered: [ThreadRow] = []
    /// The event ids of the messages this watch sent since the model started.
    private var sentHere: Set<String> = []
    private let client: Client

    /// `persistsResolved`: whether the room's trust writes `ResolvedCache` from now on, with what it already
    /// read. The default room's model, which the app shows, asks for that, until another takes its place. The
    /// background refresh's own model and the model of a room a notification opened only read the cache.
    init(room: Room, userId: String, client: Client, persistsResolved: Bool = false) {
        let discovery = CallDiscovery()
        callDiscovery = discovery
        callDirectory = discovery.state
        self.room = room
        self.userId = userId
        self.client = client
        let roomId = room.id()
        let trust = RoomTrust.of(roomId, userId: userId, cached: ResolvedCache.get(userId: userId, roomId: roomId))
        if persistsResolved { trust.persist = { ResolvedCache.set($0, userId: userId, roomId: roomId) } }
        self.trust = trust
        roomName = room.displayName() ?? room.id()
        weak var model: RoomModel?
        feed = TimelineFeed { model?.scheduleRefresh() }
        stateChanges = trust.changed.sink { model?.stateChanged() }
        model = self
        callDiscovery.$state.assign(to: &$callDirectory)
        if let session = MatrixSession.shared {
            callChanges = session.$serverConfig.combineLatest(trust.callStateRead.prepend(()))
                .sink { [weak self] config, _ in
                    guard let self else { return }
                    self.updateCallServer(config: config)
                    self.callDiscovery.trustChanged(using: self.fetchCallAgents)
                }
        }
    }

    func watchCallAgents() async {
        updateCallServer(config: MatrixSession.shared?.serverConfig)
        await callDiscovery.watch(using: fetchCallAgents)
    }

    func refreshCallAgents(ifDue: Bool = false) {
        callDiscovery.refresh(ifDue: ifDue, using: fetchCallAgents)
    }

    private var canAccessRoom: Bool { !gone && room.membership() == .joined && room.successorRoom() == nil }

    private func updateCallServer(config: WatchServerConfig?) {
        guard canAccessRoom, MatrixSession.shared?.client === client else {
            callDiscovery.useServer(nil)
            return
        }
        let resolved = CallServerResolver.resolve(state: trust.callState, userId: userId, config: config)
        #if DEBUG
        callDiscovery.useServer(E2EHooks.callServer ?? resolved)
        #else
        callDiscovery.useServer(resolved)
        #endif
    }

    private var fetchCallAgents: CallDiscovery.Fetch {
        { [weak self] server in
            guard let self, canAccessRoom, let session = MatrixSession.shared, session.client === client,
                  let matrix = try? client.session(), matrix.userId == userId else { throw CancellationError() }
            return try await session.apiSession.fetchCallAgents(server: server, roomId: room.id(), matrix: matrix)
        }
    }

    var offersCalls: Bool { callDirectory.offersCalls && callTarget() != nil }

    func callTarget(threadId: String? = nil) -> AgentCallTarget? {
        guard let callServer = callDirectory.server, canAccessRoom, MatrixSession.shared?.client === client else { return nil }
        return AgentCallTarget(server: callServer, userId: userId, roomId: room.id(), threadId: threadId)
    }

    func start() async {
        guard timeline == nil else { return }
        do {
            let timeline = try await mindroomTimeline(room, focus: .live(hideThreadedEvents: true))
            self.timeline = timeline
            // Thread replies change their root's summary in this timeline, so it also signals thread changes.
            handles.append(await timeline.addListener(listener: feed))
            _ = try? await timeline.paginateBackwards(numEvents: 30)
            #if DEBUG
            Task { await E2EHooks.send(on: timeline) }
            #endif
        } catch {
            log.error("timeline failed: \(String(describing: error), privacy: .public)")
        }
        scheduleRefresh()
    }

    func sendVoice(_ take: Take) async throws {
        guard let timeline else { throw RoomModelError.notReady }
        try await sendVoiceMessage(take, on: timeline)
    }

    /// Drops a message that could not be sent and turns the room's queue, which any failed send stops,
    /// back on for the messages behind it. (A failure the SDK can recover from, such as no network, it
    /// retries by itself.)
    func discard(transactionId: String) async {
        try? await timeline?.redactEvent(eventOrTransactionId: .transactionId(transactionId: transactionId), reason: nil)
        room.enableSendQueue(enable: true)
        scheduleRefresh()
    }

    func resolve(_ rootId: String) async {
        let content = ThreadTags.resolvedContent(userId: userId, at: Date())
        guard let data = try? JSONSerialization.data(withJSONObject: content) else { return }
        do {
            _ = try await room.sendStateEventRaw(eventType: ThreadTags.eventType, stateKey: ThreadTags.resolvedStateKey(root: rootId),
                                                 content: String(decoding: data, as: UTF8.self))
            trust.resolve(rootId)
            threadRows[rootId] = nil
            unanswered.removeAll { $0.rootId == rootId }
            // Shows the rows without it now, and reads the room's state again: a read that began before the tag
            // was there does not bring the thread back (`ResolvedRoots`).
            scheduleRefresh()
        } catch {
            log.error("resolve failed: \(String(describing: error), privacy: .public)")
        }
    }

    func snapshot(of rootId: String) -> ThreadSnapshot? { snapshots[rootId] }

    /// What is kept of a listed thread's events: its screen builds the thread again from them when the room's
    /// trust changes before it read the thread itself.
    func events(of rootId: String) -> ThreadEvents? { keptEvents[rootId] }

    /// A read of the room's state, this model's or another caller's, changed its resolved threads or its trust.
    /// The rows show without the resolved threads, and those the trust can change are made again from what is
    /// held of them: a thread with a voice echo from the events kept, one not read yet from the list's root.
    /// A refresh under way goes on with these and writes the complications; outside of one they follow only
    /// rows that changed (a model that has read no list has none, and leaves the last counts as they are).
    private func stateChanged() {
        let before = threadRows
        threadRows = threadRows.filter { !resolved.roots.contains($0.key) }
        for (rootId, events) in keptEvents {
            let snapshot = threadSnapshot(events, trust: trust, userId: userId)
            snapshots[rootId] = snapshot
            if threadRows[rootId] != nil { threadRows[rootId] = row(snapshot) }
        }
        for (rootId, root) in unread where threadRows[rootId] != nil {
            if let entry = ThreadListEntry.parse(root, ownUserId: userId, trustedAccounts: trust.accounts) { threadRows[rootId] = row(entry) }
        }
        show()
        if !refreshing, threadRows != before { publishWidgetSnapshot() }
    }

    /// A voice message's audio (`ThreadSnapshot.Message.audio`), decrypted.
    func audio(_ source: String) async throws -> Data {
        try await client.getMediaContent(mediaSource: MediaSource.fromJson(json: source))
    }

    func name(_ userId: String) -> String { names[userId] ?? agentName(userId) }

    /// Plain text with the user ids in it shown as names.
    func named(_ text: String) -> String { PlainText.replacingMentions(text, names: names) }

    /// Looks up the display names of these users that are not known yet.
    func learnNames(_ userIds: [String]) async {
        for userId in Set(userIds) where names[userId] == nil {
            if let name = try? await room.memberDisplayName(userId: userId), !name.isEmpty { names[userId] = name }
        }
    }

    func scheduleRefresh() {
        publish()
        if refreshing { refreshAgain = true; return }
        refreshing = true
        Task {
            repeat {
                refreshAgain = false
                // Coalesces a burst of changes (a streaming reply edits many times a second).
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                // A pass the resolved threads changed under is followed by one that lists against the new ones.
                if await !refresh() { refreshAgain = true }
            } while refreshAgain
            refreshing = false
        }
    }

    /// The room came to the front: the next refresh reads the room's state again.
    func foregrounded() { trust.expire() }

    /// Reads the threads now (background refresh). Nobody waits for rows there, so the room's state is read
    /// first: the complications count the threads that are open now. When that read fails and the one a pass
    /// tries again changes the resolved threads, one more pass lists against them before this returns.
    func refreshNow() async {
        readStateIfDue()
        await stateRead?.value
        if await !refresh() { await refresh() }
    }

    /// Reads the room's state for its resolved threads and its trust when that is due (`ResolvedRoots`), one
    /// read at a time for the room, and does not wait for it: `stateChanged` shows what it changed. An open
    /// thread asks too, every 5 s.
    func readStateIfDue() {
        stateRead = Task { await trust.refresh { [client, room] in await roomState(client, roomId: room.id()) } }
    }

    /// A row is what `/threads` says until its thread has been read; after that it is exactly the
    /// `ThreadSnapshot` of the thread's full fetch, read again by the same rule as ever. Only the order and the
    /// time of showing differ from reading every thread first: rows show with the list's first page, before
    /// anything else is read, and then thread by thread, newest first (a long thread is megabytes).
    ///
    /// False when a page's rows were chosen against other resolved threads than the pass ends with (the state's
    /// answer, a thread resolved here): threads resolved elsewhere left the list short, and one opened again is
    /// not in it. The pass that follows lists against the new ones and writes the complications.
    @discardableResult
    private func refresh() async -> Bool {
        // Left, or replaced by a new version of the room: the person picks another.
        if !canAccessRoom { gone = true; callDiscovery.useServer(nil); return true }
        // The resolved threads each page's rows were chosen against.
        var chosenAgainst: [Set<String>] = []
        var entries: [ThreadListEntry] = []
        var listed = Set<String>()
        var from: String?
        var complete = true
        let open = { entries.filter { !self.resolved.roots.contains($0.rootId) } }
        // Resolved threads do not count: read a few more pages while they fill the first one.
        for page in 0...3 {
            guard let result = try? await room.threadsJsonPage(from: from, limit: Self.listPageSize) else {
                // Offline the list cannot be read: keep its rows (and the widget) as they were, with the person's
                // own messages, queued or failed, kept current.
                if page == 0 { show(); return true }
                complete = false
                break
            }
            chosenAgainst.append(resolved.roots)
            for json in result.roots where open().count < Self.pageSize {
                // With the room's trust as it is now, none before its state is read: `stateChanged` makes the row again.
                guard let root = parse(json),
                      let entry = ThreadListEntry.parse(root, ownUserId: userId, trustedAccounts: trust.accounts),
                      listed.insert(entry.rootId).inserted, !resolved.roots.contains(entry.rootId) else { continue }
                entries.append(entry)
                unread[entry.rootId] = snapshots[entry.rootId] == nil ? root : nil
                #if DEBUG
                E2EHooks.trace("listed \(entry.rootId) \(entry.title) | \(line(entry.reply))")
                #endif
                // A thread read before keeps that row until it is read again.
                threadRows[entry.rootId] = snapshots[entry.rootId].map { row($0) } ?? row(entry)
            }
            show()
            if page == 0 {
                #if DEBUG
                E2EHooks.trace("refresh painted rows=\(rows.count)")
                #endif
                // Not before the first rows show.
                readStateIfDue()
            }
            from = result.nextBatch
            if from == nil || open().count >= Self.pageSize { break }
        }
        let items = open()
        // Only a list read without a failure (to its end, to 30 open threads or to the last page) says which
        // threads are no longer in it. After a failed page the newest rows of before fill what is left of the 30.
        var roots = Set(items.map(\.rootId))
        if !complete {
            let others = threadRows.values.filter { !roots.contains($0.id) }.sorted { ($0.ts, $0.id) > ($1.ts, $1.id) }
            roots.formUnion(others.prefix(max(0, Self.pageSize - roots.count)).map(\.id))
        }
        threadRows = threadRows.filter { roots.contains($0.key) }
        // What is held of a thread goes with its row, not before: after a failed page the rows of before stay
        // with their snapshots.
        snapshots = snapshots.filter { roots.contains($0.key) }
        keptEvents = keptEvents.filter { roots.contains($0.key) }
        unread = unread.filter { roots.contains($0.key) }
        show()
        for item in items.sorted(by: { $0.latestTs > $1.latestTs }) {
            let rootId = item.rootId
            let key = item.key
            // Resolved while the threads before it were read.
            if resolved.roots.contains(rootId) { continue }
            // A thread nothing new happened in keeps its snapshot for a minute, unless it streams or waits for
            // the person (edits and reactions do not show in the list).
            if let cached = snapshots[rootId], let read = snapshotReads[rootId], read.key == key,
               Date().timeIntervalSince(read.at) < Self.snapshotLifetime,
               ![.running, .needsYou].contains(cached.rowState) {
                continue
            }
            // A thread that cannot be read keeps its row.
            if let jsons = try? await room.loadOrFetchEventJsonWithRelations(eventId: rootId), let events = threadEvents(jsons) {
                var snapshot = threadSnapshot(events, trust: trust, userId: userId)
                snapshots[rootId] = snapshot
                keptEvents[rootId] = ThreadSnapshot.kept(events)
                unread[rootId] = nil
                snapshotReads[rootId] = (key, Date())
                if let reply = snapshot.reply {
                    let body = reply.answerText.isEmpty ? reply.text : reply.answerText
                    await learnNames([reply.sender] + PlainText.mentionedUserIds(body))
                }
                // The room's trust may have changed while the names were read: the snapshot as it is now.
                snapshot = snapshots[rootId] ?? snapshot
                if resolved.roots.contains(rootId) { continue }
                threadRows[rootId] = row(snapshot)
                show()
                #if DEBUG
                E2EHooks.trace("hydrated \(rootId) \(String(describing: snapshot.rowState)) \(snapshot.title) | \(row(snapshot).line)")
                #endif
            }
        }
        await stateRead?.value
        show()
        // The complications count the rows shown, as main; after a failed later page those are the pages read plus
        // this model's rows of before (none in a room just opened).
        let settled = chosenAgainst.allSatisfy { $0 == resolved.roots }
        if settled { publishWidgetSnapshot() }
        #if DEBUG
        E2EHooks.trace("refresh done rows=\(rows.count)")
        #endif
        return settled
    }

    /// Shows the thread rows as they are now, with the person's messages that nobody answered.
    private func show() {
        unanswered = ownRows(sentHere: false, notIn: Set(threadRows.keys).union(resolved.roots))
        publish()
    }

    /// Shows the threads and the person's unanswered messages as the last refresh found them, and with them the
    /// messages this watch is sending or sent since it started, as the room's timeline has them now. A refresh
    /// takes several requests: a message just recorded shows at once, and stays until the thread list has its
    /// thread.
    private func publish() {
        for item in feed.events {
            if case let .sent(eventId) = item.localSendState { sentHere.insert(eventId) }
        }
        let own = unanswered + ownRows(sentHere: true, notIn: Set(threadRows.keys).union(resolved.roots))
        // By id where the times are equal: the thread rows come in no order.
        let rows = (Array(threadRows.values) + own).sorted { ($0.ts, $0.id) > ($1.ts, $1.id) }
        if rows != self.rows { self.rows = rows }
    }

    private func line(_ reply: ThreadSnapshot.Message?) -> String {
        guard let reply else { return String(localized: "Sent") }
        let body = reply.answerText.isEmpty ? reply.text : reply.answerText
        let text = reply.isVoiceOnly ? String(localized: "Voice message") : body.isEmpty ? "…" : named(body)
        return "\(name(reply.sender)): \(text)"
    }

    private func row(_ snapshot: ThreadSnapshot) -> ThreadRow {
        ThreadRow(id: snapshot.rootId, rootId: snapshot.rootId, title: snapshot.title, line: line(snapshot.reply),
                  state: snapshot.rowState, ts: snapshot.latestTs,
                  rootTs: snapshot.rootTs, voiceFile: snapshot.voiceFile)
    }

    /// The row of a thread not read yet. What it waits for or whether it runs only the thread's own read says:
    /// until then the row says how old it is.
    private func row(_ entry: ThreadListEntry) -> ThreadRow {
        ThreadRow(id: entry.rootId, rootId: entry.rootId, title: entry.title, line: line(entry.reply),
                  state: .idle(Date(timeIntervalSince1970: Double(entry.latestTs) / 1000)), ts: entry.latestTs,
                  rootTs: entry.rootTs, voiceFile: entry.voiceFile)
    }

    /// The user's own messages in the room that none of these threads holds, as rows. With `sentHere`: the ones
    /// this watch is sending or sent since the model started, answered or not (one still to send always shows,
    /// with its Delete: a message the server refused holds up every message queued behind it). Without: the
    /// others that nobody answered, among the newest 20 events.
    private func ownRows(sentHere wanted: Bool, notIn roots: Set<String>) -> [ThreadRow] {
        let events = feed.events
        return events.enumerated().compactMap { index, item -> ThreadRow? in
            guard item.isOwn, case let .msgLike(content) = item.content, content.threadRoot == nil,
                  case let .message(message) = content.kind else { return nil }
            var id = ""
            var rootId: String?
            switch item.eventOrTransactionId {
            case let .eventId(eventId): id = eventId; rootId = eventId
            case let .transactionId(transactionId): id = transactionId
            }
            guard (item.localSendState != nil || sentHere.contains(id)) == wanted,
                  !(rootId.map(roots.contains) ?? false) else { return nil }
            if !wanted, content.threadSummary != nil || index < events.count - 20 { return nil }
            var queued = false, failed = false
            switch item.localSendState {
            case .notSentYet: queued = true
            // The SDK retries a recoverable failure (no network) by itself: still queued.
            case let .sendingFailed(_, isRecoverable): if isRecoverable { queued = true } else { failed = true }
            default: break
            }
            var voiceFile: String?
            if case let .audio(audio) = message.msgType { voiceFile = audio.filename }
            let title = voiceFile != nil ? String(localized: "Voice message") : PlainText.of(markdown: message.body)
            let state: ThreadRowState = failed ? .failed : queued ? .queued : .idle(Date(timeIntervalSince1970: Double(item.timestamp) / 1000))
            return ThreadRow(id: id, rootId: rootId, title: title, line: String(localized: "Sent"), state: state,
                             ts: Int(item.timestamp), rootTs: Int(item.timestamp), voiceFile: voiceFile)
        }
    }
}

/// A room's state events (they are not encrypted) in one request, which gives up when nothing arrives for
/// 10 s; nil when they could not be read.
@MainActor
func roomState(_ client: Client, roomId: String) async -> [JSON]? {
    guard let session = try? client.session(), let base = URL(string: session.homeserverUrl) else { return nil }
    let roomId = roomId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "!:/"))) ?? roomId
    guard let url = URL(string: "\(base.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/_matrix/client/v3/rooms/\(roomId)/state") else { return nil }
    var request = URLRequest(url: url, timeoutInterval: 10)
    request.setValue("Bearer \(session.accessToken)", forHTTPHeaderField: "Authorization")
    #if DEBUG
    E2EHooks.trace("http GET \(url.path)")
    #endif
    guard let (data, response) = try? await URLSession.shared.data(for: request) else { return nil }
    #if DEBUG
    E2EHooks.trace("http done \(url.path) \(data.count)")
    #endif
    guard (response as? HTTPURLResponse)?.statusCode == 200,
          let state = try? JSONSerialization.jsonObject(with: data) as? [JSON] else { return nil }
    return state
}

/// A thread's events from the JSON the SDK read them as: its root, then every event related to it.
func threadEvents(_ jsons: [String]) -> ThreadEvents? {
    guard let root = jsons.first.flatMap(parse) else { return nil }
    return (root, jsons.dropFirst().compactMap(parse))
}

/// A thread as the watch shows it, built with the room's trust as it is at this moment: the threads list, an
/// open thread and a notification all build here, so they fold the same voice echoes.
@MainActor
func threadSnapshot(_ events: ThreadEvents, trust: RoomTrust, userId: String) -> ThreadSnapshot {
    ThreadSnapshot.build(root: events.root, related: events.related, ownUserId: userId, now: Date(), trustedAccounts: trust.accounts)
}

enum RoomModelError: Error {
    case notReady
}
