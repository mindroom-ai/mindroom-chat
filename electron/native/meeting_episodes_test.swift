import Foundation

@main
struct MeetingEpisodesTests {
    static func main() {
        let app = MeetingProcessID(pid: 42, birth: 100)
        let room = MeetingDestination(id: "!test:example", label: "Test")
        let enabled = MeetingConfig(enabled: true, destinations: [room])
        let manual = MeetingConfig(destinations: [room])
        var episodes = MeetingEpisodes()
        episodes.configure(enabled, idle: true)
        func sample(_ users: Set<MeetingProcessID>, at time: TimeInterval) {
            episodes.update(users: users, now: time)
        }
        sample([app], at: 1)
        precondition(episodes.ready(app, now: 4))
        episodes.suppress(app)
        episodes.captureStarted()
        episodes.finish(app, automatically: false)
        sample([], at: 5)
        sample([app], at: 6)
        episodes.configure(enabled, idle: true)
        precondition(!episodes.ready(app, now: 9), "A brief mute must not undo Stop")
        episodes.captureStarted()
        episodes.finish(app, automatically: false)
        sample([], at: 10)
        sample([app], at: 25) // The same browser restarted its mic while Chat was still finishing.
        precondition(!episodes.ready(app, now: 28))
        episodes.configure(enabled, idle: true) // Same config; re-arm, don't reset episode time.
        precondition(episodes.ready(app, now: 28), "Delivery must not hide the next mic episode")
        episodes.suppress(app)
        episodes.configure(manual, idle: false)
        precondition(!episodes.tracking && !episodes.ready(app, now: 28))
        sample([app], at: 30)
        episodes.configure(enabled, idle: true)
        sample([app], at: 40)
        precondition(!episodes.ready(app, now: 42) && episodes.ready(app, now: 42.5))

        let unremembered = ["Dismiss", "Stop"].filter { action in
            var manualEpisodes = MeetingEpisodes()
            manualEpisodes.configure(manual, idle: true)
            if action == "Dismiss" { manualEpisodes.suppress(app) }
            else {
                manualEpisodes.captureStarted()
                manualEpisodes.finish(app, automatically: false)
            }
            manualEpisodes.configure(manual, idle: true) // Still off, even if manual configuration is repeated.
            manualEpisodes.update(users: [app], now: 60)
            precondition(!manualEpisodes.tracking && !manualEpisodes[app].usingMic, "No passive sampling while off")
            manualEpisodes.configure(enabled, idle: true) // Restore watching in the same helper.
            manualEpisodes.update(users: [app], now: 67)
            let forgetsContinuousEpisode = manualEpisodes.ready(app, now: 70)
            manualEpisodes.update(users: [], now: 71)
            manualEpisodes.update(users: [app], now: 86)
            precondition(manualEpisodes.ready(app, now: 89), "A real mic-off gap resets manual suppression")
            return forgetsContinuousEpisode
        }
        precondition(unremembered.isEmpty, "Same-episode manual suppression was lost after \(unremembered)")
        manualObservation(app, automatic: enabled)
        precondition(MeetingCommand.decode(Data(#"{"type":"configure","watcherEnabled":true,"offerId":"bad id","destinations":[{"id":"!row:test","label":"Test"}]}"#.utf8)) == nil,
                     "Reject an unbound offer on the native wire")
        print("Meeting episode lifecycle passed (synthetic)")
    }

    static func manualObservation(_ app: MeetingProcessID, automatic: MeetingConfig) {
        let wire = #"{"type":"configure","watcherEnabled":false,"offerId":"10000000-0000-4000-8000-000000000001","observeOnly":true,"destinations":[{"id":"!manual:example","label":"Manual"}]}"#
        guard case let .configure(manual)? = MeetingCommand.decode(Data(wire.utf8)) else { fatalError("Manual config") }
        precondition(!manual.enabled && manual.destinations.first?.id != automatic.destinations.first?.id)
        for gap in [true, false] {
            var episodes = MeetingEpisodes()
            episodes.configure(manual, idle: true)
            episodes.update(users: [app], now: 1)
            precondition(!episodes.ready(app, now: 4), "Observation must not offer passive consent in a manual room")
            episodes.captureStarted()
            episodes.finish(app, automatically: false)
            episodes.update(users: [], now: gap ? 5 : 24)
            episodes.update(users: [app], now: 25)
            precondition(!episodes.ready(app, now: 28), "Manual delivery must not re-arm passive consent")
            episodes.configure(automatic, idle: true)
            precondition(episodes.ready(app, now: 28) == gap, "Opted-in manual delivery must see the next mic episode, not a brief mute")
        }
        var episodes = MeetingEpisodes()
        episodes.configure(manual, idle: true)
        episodes.update(users: [app], now: 1)
        let off = wire.replacingOccurrences(of: #""observeOnly":true"#, with: #""observeOnly":false"#)
        guard case let .configure(disabled)? = MeetingCommand.decode(Data(off.utf8)) else { fatalError("Disabled config") }
        precondition(manual.matchesConsent(disabled) && !manual.matchesConsent(automatic),
                     "Only a consent change may invalidate a pending manual token")
        let malformed = wire.replacingOccurrences(of: #""observeOnly":true"#, with: #""observeOnly":"true""#)
        precondition(MeetingCommand.decode(Data(malformed.utf8)) == nil)
        episodes.configure(disabled, idle: true)
        episodes.update(users: [app], now: 4)
        precondition(!episodes.tracking && !episodes[app].usingMic, "An observation opt-out clears history immediately")
    }

}
