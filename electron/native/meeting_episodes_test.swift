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
            if episodes.tracking { episodes.update(users: users, now: time) }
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
        episodes.configure(manual, idle: false)
        precondition(!episodes.tracking && !episodes.ready(app, now: 28))
        sample([app], at: 30)
        episodes.configure(enabled, idle: true)
        sample([app], at: 40)
        precondition(!episodes.ready(app, now: 42) && episodes.ready(app, now: 42.5))
        print("Meeting episode lifecycle passed (synthetic)")
    }
}
