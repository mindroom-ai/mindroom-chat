import CoreGraphics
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
        completionWire()
        print("Meeting episode lifecycle passed (synthetic)")
        candidateOrder()
        captureClock()
        panelGeometry()
        hintAncestry()
        consentDefault()
        unreadableInput()
        print("Meeting candidate order and capture clock passed (synthetic)")
        print("Meeting unreadable input passed (synthetic)")
    }

    static func completionWire() {
        let id = "10000000-0000-4000-8000-000000000002"
        let update = #"{"type":"update-completion","sessionId":"\#(id)","stage":"preparing"}"#
        guard case .completion(let session, .preparing)? = MeetingCommand.decode(Data(update.utf8)), session == id else {
            fatalError("Preparing update must stay session-pinned")
        }
        for invalid in [update.replacingOccurrences(of: "preparing", with: "saved"),
                        update.replacingOccurrences(of: id, with: "untagged")] {
            precondition(MeetingCommand.decode(Data(invalid.utf8)) == nil, "Reject unrecognized completion stages and pins")
        }
        let stop = #"{"type":"stop","sessionId":"\#(id)","silentEnd":true}"#
        guard case .stop(let toStop, true)? = MeetingCommand.decode(Data(stop.utf8)), toStop == id else {
            fatalError("A rejected start needs a silent end")
        }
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

    static func candidateOrder() {
        let idle = MeetingApp(identity: .init(pid: 51, birth: 1), bundle: "app.alpha", name: "Alpha")
        let first = MeetingApp(identity: .init(pid: 30, birth: 1), bundle: "app.beta", name: "Beta")
        let second = MeetingApp(identity: .init(pid: 40, birth: 2), bundle: "app.beta", name: "Beta")
        let recycled = MeetingProcessID(pid: second.pid, birth: 3)
        let users = Set([first.identity, second.identity])
        for apps in [[idle, first, second], [second, first, idle], [first, idle, second]] {
            precondition(manualMeetingApps(apps, micUsers: users) == [first, second, idle], "Mic users first; same-name order is stable")
            precondition(manualMeetingApps(apps, micUsers: [recycled]) == [idle, first, second], "Mic use belongs to the exact process")
            let qualified = apps.filter { users.contains($0.identity) }
            precondition(automaticMeetingApp(qualified, foreground: second.identity) == second)
            for foreground in [idle.identity, recycled, nil] {
                precondition(automaticMeetingApp(qualified, foreground: foreground) == first,
                             "An ineligible or recycled foreground PID cannot beat the stable fallback")
            }
        }
        precondition(automaticMeetingApp([second, idle], foreground: nil) == idle, "Bundle takes precedence over PID")
        precondition(automaticMeetingApp([], foreground: first.identity) == nil)
    }

    static func captureClock() {
        var clock = MeetingCaptureClock()
        precondition(clock.elapsed(now: 100) == 0, "Waiting for audio is not recording")
        clock.setRecording(true, now: 100)
        clock.setRecording(true, now: 101)
        precondition(clock.elapsed(now: 102) == 2, "Repeated recording updates do not reset time")
        precondition(clock.elapsed(now: 102.75) == 2)
        precondition(clock.elapsed(now: 98) == 2, "An open clock cannot rewind")
        clock.setRecording(false, now: 99)
        clock.setRecording(false, now: 109)
        precondition(clock.elapsed(now: 120) == 2, "Paused time does not count")
        clock.setRecording(true, now: 120)
        precondition(clock.elapsed(now: 120.25) == 3, "Keep fractional time across pause")
        clock.setRecording(false, now: 120.5)
        precondition(clock.elapsed(now: 135) == 3, "Time freezes while the audio route is down")
        clock.setRecording(true, now: 135)
        precondition(clock.elapsed(now: 136) == 4, "A recovered route resumes the same clock")
        clock.setRecording(false, now: 136)
        precondition(clock.elapsed(now: 150) == 4, "Closing the route freezes the clock")
    }

    static func panelGeometry() {
        let first = CGRect(x: 0, y: 0, width: 400, height: 300)
        let left = CGRect(x: -300, y: -100, width: 200, height: 200)
        let size = CGSize(width: 100, height: 60)
        func fit(_ point: CGPoint?, _ screens: [CGRect] = [first, left]) -> CGRect? {
            meetingPanelFrame(size: size, anchor: point, visibleFrames: screens)
        }
        precondition(fit(nil)?.origin == CGPoint(x: 286, y: 224))
        precondition(fit(CGPoint(x: CGFloat.nan, y: 4)) == fit(nil))
        precondition(fit(CGPoint(x: -100, y: 100))?.origin == CGPoint(x: -200, y: 40)) // inclusive edge
        precondition(fit(CGPoint(x: -90, y: 90))?.origin == CGPoint(x: -200, y: 30))
        precondition(fit(CGPoint(x: -50, y: 60))?.origin == CGPoint(x: 0, y: 0)) // tied, first wins
        precondition(fit(CGPoint(x: -150, y: -40), [first])?.origin == .zero)
        precondition(fit(nil, [.zero, .infinite, .null]) == nil)
        let tiny = CGRect(x: -40, y: 10, width: 20, height: 10)
        precondition(fit(nil, [tiny]) == tiny)
    }

    static func hintAncestry() {
        let app = MeetingApp(identity: .init(pid: 10, birth: 1), bundle: "example.parent", name: "Parent")
        let child = MeetingApp(identity: .init(pid: 11, birth: 2), bundle: "example.child", name: "Child")
        let reused = MeetingProcessID(pid: app.pid, birth: 3)
        let stream = MeetingSnapshot.Stream(object: 41, lineage: [child.identity, app.identity], input: true)
        let snapshot = MeetingSnapshot(apps: [app, child], streams: [stream])
        precondition(snapshot.hintObjects(for: app) == [] && snapshot.hintObjects(for: child) == [41])
        precondition(snapshot.scope(app) == [41], "The hint must not narrow the capture scope")
        for line in [[], [reused]] {
            let unknown = MeetingSnapshot(apps: [app], streams: [.init(object: 41, lineage: line, input: true)])
            precondition(unknown.hintObjects(for: app) == nil)
        }
        let unknown = MeetingSnapshot(apps: [app], streams: [.init(object: 41, lineage: [app.identity], input: nil)])
        precondition(unknown.hintObjects(for: app) == nil)
    }

    static func consentDefault() {
        let shared = MeetingDestination(id: "!shared:example", label: "Shared", personal: false)
        let unspecified = MeetingDestination(id: "!unknown:example", label: "Unknown")
        let personal = MeetingDestination(id: "!personal:example", label: "Personal", personal: true)
        let destinations = [shared, unspecified, personal]
        for room in destinations {
            let config = MeetingConfig(destinations: destinations, defaultID: room.id)
            precondition(config.defaultID == (room.personal == true ? room.id : nil), "Only verified personal choices can default")
        }
    }

    static func unreadableInput() {
        let app = MeetingApp(identity: .init(pid: 40, birth: 1), bundle: "app.example", name: "Example")
        let other = MeetingApp(identity: .init(pid: 50, birth: 1), bundle: app.bundle, name: app.name)
        let unreadable = MeetingSnapshot.Stream(object: 1, lineage: [.init(pid: 41, birth: 2), app.identity], input: nil)
        let active = MeetingSnapshot.Stream(object: 2, lineage: [app.identity], input: true)
        let idle = MeetingSnapshot.Stream(object: 3, lineage: [other.identity], input: false)
        let playback = MeetingSnapshot.Stream(object: 4, lineage: [app.identity], input: false)
        let apps = [app, other]
        for streams in [[unreadable, active, idle], [active, unreadable, idle]] {
            let snapshot = MeetingSnapshot(apps: apps, streams: streams)
            precondition(snapshot.micUsers == [app.identity] && snapshot.usingMic(app) == true, "Known on wins in either order")
        }
        let snapshot = MeetingSnapshot(apps: apps, streams: [unreadable, idle, playback])
        precondition(snapshot.micUsers.isEmpty && snapshot.usingMic(app) == nil)
        precondition(snapshot.consentTrigger(for: app, manual: false) == nil && snapshot.consentTrigger(for: app, manual: true) == true)
        precondition(snapshot.consentTrigger(for: other, manual: false) == false && snapshot.usingMic(other) == false)
        precondition(snapshot.scope(app) == [1, 4], "Unknown input does not remove a playback stream")
        precondition(MeetingSnapshot(apps: apps, streams: nil).consentTrigger(for: app, manual: false) == nil)

        var episodes = MeetingEpisodes()
        episodes.configure(.init(enabled: true, destinations: [.init(id: "!room:example", label: "Test")]), idle: true)
        episodes.update(users: [app.identity, other.identity], now: 1)
        precondition(episodes.ready(app.identity, now: 4))
        episodes.suppress(app.identity)
        let inputs = snapshot.micInputs!
        for now in [5.0, 14.0] {
            episodes.update(users: inputs.users, unknown: inputs.unknown, now: now)
        }
        precondition(episodes[app.identity].dismissed, "Unreadable input cannot clear suppression")
        precondition(!episodes[other.identity].usingMic, "The unrelated known-off app still updates")
        episodes.update(users: [app.identity], now: 15)
        precondition(!episodes.ready(app.identity, now: 18), "Do not reoffer on recovery from unreadable input")
    }
}
