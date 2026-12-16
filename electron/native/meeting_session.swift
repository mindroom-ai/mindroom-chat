import CoreAudio
import Foundation

final class MeetingSession {
    let id = UUID().uuidString
    let app: MeetingApp
    let destination: MeetingDestination
    let startedAt = Int64(Date().timeIntervalSince1970 * 1000)
    var clock = MeetingCaptureClock()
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
        micEpisode.update(input: usingMic, now: ProcessInfo.processInfo.systemUptime)
    }

    func shouldAutoEnd(snapshot: MeetingSnapshot, now: TimeInterval) -> Bool {
        guard !manual, let input = snapshot.usingMic(app) else { return false }
        micEpisode.update(input: input, now: now)
        return micEpisode.ended(now: now)
    }

    @discardableResult
    func closeAudio(now: TimeInterval = ProcessInfo.processInfo.systemUptime,
                    final: ((String, MeetingStretch) -> Void)? = nil) -> Bool {
        clock.setRecording(false, now: now)
        let discardedSpeech = audio?.close(final: paused ? nil : final) ?? false
        audio = nil
        return discardedSpeech
    }

    func needsRouteRebuild(scope: [AudioObjectID]?, devices: MeetingDevices) -> Bool {
        scope != self.scope || devices != self.devices || (audio == nil && scope?.isEmpty == false)
    }

    func rebuildRoute(now: TimeInterval, scope: [AudioObjectID]? = nil, devices: MeetingDevices? = nil,
                      final: ((String, MeetingStretch) -> Void)?) {
        // Seal and flush the previous scoped route before a new engine/tap may deliver buffers.
        closeAudio(now: now, final: final)
        guard !paused, recoverBy == nil else { return }
        if !manual, scope == [], let devices, devices == self.devices, devices.isKnown {
            // shouldAutoEnd already observed mic-off. An empty scope waits on that clock, not on a tap retry.
            self.scope = []
        } else {
            recoverBy = now + 3
        }
    }
}
