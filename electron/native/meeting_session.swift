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
