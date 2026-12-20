import Foundation

/// The capture queue enforces the lease even when JavaScript or the main actor cannot run.
final class AgentScreenFrameGate<Frame>: @unchecked Sendable {
    private enum Phase { case waitingForReady, acceptingSource, claimed }

    private let lock = NSLock()
    private let now: () -> TimeInterval
    private let lease: TimeInterval
    private var expires: TimeInterval
    private var phase = Phase.waitingForReady
    private var latest: (frame: Frame, at: TimeInterval)?

    init(lease: TimeInterval, now: @escaping () -> TimeInterval) {
        self.now = now
        self.lease = lease
        expires = now() + lease
    }

    var valid: Bool { lock.withLock { now() < expires } }

    func renew() -> Bool {
        lock.withLock {
            let time = now()
            guard time < expires else { return false }
            expires = time + lease
            return true
        }
    }

    func ready() -> Bool {
        lock.withLock {
            guard now() < expires, phase == .waitingForReady else { return false }
            phase = .acceptingSource
            return true
        }
    }

    func accept(_ frame: Frame, bootstrap: Bool = false) -> Frame? {
        lock.withLock {
            let time = now()
            guard time < expires else { return nil }
            if bootstrap { return phase == .waitingForReady ? frame : nil }
            guard phase != .waitingForReady else { return nil }
            latest = (frame, time)
            return frame
        }
    }

    /// The watchdog claims this once, then checks authorization and updates LiveKit outside the lock.
    func claimFirstSource() -> Bool {
        lock.withLock {
            guard now() < expires, phase == .acceptingSource, latest != nil else { return false }
            phase = .claimed
            return true
        }
    }

    func stationaryFrame() -> Frame? {
        lock.withLock {
            let time = now()
            guard time < expires, let latest, time >= latest.at + 1 else { return nil }
            return latest.frame
        }
    }

    func close() {
        lock.withLock {
            expires = -.infinity
            latest = nil
        }
    }
}
