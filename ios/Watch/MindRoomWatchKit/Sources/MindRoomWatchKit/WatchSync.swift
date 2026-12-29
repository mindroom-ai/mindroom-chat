import Foundation

/// Serializes sync for one client, which is needed while the scene is active or a background consumer is working.
@MainActor
public final class WatchSync {
    private enum State { case idle, running, paused }

    private let start: @MainActor () async -> Void
    private let stop: @MainActor () async -> Void
    private let recoverSendQueues: @MainActor () async -> Void
    private let pauseChanged: @MainActor (Bool) -> Void
    private var inFront = false
    private var temporary: Set<UUID> = []
    private var state = State.idle
    private var restart = false
    private var valid = true
    private var transition: Task<Void, Never>?
    public var isPaused: Bool { valid && state == .paused && !wantsSync }
    public var wantsSync: Bool { valid && (inFront || !temporary.isEmpty) }

    public init(start: @escaping @MainActor () async -> Void,
                stop: @escaping @MainActor () async -> Void,
                recoverSendQueues: @escaping @MainActor () async -> Void,
                pauseChanged: @escaping @MainActor (Bool) -> Void) {
        self.start = start
        self.stop = stop
        self.recoverSendQueues = recoverSendQueues
        self.pauseChanged = pauseChanged
    }

    public func setForeground(_ inFront: Bool) async {
        self.inFront = inFront
        await reconcile().value
    }

    public func retry() async {
        guard wantsSync else { return }
        restart = true
        await reconcile().value
    }

    public func withTemporarySync(_ work: @MainActor () async -> Void) async {
        guard valid, !Task.isCancelled else { return }
        let id = UUID()
        temporary.insert(id)
        await withTaskCancellationHandler {
            await reconcile().value
            if valid, !Task.isCancelled { await work() }
            await release(id)
        } onCancel: {
            Task { await self.release(id) }
        }
    }

    /// The session owns the final SDK stop at teardown; a late SDK completion must not publish a pause.
    public func invalidate() {
        valid = false
        temporary.removeAll()
    }

    private func release(_ id: UUID) async {
        if temporary.remove(id) != nil { _ = reconcile() }
        await transition?.value
    }

    private func reconcile() -> Task<Void, Never> {
        if let transition { return transition }
        // An unstructured task keeps draining even when the consumer awaiting it is canceled.
        let task = Task {
            defer { transition = nil }
            while valid {
                if wantsSync, state != .running || restart {
                    restart = false
                    let wasPaused = state == .paused
                    state = .running
                    if wasPaused { pauseChanged(false) }
                    await start()
                    if wantsSync { await recoverSendQueues() }
                } else if !wantsSync, state == .running {
                    await stop()
                    state = .idle
                    if valid, !wantsSync {
                        state = .paused
                        pauseChanged(true)
                    }
                } else {
                    return
                }
            }
        }
        transition = task
        return task
    }
}
