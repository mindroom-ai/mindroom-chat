import Foundation

/// The capture queue enforces the lease even when JavaScript or the main actor cannot run.
final class AgentScreenFrameGate<Frame>: @unchecked Sendable {
    private let lock = NSLock()
    private let now: () -> TimeInterval
    private let lease: TimeInterval
    private var expires: TimeInterval
    private var released = false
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
            guard now() < expires else { return false }
            released = true
            return true
        }
    }

    func accept(_ frame: Frame) -> Frame? {
        lock.withLock {
            let time = now()
            guard released, time < expires else { return nil }
            latest = (frame, time)
            return frame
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
