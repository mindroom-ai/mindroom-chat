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
    private var recover = false
    private var closing = false
    private var transition: Task<Void, Never>?
    public private(set) var isPaused = false
    public var wantsSync: Bool { !closing && (inFront || !temporary.isEmpty) }

    public init(start: @escaping @MainActor () async -> Void,
                stop: @escaping @MainActor () async -> Void,
                recoverSendQueues: @escaping @MainActor () async -> Void,
                pauseChanged: @escaping @MainActor (Bool) -> Void) {
        self.start = start
        self.stop = stop
        self.recoverSendQueues = recoverSendQueues
        self.pauseChanged = pauseChanged
    }

    public func setForeground(_ inFront: Bool, needsRestart: Bool = false) async {
        guard !closing else { return }
        if inFront, !self.inFront { recover = true }
        self.inFront = inFront
        if inFront, needsRestart { restart = true }
        await reconcile().value
    }

    public func retry() async {
        guard wantsSync else { return }
        restart = true
        await reconcile().value
    }

    public func syncDidRun() async {
        guard wantsSync else { return }
        recover = true
        await reconcile().value
    }

    public func withTemporarySync(needsRestart: Bool = false, _ work: @MainActor () async -> Void) async {
        guard !closing, !Task.isCancelled else { return }
        let id = UUID()
        temporary.insert(id)
        recover = true
        if needsRestart { restart = true }
        let starting = reconcile()
        await withTaskCancellationHandler {
            await starting.value
            if !closing, !Task.isCancelled { await work() }
            await release(id)
        } onCancel: {
            Task { await self.release(id) }
        }
    }

    /// Reject new demand and stop before the session logs out or removes its store.
    public func shutdown() async {
        closing = true
        temporary.removeAll()
        await reconcile().value
    }

    private func release(_ id: UUID) async {
        if temporary.remove(id) != nil { _ = reconcile() }
        await transition?.value
    }

    private func updatePause() {
        let paused = state == .paused && !closing && !wantsSync
        guard isPaused != paused else { return }
        isPaused = paused
        pauseChanged(paused)
    }

    private func reconcile() -> Task<Void, Never> {
        // Demand ends revalidation now, not when the scheduled start reaches the SDK.
        updatePause()
        if !wantsSync {
            restart = false
            recover = false
        }
        if let transition { return transition }
        // An unstructured task keeps draining even when the consumer awaiting it is canceled.
        let task = Task {
            defer { transition = nil }
            while true {
                if wantsSync, state != .running || restart {
                    restart = false
                    recover = true
                    state = .running
                    await start()
                } else if wantsSync, recover {
                    recover = false
                    await recoverSendQueues()
                } else if !wantsSync, state == .running {
                    await stop()
                    state = .paused
                    updatePause()
                } else {
                    return
                }
            }
        }
        transition = task
        return task
    }
}
