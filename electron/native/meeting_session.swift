import CoreAudio
import Foundation

final class MeetingSession {
    let id = UUID().uuidString
    let app: MeetingApp
    let destination: MeetingDestination
    let startedAt = Int64(Date().timeIntervalSince1970 * 1000)
    let uptime = ProcessInfo.processInfo.systemUptime
    // Start with no mic history; watcher dismissal never applies to a consented session.
    private var micEpisode = MeetingEpisode()
    private let manual: Bool
    var paused = false
    var audio: MeetingAudio?
    var scope = [AudioObjectID]()
    var devices: MeetingDevices?
    var recoverBy: TimeInterval?

    init(app: MeetingApp, destination: MeetingDestination, manual: Bool, usingMic: Bool) {
        self.app = app
        self.destination = destination
        self.manual = manual
        micEpisode.update(input: usingMic, now: uptime)
    }

    func shouldAutoEnd(snapshot: MeetingProcesses.Snapshot, now: TimeInterval) -> Bool {
        guard !manual, snapshot.streams != nil else { return false }
        micEpisode.update(input: snapshot.usingMic(app), now: now)
        return micEpisode.ended(now: now)
    }

    func closeAudio(final: ((String, MeetingStretch) -> Void)? = nil) {
        audio?.close(final: paused ? nil : final)
        audio = nil
    }

    func rebuildRoute(now: TimeInterval, final: ((String, MeetingStretch) -> Void)?) {
        // Seal and flush the previous scoped route before a new engine/tap may deliver buffers.
        closeAudio(final: final)
        if !paused && recoverBy == nil { recoverBy = now + 3 }
    }
}

struct MeetingEpisodes {
    private var tracked = [MeetingProcessID: MeetingEpisode]()

    subscript(id: MeetingProcessID) -> MeetingEpisode { tracked[id] ?? MeetingEpisode() }

    mutating func update(users: Set<MeetingProcessID>, now: TimeInterval) {
        for id in Set(tracked.keys).union(users) {
            var episode = self[id]
            episode.update(input: users.contains(id), now: now)
            tracked[id] = episode.ended(now: now) ? nil : episode
        }
    }

    mutating func suppress(_ id: MeetingProcessID) { tracked[id, default: MeetingEpisode()].dismissed = true }

    mutating func finish(_ id: MeetingProcessID, automatically: Bool) {
        // Auto-end has already seen a sustained mic-off. Do not dismiss the next mic episode.
        if automatically { tracked[id] = nil }
        else { suppress(id) }
    }

    mutating func remove(pid: pid_t) { tracked = tracked.filter { $0.key.pid != pid } }
}
