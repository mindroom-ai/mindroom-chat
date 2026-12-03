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
    @Published private(set) var roomName: String
    @Published private(set) var rows: [ThreadRow] = [] {
        didSet {
            #if DEBUG
            for row in rows.prefix(3) { E2EHooks.log("row \(row.rootId ?? row.id) \(String(describing: row.state)) \(row.voiceFile ?? "")") }
            #endif
        }
    }
    @Published private(set) var gone = false
    @Published private(set) var hasLoaded = false
    @Published private(set) var isOffline = false
    @Published var resolveError: String?
    /// Display names of the room's members met so far.
    @Published private(set) var names: [String: String] = [:]
    private var timeline: Timeline?
    private let feed: TimelineFeed
    private var handle: TaskHandle?
    private var roomInfoHandle: TaskHandle?
    private var setupTask: Task<Void, Never>?
    private var refreshTask: Task<Void, Never>?
    private var debounceTask: Task<Void, Never>?
    private var stateWaiterTask: Task<Void, Never>?
    private var trustTask: Task<Void, Never>?
    private var stopped = false
    private var suspended = false
    private var refreshAgain = false
    private var snapshots: [String: ThreadRead] = [:]
    /// The key from the most recent list hydration, not inferred from a read in ThreadView.
    private var listKeys: [String: String] = [:]
    private var listTail: (head: [ThreadListEntry], token: String, entries: [ThreadListEntry],
                           resolved: Set<String>, accounts: Set<String>, at: Date)?
    /// The room's trusted accounts and resolved threads, of one read of its state: an open thread and a
    /// notification read the same object, and any of them may have asked for the read.
    let trust: RoomTrust
    private var resolved: ResolvedRoots { trust.resolved }
    private var stateChanges: AnyCancellable?
    /// The list's root of each thread whose row is still what the list says (`ThreadListEntry`): the row is
    /// made again from it when the room's trust changes.
    private var unread: [String: JSON] = [:]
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
        self.room = room
        self.userId = userId
        self.client = client
        let roomId = room.id()
        let trust = RoomTrust.of(roomId, userId: userId, cached: ResolvedCache.get(userId: userId, roomId: roomId))
        if persistsResolved { trust.persist = { ResolvedCache.set($0, userId: userId, roomId: roomId) } }
        self.trust = trust
        roomName = room.rawName() ?? room.displayName() ?? room.id()
        weak var model: RoomModel?
        feed = TimelineFeed {
            model?.updateRoomName()
            model?.scheduleRefresh()
        }
        stateChanges = trust.changed.sink { model?.stateChanged() }
        model = self
    }

    func start() {
        guard setupTask == nil, !stopped else { return }
        scheduleRefresh(immediate: true)
        roomInfoHandle = room.subscribeToRoomInfoUpdates(listener: RoomNameListener { [weak self] name in
            self?.updateRoomName(name)
        })
        setupTask = Task { [weak self, room, feed] in
            do {
                let timeline = try await mindroomTimeline(room, focus: .live(hideThreadedEvents: true))
                guard !Task.isCancelled, self?.stopped == false else { return }
                self?.timeline = timeline
                self?.updateRoomName()
                // Replies change their root's summary here, so this also signals thread changes.
                let handle = await timeline.addListener(listener: feed)
                guard !Task.isCancelled, self?.stopped == false else { handle.cancel(); return }
                self?.handle = handle
                _ = try? await timeline.paginateBackwards(numEvents: 30)
                guard !Task.isCancelled, self?.stopped == false else { return }
                self?.updateRoomName()
                #if DEBUG
                await E2EHooks.send(on: timeline)
                #endif
            } catch {
                log.error("timeline failed: \(String(describing: error), privacy: .public)")
            }
        }
    }

    func stop() {
        stopped = true
        setupTask?.cancel()
        refreshTask?.cancel()
        debounceTask?.cancel()
        stateWaiterTask?.cancel()
        trustTask?.cancel()
        handle?.cancel()
        roomInfoHandle?.cancel()
        stateChanges?.cancel()
        timeline = nil
    }

    deinit {
        setupTask?.cancel()
        refreshTask?.cancel()
        debounceTask?.cancel()
        stateWaiterTask?.cancel()
        trustTask?.cancel()
        handle?.cancel()
        roomInfoHandle?.cancel()
    }

    func updateRoomName(_ name: String? = nil) {
        guard !stopped, let name = room.rawName() ?? name ?? room.displayName(),
              !name.isEmpty, name != room.id(), name != roomName else { return }
        roomName = name
    }

    func sendVoice(_ take: Take) async throws {
        guard !stopped, let timeline else { throw RoomModelError.notReady }
        try await sendVoiceMessage(take, on: timeline)
    }

    /// Drops a message that could not be sent and turns the room's queue, which any failed send stops,
    /// back on for the messages behind it. (A failure the SDK can recover from, such as no network, it
    /// retries by itself.)
    func discard(transactionId: String) async {
        try? await timeline?.redactEvent(eventOrTransactionId: .transactionId(transactionId: transactionId), reason: nil)
        guard !Task.isCancelled, !stopped else { return }
        room.enableSendQueue(enable: true)
        scheduleRefresh()
    }

    func resolve(_ rootId: String) async -> Bool {
        guard !stopped else { return false }
        resolveError = nil
        do {
            let content = ThreadTags.resolvedContent(userId: userId, at: Date())
            let data = try JSONSerialization.data(withJSONObject: content)
            // The interactive Done action reports the first failure instead of waiting for SDK retries.
            guard var request = roomStateRequest(client, roomId: room.id(), suffix: [
                ThreadTags.eventType, ThreadTags.resolvedStateKey(root: rootId)
            ]) else { throw RoomModelError.notReady }
            request.httpMethod = "PUT"
            request.httpBody = data
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            let (_, response) = try await URLSession.shared.data(for: request)
            guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else {
                throw URLError(.badServerResponse)
            }
            guard !Task.isCancelled, !stopped else { return false }
            trust.resolve(rootId)
            threadRows[rootId] = nil
            unanswered.removeAll { $0.rootId == rootId }
            // A state read that began before the tag was there does not bring the thread back.
            scheduleRefresh()
            return true
        } catch {
            guard !Task.isCancelled, !stopped else { return false }
            resolveError = String(localized: "Could not mark this thread done. Try again.")
            log.error("resolve failed: \(String(describing: error), privacy: .public)")
            return false
        }
    }

    func cachedRead(of rootId: String) -> ThreadRead? { snapshots[rootId] }

    /// The open screen reads the same data. Do not overwrite a later read, or make an unlisted root a list row.
    @discardableResult
    func accept(_ read: ThreadRead) -> Bool {
        let rootId = read.snapshot.rootId
        guard !stopped, !Task.isCancelled, threadRows[rootId] != nil, !resolved.roots.contains(rootId),
              read.accounts == trust.accounts, snapshots[rootId].map({ $0.startedAt <= read.startedAt }) ?? true else { return false }
        snapshots[rootId] = read
        unread[rootId] = nil
        threadRows[rootId] = row(read.snapshot)
        show()
        if refreshTask == nil { publishWidgetSnapshot() }
        return true
    }

    /// Remove resolved rows immediately. Only snapshots with voice echoes need to be rebuilt for changed trust.
    private func stateChanged() {
        guard !stopped else { return }
        let before = threadRows
        threadRows = threadRows.filter { !resolved.roots.contains($0.key) }
        for (rootId, root) in unread where threadRows[rootId] != nil {
            if let entry = ThreadListEntry.parse(root, ownUserId: userId, trustedAccounts: trust.accounts) { threadRows[rootId] = row(entry) }
        }
        show()
        if refreshTask == nil, threadRows != before { publishWidgetSnapshot() }
        trustTask?.cancel()
        let accounts = trust.accounts
        let reads = snapshots.values.filter { $0.echoJSON != nil && $0.accounts != accounts }
        guard !reads.isEmpty else { return }
        trustTask = Task { [weak self, userId] in
            for read in reads {
                guard let next = await read.rebuild(userId: userId, accounts: accounts), !Task.isCancelled else { return }
                self?.accept(next)
            }
        }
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
            let name = try? await room.memberDisplayName(userId: userId)
            guard !Task.isCancelled, !stopped else { return }
            if let name, !name.isEmpty, names[userId] == nil { names[userId] = name }
        }
    }

    func scheduleRefresh(immediate: Bool = false) {
        guard !stopped else { return }
        publish()
        if suspended || refreshTask != nil { refreshAgain = true; return }
        guard debounceTask == nil else { return }
        if immediate { beginRefresh(); return }
        debounceTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled, let self, !stopped, !suspended else { return }
            debounceTask = nil
            beginRefresh()
        }
    }

    private func beginRefresh() {
        refreshAgain = false
        refreshTask = Task { [weak self] in
            guard let self, !Task.isCancelled, !stopped else { return }
            let settled = await refresh()
            guard !Task.isCancelled, !stopped else { return }
            refreshTask = nil
            if !settled || refreshAgain { scheduleRefresh() }
        }
    }

    func setSuspended(_ suspended: Bool) {
        guard self.suspended != suspended, !stopped else { return }
        self.suspended = suspended
        if suspended, debounceTask != nil {
            debounceTask?.cancel()
            debounceTask = nil
            refreshAgain = true
        } else if !suspended, refreshAgain {
            scheduleRefresh()
        }
    }

    /// A real foreground transition, not the initial mount (whose refresh `start` already owns).
    func foregrounded() {
        trust.expire()
        scheduleRefresh()
    }

    /// Background refresh reads the room's state first: nobody is waiting for rows.
    func refreshNow() async {
        defer { stop() }
        await readStateIfDue()?.value
        guard !Task.isCancelled, !stopped else { return }
        if await !refresh(), !Task.isCancelled, !stopped { await refresh() }
    }

    /// The state read is shared with ThreadView and notifications by RoomTrust.
    @discardableResult
    func readStateIfDue() -> Task<Void, Never>? {
        guard !stopped, !Task.isCancelled else { return nil }
        if let stateWaiterTask { return stateWaiterTask }
        let task = Task { [weak self, trust, client, room] in
            guard !Task.isCancelled, self?.stopped == false else { return }
            await trust.refresh { [weak self] in
                let state = await roomState(client, roomId: room.id())
                if !Task.isCancelled, let name = state?.first(where: { $0["type"] as? String == "m.room.name" })
                    .flatMap({ ($0["content"] as? JSON)?["name"] as? String }) {
                    self?.updateRoomName(name)
                }
                return state
            }
            guard !Task.isCancelled, self?.stopped == false else { return }
            self?.stateWaiterTask = nil
        }
        stateWaiterTask = task
        return task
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
        if room.membership() != .joined || room.successorRoom() != nil { gone = true; return true }
        // The resolved threads each page's rows were chosen against.
        var chosenAgainst: [Set<String>] = []
        var entries: [ThreadListEntry] = []
        var listed = Set<String>()
        var from: String?
        var complete = true
        var head: ([ThreadListEntry], String)?
        let accountsAtHead = trust.accounts
        var stateRead: Task<Void, Never>?
        let open = { entries.filter { !self.resolved.roots.contains($0.rootId) } }
        // Resolved threads do not count: read a few more pages while they fill the first one.
        for page in 0...3 {
            let result = try? await room.threadsJsonPage(from: from, limit: page == 0 ? Self.listPageSize : 20)
            guard !Task.isCancelled, !stopped else { return true }
            guard let result else {
                // Keep the last rows and complications when a request fails.
                if page == 0 { isOffline = true; show(); return true }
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
                threadRows[entry.rootId] = snapshots[entry.rootId].map { row($0.snapshot) } ?? row(entry)
            }
            show()
            if page == 0 {
                #if DEBUG
                E2EHooks.trace("refresh painted rows=\(rows.count)")
                #endif
                // Not before the first rows show.
                hasLoaded = true
                isOffline = false
                let stateDue = resolved.isDue(now: Date())
                stateRead = readStateIfDue()
                if let token = result.nextBatch {
                    // A stable first page and cursor need not reread the old pages on every 30s poll.
                    // Always walk them again on a changed frontier or state, or after two minutes.
                    if !stateDue, let tail = listTail, tail.head == entries, tail.token == token,
                       tail.resolved == resolved.roots, tail.accounts == accountsAtHead,
                       Date().timeIntervalSince(tail.at) < 120 {
                        entries += tail.entries
                        break
                    }
                    head = (entries, token)
                } else {
                    listTail = nil
                }
            }
            from = result.nextBatch
            if from == nil || open().count >= Self.pageSize { break }
        }
        await stateRead?.value
        guard !Task.isCancelled, !stopped else { return true }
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
        listKeys = listKeys.filter { roots.contains($0.key) }
        unread = unread.filter { roots.contains($0.key) }
        show()
        await hydrate(items)
        guard !Task.isCancelled, !stopped else { return true }
        // The complications count the rows shown, as main; after a failed later page those are the pages read plus
        // this model's rows of before (none in a room just opened).
        let settled = chosenAgainst.allSatisfy { $0 == resolved.roots }
        if settled {
            if complete, let (first, token) = head, accountsAtHead == trust.accounts {
                listTail = (first, token, Array(entries.dropFirst(first.count)), resolved.roots, trust.accounts, Date())
            }
            publishWidgetSnapshot()
        }
        #if DEBUG
        E2EHooks.trace("refresh done rows=\(rows.count)")
        #endif
        return settled
    }

    private func hydrate(_ items: [ThreadListEntry]) async {
        let now = Date()
        let accounts = trust.accounts
        let stale = items.sorted { $0.latestTs > $1.latestTs }.filter { item in
            guard let read = snapshots[item.rootId], listKeys[item.rootId] == item.key,
                  case .idle = read.snapshot.rowState else { return true }
            let age = now.timeIntervalSince1970 - Double(read.snapshot.latestTs) / 1000
            let lifetime: TimeInterval = read.undecrypted || age < 60 ? 60 : 300
            return now.timeIntervalSince(read.startedAt) >= lifetime
        }
        await withTaskGroup(of: (ThreadListEntry, ThreadRead?).self) { group in
            var pending = stale.makeIterator()
            @MainActor func enqueue() {
                guard !Task.isCancelled, !stopped, let item = pending.next() else { return }
                group.addTask { [room, userId] in
                    let read = await ThreadRead.fetch(room: room, rootId: item.rootId, userId: userId, accounts: accounts)
                    return (item, read)
                }
            }
            let maxConcurrent = 3
            for _ in 0..<maxConcurrent { enqueue() }
            while let (item, read) = await group.next() {
                guard !Task.isCancelled, !stopped else { group.cancelAll(); return }
                enqueue()
                guard let read, !resolved.roots.contains(item.rootId) else { continue }
                guard trust.accounts == accounts else { refreshAgain = true; continue }
                let snapshot = read.snapshot
                if let reply = snapshot.reply {
                    let body = reply.answerText.isEmpty ? reply.text : reply.answerText
                    await learnNames([reply.sender] + PlainText.mentionedUserIds(body))
                }
                guard !Task.isCancelled, !stopped else { group.cancelAll(); return }
                guard trust.accounts == accounts else { refreshAgain = true; continue }
                guard accept(read) else { continue }
                listKeys[item.rootId] = item.key
                #if DEBUG
                E2EHooks.trace("hydrated \(item.rootId) \(String(describing: snapshot.rowState)) \(snapshot.title) | \(row(snapshot).line)")
                #endif
            }
        }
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

private final class RoomNameListener: RoomInfoListener {
    private let change: @MainActor @Sendable (String?) -> Void

    init(_ change: @escaping @MainActor @Sendable (String?) -> Void) { self.change = change }

    func call(roomInfo: RoomInfo) {
        let name = roomInfo.rawName ?? roomInfo.displayName
        Task { @MainActor in change(name) }
    }
}

/// A room's state events are not encrypted. Use one time-bounded request for the read or the Done write.
@MainActor
private func roomStateRequest(_ client: Client, roomId: String, suffix: [String]) -> URLRequest? {
    guard let session = try? client.session(), let base = URL(string: session.homeserverUrl) else { return nil }
    let allowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "!:/%"))
    let path = ([roomId, "state"] + suffix).compactMap { $0.addingPercentEncoding(withAllowedCharacters: allowed) }
    guard path.count == suffix.count + 2,
          let url = URL(string: "\(base.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")))/_matrix/client/v3/rooms/\(path.joined(separator: "/"))") else { return nil }
    var request = URLRequest(url: url, timeoutInterval: 10)
    request.setValue("Bearer \(session.accessToken)", forHTTPHeaderField: "Authorization")
    return request
}

/// Reads the room's state in one request: nil when it could not be read.
@MainActor
func roomState(_ client: Client, roomId: String) async -> [JSON]? {
    guard let request = roomStateRequest(client, roomId: roomId, suffix: []), let url = request.url else { return nil }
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

/// Sendable payload shared by the list and an open thread. Only threads with echoes keep the JSON needed
/// to apply a trust change without going back to the server.
struct ThreadRead: Sendable {
    let snapshot: ThreadSnapshot
    let echoJSON: [String]?
    let undecrypted: Bool
    let accounts: Set<String>
    let startedAt: Date

    @concurrent
    static func fetch(room: Room, rootId: String, userId: String, accounts: Set<String>) async -> ThreadRead? {
        let startedAt = Date()
        guard let jsons = try? await room.loadOrFetchEventJsonWithRelations(eventId: rootId), !Task.isCancelled,
              let events = threadEvents(jsons) else { return nil }
        let kept = ThreadSnapshot.kept(events).map { kept in
            ([kept.root] + kept.related).compactMap { event in
                (try? JSONSerialization.data(withJSONObject: event)).map { String(decoding: $0, as: UTF8.self) }
            }
        }
        let undecrypted = events.root["type"] as? String == "m.room.encrypted"
            || events.related.contains { $0["type"] as? String == "m.room.encrypted" }
        let snapshot = ThreadSnapshot.build(root: events.root, related: events.related, ownUserId: userId,
                                            now: Date(), trustedAccounts: accounts)
        return Self(snapshot: snapshot, echoJSON: kept, undecrypted: undecrypted, accounts: accounts, startedAt: startedAt)
    }

    @concurrent
    func rebuild(userId: String, accounts: Set<String>) async -> ThreadRead? {
        guard !Task.isCancelled, let echoJSON, let events = threadEvents(echoJSON) else { return nil }
        let snapshot = ThreadSnapshot.build(root: events.root, related: events.related, ownUserId: userId,
                                            now: Date(), trustedAccounts: accounts)
        return Self(snapshot: snapshot, echoJSON: echoJSON, undecrypted: undecrypted, accounts: accounts, startedAt: startedAt)
    }
}

enum RoomModelError: Error {
    case notReady
}
