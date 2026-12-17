import AVFoundation
import CoreAudio
import Darwin
import Foundation

@main
struct MeetingHelperTests {
    @MainActor static func main() throws {
        wireAndConsent()
        sideCommandsAndPressure()
        inputPolicy()
        sleepAndActivity()
        meters()
        episodesAndScope()
        onlyWatcherAutoEndsWhenMuted()
        emptyScopeUsesAutoEndClock()
        separateSpeechAndHardCap()
        bleedVetoes()
        try bleedDrain()
        try bleedPausesAndInterjections()
        try bleedRouteActivation()
        try bleedConverterClock()
        try routeRebuildFlushesAuthorizedAudio()
        try pauseDiscardsWithoutEmitting()
        try stopFlushesConverterTail()
        sealedInboxesDropLateCallbacks()
        print("Meeting helper synthetic tests passed")
    }

    static func wireAndConsent() {
        let json = #"{"type":"configure","watcherEnabled":true,"offerId":"10000000-0000-4000-8000-000000000001","ignoredBundleIds":[],"destinations":[{"id":"!private:test","label":"Personal","personal":true},{"id":"!team:test","label":"Team","personal":false}],"defaultDestinationId":null}"#
        guard case let .configure(config)? = MeetingCommand.decode(Data(json.utf8)) else { fatalError("config") }
        precondition(config.destination(nil) == nil)
        precondition(config.destination("!unknown:test") == nil)
        precondition(config.destination("!team:test")?.label == "Team")
        let privateDefault = MeetingConfig(enabled: true, ignored: [], destinations: config.destinations,
                                           defaultID: "!private:test")
        precondition(privateDefault.defaultID == "!private:test" && config != privateDefault)
        let renamed = MeetingConfig(enabled: true, ignored: [], destinations: [.init(id: "!team:test", label: "New label")],
                                    defaultID: "!missing:test")
        precondition(renamed.defaultID == nil && config != renamed)
        precondition(MeetingConfig(destinations: config.destinations, defaultID: "!team:test").defaultID == nil)
        let untrusted = MeetingConfig(destinations: [.init(id: "!test:value", label: "Line\nBreak")])
        precondition(untrusted.destination("!test:value")?.label == "Line Break")
        precondition(MeetingCommand.decode(Data(#"{"type":"start","pid":101}"#.utf8)) == nil)
        precondition(MeetingCommand.decode(Data(repeating: 32, count: MeetingCommand.maxBytes + 1)) == nil)
        precondition(MeetingCommand.decode(Data(#"{"type":"prompt-manual","pid":-1}"#.utf8)) == nil)
        var reader = MeetingLineReader()
        precondition(reader.append(Data(json.prefix(14).utf8)).isEmpty)
        precondition(reader.append(Data((String(json.dropFirst(14)) + "\n").utf8)) == [Data(json.utf8)])
        precondition(reader.append(Data(repeating: 32, count: MeetingCommand.maxBytes + 1)).isEmpty)
        precondition(reader.append(Data(("discarded\n" + json + "\n").utf8)) == [Data(json.utf8)])
    }

    static func sideCommandsAndPressure() {
        let session = UUID().uuidString, choice = UUID().uuidString
        func command(_ session: String, _ revision: String, _ choice: String) -> MeetingCommand? {
            MeetingCommand.decode(Data(#"{"type":"set-input-device","sessionId":"\#(session)","deviceId":"\#(choice)","revision":\#(revision)}"#.utf8))
        }
        guard case let .setInputDevice(id, revision, device)? = command(session, "1", choice),
              id == session, revision == 1, device == choice else { fatalError("choice command") }
        for bad in ["0", "-1", "1.25", "9007199254740992", "true", #""1""#] {
            precondition(command(session, bad, choice) == nil)
        }
        precondition(command("not-native", "1", choice) == nil && command(session, "1", "not-a-choice") == nil)

        var budget = MeetingOutputBudget()
        precondition(!budget.reserve(513, sideLimit: 512))
        precondition(budget.reserve(512, sideLimit: 512)) // writer stalled in the side slot
        var latest = 0
        for revision in 1...10_000 {
            precondition(!budget.reserve(512, sideLimit: 512))
            latest = revision
        }
        precondition(budget.reserve(MeetingOutputBudget.reliableLimit, sideLimit: nil))
        budget.release(512, sideLimit: 512)
        precondition(!budget.reserve(10, sideLimit: 32_768)) // reliable work has precedence
        precondition(!budget.reserve(1, sideLimit: nil))
        budget.release(MeetingOutputBudget.reliableLimit, sideLimit: nil)
        precondition(latest == 10_000 && budget.reserve(32_768, sideLimit: 32_768))
        budget.release(32_768, sideLimit: 32_768)
        precondition(!budget.side && budget.reliable == 0)
    }

    static func inputPolicy() {
        let usb = kAudioDeviceTransportTypeUSB, bt = kAudioDeviceTransportTypeBluetooth, le = kAudioDeviceTransportTypeBluetoothLE
        let mic = MeetingInput(object: 1, uid: "pin", label: "Desk", transport: usb)
        let duplex = MeetingInput(object: 2, uid: "headset", label: "Desk", transport: bt)
        let moved = MeetingInput(object: 5, uid: mic.uid, label: mic.label, transport: mic.transport)
        let reused = MeetingInput(object: 1, uid: "different", label: mic.label, transport: mic.transport)
        func inventory(_ inputs: [MeetingInput], output: UInt32? = nil, unresolvedUIDs: Set<String?> = []) -> MeetingInputInventory {
            MeetingInputInventory(topology: .init(input: 1, output: 3, available: [1, 2, 3, 4]), inputs: inputs,
                                  unresolvedUIDs: unresolvedUIDs, outputTransport: output, directions: [
                                      1: .init(input: true, output: false), 2: .init(input: true, output: true),
                                      3: .init(input: false, output: true), 6: .init(input: true, output: false),
                                  ])
        }
        for output in [usb, bt, nil] {
            let devices = inventory([mic, duplex], output: output)
            precondition(devices.resolve(mic.pin)?.pin.mayOpen(approval: nil) == true)
            for transport in [bt, le] {
                let pin = MeetingInputPin(uid: duplex.uid, transport: transport)
                precondition(pin.bluetooth && !pin.mayOpen(approval: nil) && !pin.mayOpen(approval: mic.pin))
                precondition(pin.mayOpen(approval: pin))
                precondition(!pin.mayOpen(approval: .init(uid: mic.uid, transport: transport)))
            }
        }
        precondition(!MeetingInputPin(uid: "virtual", transport: kAudioDeviceTransportTypeAggregate).mayOpen(approval: nil))
        let devices = inventory([mic, duplex])
        let hints: [([UInt32]?, Bool, MeetingInput?)] = [
            ([1], true, mic), ([1, 1, 3, 4], false, mic), ([1, 3], true, nil),
            ([1, 2], false, nil), ([2], false, nil), ([1, 6], true, nil), ([1, 8], false, nil),
            ([3, 4], false, nil), (nil, false, nil),
        ]
        for (list, scoped, expected) in hints {
            precondition(devices.hint(processObjects: [100, 101], excluding: 4) { _ in list.map { ($0, scoped) } } == expected)
        }
        precondition(inventory([moved, reused]).resolve(mic.pin) == moved)
        precondition(inventory([duplex, reused]).resolve(mic.pin) == nil)
        let unplugged = inventory([duplex], unresolvedUIDs: ["unreadable-headphone"])
        precondition(unplugged.confirmsLoss(of: mic.pin))
        precondition(!inventory([duplex], unresolvedUIDs: [mic.uid]).confirmsLoss(of: mic.pin))
        precondition(!inventory([duplex], unresolvedUIDs: [nil]).confirmsLoss(of: mic.pin))
        let replacement = inventory([moved, duplex], unresolvedUIDs: ["unreadable-headphone", nil])
        precondition(replacement.resolve(mic.pin) == moved && !replacement.confirmsLoss(of: mic.pin))
        let changedTransport = MeetingInput(object: mic.object, uid: mic.uid, label: mic.label, transport: bt)
        precondition(inventory([changedTransport], unresolvedUIDs: [nil]).confirmsLoss(of: mic.pin))
        precondition(meetingUniqueInputs([mic, moved, duplex], counts: [mic.uid: 2, duplex.uid: 1]) == [duplex])
        let named = meetingUniqueInputs([mic, duplex], counts: [mic.uid: 1, duplex.uid: 1])
        precondition(named.map(\.label) == ["Desk (1)", "Desk (2)"])
        precondition(MeetingInput.label("  音\n  Café\u{202E} ") == "音 Café")
        precondition(MeetingInput.label(String(repeating: "音", count: 100), suffix: " (2)").unicodeScalars.count == 80)

        let app = MeetingApp(identity: .init(pid: 42, birth: 1), bundle: "example.app", name: "App")
        let active = MeetingSession(app: app, destination: .init(id: "room", label: "Room"), manual: true, usingMic: false)
        func sample(_ list: [MeetingInput], hint: MeetingInput? = nil) {
            let devices = inventory(list)
            active.updateChoices(devices, menu: .init(devices, selected: active.pin, suggested: hint))
        }
        active.pin = mic.pin
        active.audio = MeetingAudio()
        sample([mic, duplex])
        let selection = active.live!.selected!, proposed = active.live!.choices[1].id
        precondition(active.revision == 1 && active.choice(selection, revision: 1) == mic)
        active.proposal = .init(revision: 1, id: proposed, pin: duplex.pin)
        sample([mic, duplex])
        precondition(active.revision == 1 && active.proposal != nil)
        sample([mic, duplex], hint: duplex)
        precondition(active.revision == 2 && active.proposal == nil && active.choice(proposed, revision: 1) == nil)
        precondition(active.live?.selected == selection && active.pin == mic.pin)
        // The fast timer may already have discarded and closed the route before the HAL observation.
        active.rebuildRoute(now: 20, final: nil)
        precondition(active.audio == nil && active.recoverBy == 23)
        precondition(active.observeRoute(scope: [10], inventory: unplugged, now: 21) == .disconnected)
        active.paused = true
        active.pin = nil
        active.updateChoices(unplugged, menu: .init(unplugged, selected: active.pin, suggested: nil))
        precondition(active.live?.selected == nil && active.deviceFields?["selectedId"] is NSNull)
        sample([mic, duplex])
        precondition(active.paused && active.audio == nil && active.pin == nil && active.choice(selection, revision: active.revision) == nil)
        active.pin = mic.pin // explicit paused picker selection, not an automatic replug
        sample([mic, duplex])
        precondition(active.live?.selected != selection && active.live?.route == nil)
    }

    static func sleepAndActivity() {
        for sleeping in [false, true] {
            for (running, managing, desired) in [(false, false, MeetingActivity.none), (false, true, .observing), (true, true, .recording)] {
                precondition(MeetingActivity.desired(shuttingDown: false, sleeping: sleeping, running: running, managing: managing)
                    == (sleeping ? .none : desired))
                precondition(MeetingActivity.desired(shuttingDown: true, sleeping: sleeping, running: running, managing: managing) == .none)
            }
        }
        let now = ContinuousClock().now
        var sleep = MeetingSleep()
        precondition(!sleep.wake() && sleep.suspend(continuous: now, uptime: 20))
        precondition(!sleep.suspend(continuous: now.advanced(by: .seconds(1)), uptime: 21))
        precondition(!sleep.missedWake(continuous: now.advanced(by: .seconds(8)), uptime: 28))
        precondition(sleep.missedWake(continuous: now.advanced(by: .seconds(8)), uptime: 27))
        precondition(sleep.wake() && !sleep.wake() && !sleep.sleeping)

        let app = MeetingApp(identity: .init(pid: 42, birth: 1), bundle: "example.app", name: "App")
        let active = MeetingSession(app: app, destination: .init(id: "room", label: "Room"), manual: true, usingMic: false)
        let headset = MeetingInput(object: 2, uid: "headset", label: "Headset", transport: kAudioDeviceTransportTypeBluetooth)
        let missing = MeetingInputInventory(topology: .init(input: 1, output: 1, available: [1]), inputs: [],
                                            unresolvedUIDs: [], outputTransport: nil, directions: [:])
        let present = MeetingInputInventory(topology: .init(input: 1, output: 1, available: [1, 2]), inputs: [headset],
                                            unresolvedUIDs: [], outputTransport: nil, directions: [:])
        active.pin = headset.pin
        active.interruptedBySleep = true
        active.prepareWake(now: 40)
        precondition(active.observeRoute(scope: [10], inventory: missing, now: 40) == .reconnecting)
        active.rebuildRoute(now: 40, final: nil)
        active.prepareWake(now: 42)
        precondition(active.wakeUntil == 50 && active.recoverBy == 50)
        precondition(active.observeRoute(scope: [10], inventory: missing, now: 40.25) == .reconnecting)
        guard case .available(let returned, _) = active.observeRoute(scope: [10], inventory: present, now: 41) else {
            preconditionFailure("A headset that returns during the grace period must retain its pin")
        }
        precondition(returned.pin == active.pin && !returned.pin.mayOpen(approval: nil), "Wake requires native confirmation")
        // The same deadline also covers a headset that never reappears.
        precondition(active.observeRoute(scope: [10], inventory: missing, now: 49.99) == .reconnecting)
        precondition(active.observeRoute(scope: [10], inventory: missing, now: 50) == .disconnected)
        precondition(active.observeRoute(scope: [10], inventory: nil, now: 50) == .unavailable)
        active.clearRepair()
        active.rebuildRoute(now: 60, final: nil)
        active.prepareWake(now: 62)
        precondition(active.wakeUntil == nil && active.recoverBy == 63)
        active.clearRepair()
        active.paused = true
        active.interruptedBySleep = true
        active.prepareWake(now: 70)
        active.rebuildRoute(now: 75, final: nil)
        precondition(active.wakeUntil == nil && active.recoverBy == nil && active.paused)
    }

    static func meters() {
        var gate = MeetingStretcher()
        var mic = MeetingMeter(now: 0), remote = MeetingMeter(now: 0)
        func energy(_ sample: Int16, stamp: Int64) -> Int64 {
            precondition(gate.append(Array(repeating: sample, count: 320), atMs: stamp).isEmpty)
            return gate.takeEnergy()
        }
        let dither = energy(1, stamp: 0)
        precondition(energy(-1, stamp: 20) == dither)
        let quiet = energy(5, stamp: 40), signal = energy(6, stamp: 60)
        precondition(gate.takeEnergy() == 0)
        for now in 1...17 {
            precondition(!mic.take(energy: now.isMultiple(of: 2) ? dither : quiet, now: Double(now)).silent)
            precondition(!remote.take(energy: signal, now: Double(now)).silent)
        }
        precondition(!mic.hasSignal && remote.hasSignal)
        precondition(!mic.take(energy: 0, now: 17.99).silent && mic.take(energy: 0, now: 18).silent)
        precondition(!mic.take(energy: signal, now: 18.1).silent && mic.hasSignal)
        precondition(mic.take(energy: energy(.min, stamp: 90), now: 18.2).level == 1)
        precondition(mic.take(energy: 0, now: 18.3).level > 0 && mic.take(energy: 0, now: 18.41).level == 0)
        precondition(!mic.take(energy: 0, now: 38).silent, "Don't credit unobserved sample time")
        mic = MeetingMeter(now: 40)
        precondition(!mic.hasSignal && !mic.take(energy: 0, now: 40).silent)
        _ = gate.append(Array(repeating: Int16.max, count: 320), atMs: 110)
        _ = gate.append(Array(repeating: 0, count: 320), atMs: 900)
        precondition(gate.takeEnergy() == Int64(Int16.max) * Int64(Int16.max) * 320, "A gate cut must not erase meter energy")
    }

    @MainActor static func episodesAndScope() {
        var episode = MeetingEpisode()
        episode.update(input: true, now: 100)
        precondition(!episode.ready(now: 102.49))
        precondition(episode.ready(now: 102.5))
        episode.dismissed = true
        episode.update(input: false, now: 103)
        episode.update(input: true, now: 104)
        precondition(!episode.ready(now: 107))
        episode.update(input: false, now: 108)
        precondition(!episode.ended(now: 115.99) && episode.ended(now: 116))
        episode.update(input: true, now: 116)
        precondition(episode.ready(now: 118.5))
        let target = MeetingProcessID(pid: 40, birth: 100)
        let unrelated = MeetingProcessID(pid: 50, birth: 100)
        let reuse = MeetingProcessID(pid: 40, birth: 200)
        func node(_ pid: Int32, _ birth: UInt64) -> MeetingProcessID { .init(pid: pid, birth: birth) }
        let browser = MeetingApp(identity: target, bundle: "org.example.browser", name: "Browser")
        let otherInstance = MeetingApp(identity: unrelated, bundle: browser.bundle, name: browser.name)
        let snapshot = MeetingSnapshot(apps: [browser, otherInstance], streams: [
            .init(object: 10, lineage: [target], input: false),
            .init(object: 11, lineage: [node(41, 120), target], input: true),
            .init(object: 12, lineage: [unrelated], input: false),
            .init(object: 13, lineage: [node(51, 121), unrelated], input: false),
            .init(object: 14, lineage: [reuse], input: true),
        ])
        precondition(snapshot.scope(browser) == [10, 11] && snapshot.scope(otherInstance) == [12, 13])
        precondition(snapshot.micUsers == [target] && snapshot.usingMic(browser) == true && snapshot.usingMic(otherInstance) == false)
        precondition(snapshot.consentTrigger(for: browser, manual: false) == true)
        // A pending automatic consent must still see the same app using the mic when TCC returns.
        let listenOnly = MeetingSnapshot(apps: [browser, otherInstance], streams: [
            .init(object: 10, lineage: [target], input: false),
            .init(object: 12, lineage: [unrelated], input: true),
            .init(object: 14, lineage: [reuse], input: true),
        ])
        precondition(listenOnly.consentTrigger(for: browser, manual: false) == false)
        precondition(listenOnly.consentTrigger(for: browser, manual: true) == true && listenOnly.scope(browser) == [10])
        let unknown = MeetingSnapshot(apps: [browser], streams: nil)
        precondition(unknown.scope(browser) == nil && unknown.consentTrigger(for: browser, manual: false) == nil)
        precondition(MeetingSnapshot(apps: [browser], streams: []).scope(browser) == [])
    }

    @MainActor static func onlyWatcherAutoEndsWhenMuted() {
        let app = MeetingApp(identity: .init(pid: 42, birth: 100), bundle: "org.example.browser", name: "Browser")
        let id = app.identity
        let destination = MeetingDestination(id: "!test:example", label: "Test")
        func snapshot(input: Bool?) -> MeetingSnapshot {
            .init(apps: [app], streams: [.init(object: 10, lineage: [id], input: input)])
        }
        let speaking = snapshot(input: true), muted = snapshot(input: false)
        precondition(speaking.scope(app) == [10] && muted.scope(app) == [10]) // Playback remains scoped while muted.
        let watched = MeetingSession(app: app, destination: destination, manual: false, usingMic: speaking.usingMic(app) == true)
        let manual = MeetingSession(app: app, destination: destination, manual: true, usingMic: speaking.usingMic(app) == true)
        let start = ProcessInfo.processInfo.systemUptime
        var episodes = MeetingEpisodes()
        episodes.configure(.init(enabled: true, destinations: [destination]), idle: true)
        episodes.update(users: speaking.micUsers, now: start - 3)
        precondition(episodes[id].ready(now: start))
        episodes.suppress(id)
        for (offset, autoEnd) in [(1.0, false), (8.99, false), (9.0, true)] {
            let now = start + offset
            precondition(!watched.shouldAutoEnd(snapshot: snapshot(input: nil), now: now), "Unreadable input cannot auto-end")
            episodes.update(users: muted.micUsers, now: now)
            precondition(watched.shouldAutoEnd(snapshot: muted, now: now) == autoEnd)
            precondition(!manual.shouldAutoEnd(snapshot: muted, now: now), "Muting must not end manual capture")
        }
        episodes.finish(id, automatically: true)
        episodes.update(users: [], now: start + 9.25)
        episodes.update(users: [id], now: start + 9.5) // Next call, same process, well inside another 8s window.
        precondition(!episodes[id].ready(now: start + 11.99))
        precondition(episodes[id].ready(now: start + 12))
        episodes.finish(id, automatically: false)
        episodes.update(users: [id], now: start + 13)
        precondition(!episodes[id].ready(now: start + 15)) // Stop still suppresses the current call.
    }

    static func emptyScopeUsesAutoEndClock() {
        let app = MeetingApp(identity: .init(pid: 42, birth: 100), bundle: "org.example.call", name: "Example")
        let speaking = MeetingSnapshot(apps: [app], streams: [.init(object: 10, lineage: [app.identity], input: true)])
        let empty = MeetingSnapshot(apps: [app], streams: [])
        let unknown = MeetingSnapshot(apps: [app], streams: nil)
        let stable = MeetingDevices(input: 1, output: 2, available: [1, 2])
        let unreadable = MeetingDevices(input: 1, output: 2, available: nil)
        let changed = MeetingDevices(input: 1, output: 3, available: [1, 3])
        let mic = MeetingInput(object: 1, uid: "mic", label: "Mic", transport: kAudioDeviceTransportTypeUSB)

        func session(manual: Bool = false, devices: MeetingDevices = stable) -> MeetingSession {
            let active = MeetingSession(app: app, destination: .init(id: "!test:example", label: "Test"),
                                        manual: manual, usingMic: true)
            active.scope = speaking.scope(app)!
            active.devices = devices
            active.pin = mic.pin
            active.audio = MeetingAudio()
            active.clock.setRecording(true, now: 99)
            return active
        }
        func update(_ active: MeetingSession, _ snapshot: MeetingSnapshot, _ devices: MeetingDevices,
                    pinReadable: Bool = true, now: TimeInterval = 100) -> MeetingSession.RouteObservation {
            precondition(!active.shouldAutoEnd(snapshot: snapshot, now: now))
            let inventory = MeetingInputInventory(topology: devices, inputs: pinReadable ? [mic] : [],
                                                  unresolvedUIDs: pinReadable ? [] : [mic.uid], outputTransport: nil, directions: [:])
            let observation = active.observeRoute(scope: snapshot.scope(app), inventory: inventory, now: now)
            switch observation {
            case .waitingForScope:
                if active.audio != nil { active.rebuildRoute(now: now, waitingForScope: true, final: nil) }
            case .available, .reconnecting:
                if active.recoverBy == nil { active.rebuildRoute(now: now, final: nil) }
            case .disconnected, .unavailable: preconditionFailure("Unexpected route loss")
            }
            return observation
        }

        let auto = session()
        precondition(update(auto, empty, stable, pinReadable: false) == .waitingForScope)
        precondition(update(auto, empty, stable, now: 100.25) == .waitingForScope)
        precondition(update(auto, empty, stable, now: 107.99) == .waitingForScope)
        precondition(auto.recoverBy == nil, "Confirmed empty auto scope must not start device recovery")
        precondition(auto.audio == nil && auto.clock.elapsed(now: 107.99) == 1)
        precondition(auto.shouldAutoEnd(snapshot: empty, now: 108))

        let resumed = session()
        precondition(update(resumed, empty, stable) == .waitingForScope)
        precondition(update(resumed, speaking, stable, now: 104) == .available(mic, stable))
        precondition(resumed.recoverBy == 107 && !resumed.shouldAutoEnd(snapshot: speaking, now: 108))

        let alreadyRepairing = session()
        precondition(update(alreadyRepairing, unknown, stable) == .available(mic, stable))
        precondition(update(alreadyRepairing, empty, stable, now: 103) == .waitingForScope)
        precondition(alreadyRepairing.recoverBy == 103, "Waiting must not extend a real repair deadline")
        precondition(alreadyRepairing.observeRoute(scope: [], inventory: nil, now: 103) == .unavailable)

        let afterPause: [(MeetingSnapshot, TimeInterval?)] = [(empty, nil), (speaking, 104)]
        for (snapshot, deadline) in afterPause {
            let active = session()
            active.paused = true
            active.closeAudio(now: 100)
            precondition(!active.shouldAutoEnd(snapshot: snapshot, now: 100))
            active.paused = false
            _ = update(active, snapshot, stable, now: 101)
            precondition(active.recoverBy == deadline, "Resume must use the live scope, even when the route is unchanged")
        }

        for (active, snapshot, devices) in [(session(manual: true), empty, stable), (session(), unknown, stable),
                                            (session(), empty, changed), (session(devices: unreadable), empty, unreadable)] {
            _ = update(active, snapshot, devices)
            _ = update(active, empty, stable, now: 102)
            precondition(active.audio == nil && active.recoverBy == 103, "A fault must keep its original deadline")
        }
    }

    static func separateSpeechAndHardCap() {
        var mic = MeetingStretcher(), remote = MeetingStretcher()
        let speech = [Int16](repeating: 6_000, count: 320), silence = [Int16](repeating: 0, count: 320)
        var selfOutput: [MeetingStretch] = [], remoteOutput: [MeetingStretch] = []
        for i in 0..<1300 {
            selfOutput += mic.append(i >= 20 && i < 50 ? speech : silence, atMs: Int64(i * 20))
            remoteOutput += remote.append(speech, atMs: Int64(i * 20))
        }
        remoteOutput += remote.finish().map { [$0] } ?? []
        precondition(selfOutput.count == 1 && selfOutput[0].startedAtMs == 100)
        precondition(selfOutput[0].durationMs == 900)
        precondition(remoteOutput.map(\.durationMs) == [25_000, 1_000])
        let wav = remoteOutput[0].wav
        precondition(wav.count == 800_044 && String(decoding: wav.prefix(4), as: UTF8.self) == "RIFF")
        precondition(String(decoding: wav[8..<12], as: UTF8.self) == "WAVE")
        precondition(Array(wav[22..<28]) == [1, 0, 128, 62, 0, 0]) // mono, 16 kHz little endian

        var short = MeetingStretcher()
        let echo = [Int16](repeating: 4_000, count: 20 * 320)
        _ = short.append(echo, atMs: 0) { pcm, _ in (pcm, .echoCandidate) }
        precondition(!short.hasPendingSpeech && short.takeEnergy() == 320 * 4_000 * 4_000, "Acquisition echo alone is not local speech")
        _ = short.append(speech, atMs: 400)
        _ = short.takeEnergy()
        precondition(!short.hasPendingSpeech, "Only the most recent 300 ms count as preroll")
        _ = short.append(Array(echo.prefix(320)), atMs: 420) { pcm, _ in (pcm, .echoCandidate) }
        _ = short.takeEnergy()
        _ = short.append(Array(echo.prefix(4 * 320)), atMs: 440) { pcm, _ in (pcm, .suppress) }
        precondition(short.hasPendingSpeech && short.takeEnergy() == 0)
        let expected = Array(echo.prefix(15 * 320)) + speech + echo.prefix(320) + [Int16](repeating: 0, count: 3 * 320)
        precondition(short.finish()?.samples == expected, "Retain real context up to 400 ms, zeroing suppressed frames only")
    }

    private static func speech(_ count: Int, seed: UInt64 = 173) -> [Int16] {
        var state = seed, smooth = 0
        return (0..<count).map { i in
            state = state &* 6364136223846793005 &+ 1
            smooth = (3 * smooth + Int(Int16(bitPattern: UInt16(truncatingIfNeeded: state >> 48)))) / 4
            return Int16(smooth * (3 + (i / 907) % 4) / 5)
        }
    }

    static func bleedVetoes() {
        let size = MeetingStretcher.frameSize, lag = 937, epoch = 50.0
        let zeros = [Int16](repeating: 0, count: size)
        func time(_ i: Int) -> Double { epoch + Double(i * size) / 16_000 }
        let reference = speech(size * 48)
        var tonal = reference, overloaded = reference, repeated = reference
        // A tone starts just after lock acquisition, at the delayed reference window.
        let onset = 24 * size - lag
        overloaded[onset + 42] = 32_050
        repeated.replaceSubrange(onset - 4 * size..<onset - 3 * size, with: reference[onset..<onset + size])
        for i in onset..<onset + size * 8 { tonal[i] = Int16(12_000 * sin(Double(i) * 2 * .pi / 32)) }
        func echo(_ i: Int, _ delay: Int = lag, signal: [Int16]? = nil) -> [Int16] {
            (signal ?? reference)[(i * size - delay)..<((i + 1) * size - delay)].map { $0 / 2 }
        }
        func locked(_ delay: Int = lag, signal: [Int16]? = nil) -> MeetingBleedGate {
            let gate = MeetingBleedGate()
            gate.setRoute(1, confirmedAt: epoch)
            gate.reference(signal ?? reference, at: epoch)
            for i in 20..<24 {
                precondition(gate.classify(echo(i, delay, signal: signal), at: time(i)) == (i == 23 ? .suppress : .echoCandidate), "lag \(delay), frame \(i)")
            }
            return gate
        }
        _ = locked(0)
        _ = locked(4_000)
        precondition(locked(signal: tonal).classify(echo(24, signal: tonal), at: time(24)) == .pass, "Tone after lock")
        precondition(locked(signal: repeated).classify(echo(24), at: time(24)) == .pass, "A distant secondary peak also breaks lock")
        precondition(locked(signal: overloaded).classify(echo(24, signal: overloaded), at: time(24)) == .pass, "Overloaded reference")
        precondition(locked().classify(echo(34), at: time(34)) == .echoCandidate, "Mic gap cannot reuse a lock")
        let clipped = echo(24).map { $0 > 0 ? Int16.max : Int16.min }
        let mixed = zip(echo(24), speech(size, seed: 419)).map { $0 + $1 / 50 }
        precondition(locked().classify(mixed, at: time(24)) == .pass, "Quiet residual must bypass immediately")
        for (pcm, stamp) in [(zeros, time(24)), (speech(size, seed: 5), time(24)),
                             (clipped, time(24)), (echo(24).map { $0 * 2 }, time(24)), (echo(24).map { -$0 }, time(24)),
                             (echo(24), nil), (echo(24), .nan), (echo(24), .infinity), (echo(24), 0)] {
            precondition(locked().classify(pcm, at: stamp) == .pass)
        }
        let mismatch = locked()
        precondition(mismatch.classify(zeros, at: time(24)) == .pass)
        precondition(mismatch.classify(echo(25), at: time(25)) == .echoCandidate, "Mic-only silence must lose the lock")
        var paused = reference
        for i in onset..<onset + size { paused[i] = paused[i] < 0 ? -110 : 110 }
        let pauseLock = locked(signal: paused)
        precondition(pauseLock.classify(echo(24, signal: paused), at: time(24)) == .pass, "A quiet aligned frame must pass")
        precondition(pauseLock.classify(echo(25, signal: paused), at: time(25)) == .suppress)
        let changedGain = locked(signal: paused)
        _ = changedGain.classify(echo(24, signal: paused), at: time(24))
        precondition(changedGain.classify(echo(25, signal: paused).map { $0 * 2 }, at: time(25)) == .pass,
                     "Renew the match checks after a quiet pause")
        let late = MeetingBleedGate()
        late.setRoute(1, confirmedAt: epoch)
        late.reference(Array(reference[..<onset]), at: epoch)
        for i in 20..<24 { precondition(late.classify(echo(i), at: time(i)) == (i == 23 ? .suppress : .echoCandidate)) }
        precondition(late.classify(echo(24), at: time(24)) == .pass, "Do not wait for the missing delayed window")
        let gap = locked()
        gap.reference(reference, at: epoch + 5)
        precondition(gap.classify(echo(24), at: time(24)) == .pass, "Missing old reference must pass immediately")
        gap.reference(reference, at: nil)
        precondition(gap.classify(echo(24), at: time(24) + 5) == .pass, "Missing remote host time invalidates the ring")

        let tone = MeetingBleedGate()
        tone.setRoute(1, confirmedAt: epoch)
        tone.reference(tonal, at: epoch)
        for i in 24..<31 { precondition(tone.classify(echo(i, signal: tonal), at: time(i)) == .pass, "Ambiguous tonal peaks must not acquire") }
        for delay in [-319, 4_039] {
            let gate = MeetingBleedGate()
            gate.setRoute(1, confirmedAt: epoch)
            gate.reference(reference, at: epoch)
            for i in 16..<22 { precondition(gate.classify(echo(i, delay), at: time(i)) == .pass, "Out-of-range lag") }
        }
    }

    private static func pushPCM(_ lane: MeetingSource, _ format: AVAudioFormat, _ samples: ArraySlice<Int16>,
                                at index: Int, since host: UInt64) {
        var i = 0
        while i < samples.count {
            let n = min(samples.count - i, i.isMultiple(of: 2) ? 223 : 617)
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(n))!
            buffer.frameLength = AVAudioFrameCount(n)
            for j in 0..<n { buffer.int16ChannelData![0][j] = samples[samples.startIndex + i + j] }
            lane.inbox.push(buffer.audioBufferList, hostTime: host + AVAudioTime.hostTime(forSeconds: Double(index + i) / 16_000))
            i += n
        }
    }

    static func bleedDrain() throws {
        let size = 320, start = 20 * size, end = 115 * size, lag = 937
        let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!
        let reference = speech(end + size)
        let echo = reference[(start - lag)..<(end - lag)].map { $0 / 2 }
        let local = speech(echo.count, seed: 534)
        var mixed = echo
        for i in mixed.indices {
            if i < 20 * size || (75 * size)..<(80 * size) ~= i || i >= 94 * size { mixed[i] = local[i] }
            // Under 328 RMS, on top of loud correlated playback. This must pass bit-identically.
            if (50 * size)..<(51 * size) ~= i { mixed[i] += local[i] / 48 }
        }
        let builtIn = kAudioDeviceTransportTypeBuiltIn, speaker: UInt32 = 0x6973706b, headphones: UInt32 = 0x6864706e
        func route(_ transport: UInt32?, _ sources: [UInt32]?, _ streams: Int? = 1) -> AudioObjectID? {
            MeetingSpeakerRoute.isLoudspeaker(transport: transport, sources: sources, streamCount: streams) ? 42 : nil
        }
        precondition(route(builtIn, [speaker]) == 42)
        precondition(route(builtIn, [speaker, headphones]) == nil && route(builtIn, [speaker], 2) == nil)
        for transport in [kAudioDeviceTransportTypeBluetooth, kAudioDeviceTransportTypeBluetoothLE,
                          kAudioDeviceTransportTypeAirPlay, kAudioDeviceTransportTypeAggregate,
                          kAudioDeviceTransportTypeVirtual, kAudioDeviceTransportTypeUSB] {
            precondition(route(transport, [speaker]) == nil)
        }
        let host = mach_absolute_time() - AVAudioTime.hostTime(forSeconds: 3)
        let expectedWall = Int64((Date().timeIntervalSince1970 -
            AVAudioTime.seconds(forHostTime: mach_absolute_time() - host)) * 1000)
        func run(_ selfPCM: [Int16], enabled: Bool, switchRoutes: Bool = false) throws -> [String: MeetingStretch] {
            let mic = try MeetingSource(format), remote = try MeetingSource(format)
            mic.beginMeter(now: 0); remote.beginMeter(now: 0)
            var outputRoute = route(builtIn, [speaker]), result = [String: MeetingStretch](), worst = 0.0
            var now = AVAudioTime.seconds(forHostTime: host)
            let audio = MeetingAudio(mic: mic, remote: remote, bleedEnabled: enabled,
                                     speakerOutput: { outputRoute }, monotonicNow: { now })
            func emit(_ source: String, _ stretch: MeetingStretch) {
                precondition(result.updateValue(stretch, forKey: source) == nil)
            }
            try audio.drain(emit) // Confirm the initial route before queuing samples.
            pushPCM(remote, format, reference[..<start], at: 0, since: host)
            for i in stride(from: start, to: end, by: size * 5) {
                let frame = (i - start) / size
                if switchRoutes {
                    switch frame {
                    case 30: outputRoute = route(builtIn, [headphones]) // Same device ID, different data source.
                    case 35: outputRoute = route(kAudioDeviceTransportTypeBluetooth, [speaker])
                    case 40: outputRoute = route(builtIn, nil)
                    case 45: outputRoute = route(builtIn, [speaker])
                    default: break
                    }
                }
                // Mic arrives first.
                pushPCM(mic, format, selfPCM[i - start..<i - start + size * 5], at: i, since: host)
                pushPCM(remote, format, reference[i..<i + size * 5], at: i, since: host)
                now = AVAudioTime.seconds(forHostTime: host) + Double(i + size * 5) / 16_000
                if i + size * 5 == end { break } // Final authorized drain must also order the lanes correctly.
                let before = ProcessInfo.processInfo.systemUptime
                try audio.drain(emit)
                worst = max(worst, (ProcessInfo.processInfo.systemUptime - before) * 1000)
                let meters = audio.takeMeters(now: Double(frame) / 50)
                precondition(audio.remoteHasSignal && meters.remote.level > 0)
                if enabled && frame == 65 { precondition(meters.mic.level == 0, "Meter must use post-gate PCM") }
            }
            _ = audio.close(final: emit)
            if enabled { print(String(format: "Meeting bleed (5 frames per drain): worst %.3f ms", worst)) }
            return result
        }
        let gated = try run(echo, enabled: true), bypass = try run(echo, enabled: false)
        precondition(gated["self"] == nil && bypass["self"]?.samples == echo)
        precondition(gated["remote"]!.wav == bypass["remote"]!.wav)
        // Separate runs project the same host time onto Date independently (integer ms rounding).
        precondition(abs(gated["remote"]!.startedAtMs - expectedWall) <= 2)
        precondition(abs(gated["remote"]!.startedAtMs - bypass["remote"]!.startedAtMs) <= 1)
        let toggled = try run(mixed, enabled: true, switchRoutes: true)["self"]!
        precondition(toggled.samples.count == mixed.count, "Suppression cannot shorten an active stretch")
        precondition(toggled.samples[..<(20 * size)] == mixed[..<(20 * size)])
        for frame in [25, 60, 70, 93] {
            precondition(toggled.samples[frame * size..<(frame + 1) * size].allSatisfy { $0 == 0 })
        }
        for frame in [30, 35, 40, 45, 50, 94] {
            let range = frame * size..<(frame + 1) * size
            precondition(toggled.samples[range] == mixed[range], "Frame \(frame) must pass unchanged")
        }
    }

    static func bleedPausesAndInterjections() throws {
        let size = MeetingStretcher.frameSize, lag = 937, start = 20 * size
        let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!
        let host = mach_absolute_time() - AVAudioTime.hostTime(forSeconds: 10)
        let epoch = AVAudioTime.seconds(forHostTime: host)
        func run(_ reference: [Int16], enabled: Bool = true,
                 mix: (Int, Int16) -> Int16) throws -> (drained: [MeetingStretch], stopped: [MeetingStretch]) {
            let mic = try MeetingSource(format), remote = try MeetingSource(format)
            let audio = MeetingAudio(mic: mic, remote: remote, bleedEnabled: enabled,
                                     speakerOutput: { 42 }, monotonicNow: { epoch })
            var drained = [MeetingStretch](), stopped = [MeetingStretch]()
            try audio.drain { _, _ in preconditionFailure("No PCM queued yet") }
            pushPCM(remote, format, reference[..<start], at: 0, since: host)
            for i in stride(from: start, to: reference.count, by: 5 * size) {
                let end = min(i + 5 * size, reference.count)
                let pcm = (i..<end).map { mix($0, reference[$0 - lag] / 2) }
                pushPCM(mic, format, pcm[...], at: i, since: host)
                pushPCM(remote, format, reference[i..<end], at: i, since: host)
                try audio.drain { if $0 == "self" { drained.append($1) } }
            }
            _ = audio.close { if $0 == "self" { stopped.append($1) } }
            return (drained, stopped)
        }

        for pauseFrames in [6, 30] {
            let strideFrames = 10 + pauseFrames
            let end = start + 8 * strideFrames * size
            let silence = [Int16](repeating: 0, count: pauseFrames * size)
            let quietPCM = speech(silence.count).map { $0 < 0 ? Int16(-110) : 110 }
            for pausePCM in [silence, quietPCM] {
                var bursts = speech(end)
                for i in 0..<8 {
                    let pause = start + (i * strideFrames + 10) * size - lag
                    bursts.replaceSubrange(pause..<pause + pausePCM.count, with: pausePCM)
                }
                let stopped = try run(bursts) { _, echo in echo }
                bursts.append(contentsOf: repeatElement(0, count: 80 * size))
                let drained = try run(bursts) { _, echo in echo }
                precondition(stopped.drained.isEmpty && stopped.stopped.isEmpty && drained.drained.isEmpty && drained.stopped.isEmpty,
                             "\(pauseFrames * 20) ms pauses must not accumulate acquisition echo")
            }
        }

        // A second delayed reflection raises the residual without introducing a local voice.
        for (rms, frames) in [(250.0, 50), (700.0, 10)] {
            let end = start + frames * size
            let reference = speech(end + 80 * size)
            let reflected = stride(from: start, to: end, by: size).flatMap { offset -> [Int16] in
                let frame = (offset..<offset + size).map { i in
                    Double(reference[i - lag]) + 0.4 * Double(reference[i - lag - 53])
                }
                let level = sqrt(frame.reduce(0) { $0 + $1 * $1 } / Double(size))
                return frame.map { Int16($0 * rms / level) }
            }
            for enabled in [false, true] {
                let output = try run(reference, enabled: enabled) { i, _ in i < end ? reflected[i - start] : 0 }
                precondition(output.drained.isEmpty && output.stopped.isEmpty,
                             "Do not admit \(frames * 20) ms of reflected echo at \(rms) RMS (gate: \(enabled))")
            }
        }

        // Interrupt at the start of playback (before lock), or after established echo with no open self stretch.
        for (startsPlayback, voiceDominates) in [(true, false), (true, true), (false, false), (false, true)] {
            let onset = start + (startsPlayback ? 15 : 95) * size, end = onset + 10 * size
            let voice = speech(end - onset, seed: 419)
            let local = voiceDominates ? voice : voice.map { $0 / 30 }
            var reference = speech(end + 85 * size).map { voiceDominates ? $0 / 4 : $0 }
            if startsPlayback {
                reference.replaceSubrange(0..<(onset - lag), with: repeatElement(0, count: onset - lag))
            }
            let mixed = (onset..<end).map { reference[$0 - lag] / 2 + local[$0 - onset] }
            for stopImmediately in [true, false] {
                // Queue clean echo after the interruption for both Stop and a normal silence cut.
                let limit = stopImmediately && startsPlayback ? end + 10 * size : (stopImmediately ? end : reference.count)
                let output = try run(Array(reference.prefix(limit))) { i, echo in
                    (onset..<end).contains(i) ? mixed[i - onset] : echo
                }
                precondition((stopImmediately ? output.drained : output.stopped).isEmpty)
                let stretches = stopImmediately ? output.stopped : output.drained
                precondition(stretches.count == 1,
                             "Emit a 200 ms interruption (unlocked: \(startsPlayback), local-dominant: \(voiceDominates))")
                let pcm = stretches[0].samples, preroll = 15 * size
                precondition(stretches[0].durationMs >= 400 && pcm.prefix(preroll).allSatisfy { $0 == 0 })
                precondition(Array(pcm[preroll..<preroll + mixed.count]) == mixed, "Interruption PCM must be bit-identical")
            }
        }
    }

    static func bleedRouteActivation() throws {
        let size = MeetingStretcher.frameSize, lag = 137, transition = 45 * size, start = 20 * size
        let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!
        let host = mach_absolute_time() - AVAudioTime.hostTime(forSeconds: 3)
        let reference = speech(transition + 10 * size)
        var echo = reference[(start - lag)..<(reference.count - lag)].map { $0 / 2 }
        // End with local speech so Stop keeps the preceding (zeroed) echo inside the stretch.
        echo.replaceSubrange(echo.count - size..<echo.count, with: speech(size, seed: 419))
        for stopOnChange in [false, true] {
            let mic = try MeetingSource(format), remote = try MeetingSource(format)
            var output: AudioObjectID?, now = AVAudioTime.seconds(forHostTime: host), samples: [Int16]?
            let audio = MeetingAudio(mic: mic, remote: remote, speakerOutput: { output }, monotonicNow: { now })
            func emit(_ lane: String, _ stretch: MeetingStretch) {
                if lane == "self" { precondition(samples == nil); samples = stretch.samples }
            }
            func push(_ from: Int, _ to: Int) {
                pushPCM(mic, format, echo[(from - start)..<(to - start)], at: from, since: host)
                pushPCM(remote, format, reference[from..<to], at: from, since: host)
            }
            pushPCM(remote, format, reference[..<start], at: 0, since: host)
            push(start, transition - 5 * size)
            try audio.drain(emit)
            push(transition - 5 * size, transition)
            output = 42 // Headphones unplugged after both inboxes filled, but before drain or Stop.
            now = AVAudioTime.seconds(forHostTime: host + AVAudioTime.hostTime(forSeconds: Double(transition) / 16_000))
            if !stopOnChange {
                try audio.drain(emit)
                push(transition, reference.count)
            }
            _ = audio.close(final: emit)
            let queued = transition - start
            precondition(samples?.prefix(queued) == echo.prefix(queued), "Never suppress pre-confirmation mic PCM")
            if !stopOnChange {
                // The first post-confirmation mic frame still needs pre-confirmation reference,
                // so it cannot be the first of the four consecutive matches needed to suppress.
                let firstFour = queued + 4 * size, reacquired = queued + 8 * size
                precondition(samples?.prefix(firstFour) == echo.prefix(firstFour))
                precondition(samples![reacquired..<reacquired + size].allSatisfy { $0 == 0 },
                             "Reacquire only from post-confirmation mic and reference samples")
            }
        }
    }

    static func bleedConverterClock() throws {
        let format = AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 1)!
        let source = try MeetingSource(format)
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4_410)!
        buffer.frameLength = 4_410
        for i in 0..<4_410 { buffer.floatChannelData![0][i] = 0.125 }
        let start = AVAudioTime.hostTime(forSeconds: 50), epoch = AVAudioTime.seconds(forHostTime: start)
        var converted = 0, assembled = 0, finishing = false, tail = 0
        source.observePCM = { pcm, time in
            precondition(abs(time! - epoch - Double(converted) / 16_000) < 1e-6)
            converted += pcm.count
            if finishing { tail += pcm.count }
        }
        source.preprocess = { pcm, time in
            precondition(abs(time! - epoch - Double(assembled) / 16_000) < 1e-6)
            assembled += pcm.count
            return (pcm, .pass)
        }
        for i in 0..<10 {
            source.inbox.push(buffer.audioBufferList, hostTime: start + AVAudioTime.hostTime(forSeconds: Double(i) / 10))
            try source.drain { _ in preconditionFailure("Speech still pending") }
        }
        finishing = true
        let audio = MeetingAudio(mic: source, bleedEnabled: false)
        _ = audio.close { _, stretch in precondition(stretch.samples.count == assembled) }
        precondition(tail > 0 && assembled == converted / 320 * 320, "Flush the converter tail on its sample clock")

        var stretcher = MeetingStretcher(), frameTimes = [Double?]()
        let probe: MeetingStretcher.Preprocess = { frameTimes.append($1); return ($0, .pass) }
        let half = [Int16](repeating: 2000, count: 160)
        for (i, stamp) in [epoch, nil, epoch + 0.02, epoch + 0.03 + 1 / 16_000, epoch + 0.04, epoch + 0.05].enumerated() {
            _ = stretcher.append(half, atMs: Int64(i * 10), hostTimeSec: stamp, preprocess: probe)
        }
        precondition(frameTimes == [nil, nil, epoch + 0.04], "A partial frame must not bridge a missing stamp or one-sample gap")
    }

    // Synthetic RAM-only PCM buffers. No engine, device, tap, watcher or permission API is instantiated.
    static func sealedInboxesDropLateCallbacks() {
        let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 320)!
        buffer.frameLength = 320
        let channel = buffer.floatChannelData![0]
        for index in 0..<320 { channel[index] = 0.125 }
        let inbox = MeetingAudioInbox(format)
        for _ in 0..<101 { inbox.push(buffer.audioBufferList, hostTime: 0) }
        precondition(inbox.take().count == 100) // at most two seconds of queued PCM
        inbox.push(buffer.audioBufferList, hostTime: 0)
        inbox.seal(discard: true)
        inbox.push(buffer.audioBufferList, hostTime: 0)
        precondition(inbox.take().isEmpty)
        let finishing = MeetingAudioInbox(format)
        finishing.push(buffer.audioBufferList, hostTime: 0)
        finishing.seal(discard: false)
        finishing.push(buffer.audioBufferList, hostTime: 0)
        let final = finishing.take()
        withExtendedLifetime(final) { // The PCM buffer owns the channel pointer, also in optimized builds.
            precondition(final.count == 1 && final[0].hostTimeSec == nil && final[0].pcm.floatChannelData?[0][0] == 0.125)
        }
    }

    static func routeRebuildFlushesAuthorizedAudio() throws {
        let app = MeetingApp(identity: .init(pid: 42, birth: 100), bundle: "org.example.call", name: "Example")
        let active = MeetingSession(app: app, destination: .init(id: "!test:example", label: "Test"),
                                    manual: true, usingMic: false)
        let input = MeetingInput(object: 1, uid: "mic", label: "Mic", transport: kAudioDeviceTransportTypeUSB)
        let devices = MeetingDevices(input: 1, output: 2, available: [1, 2])
        let restored = MeetingInputInventory(topology: devices, inputs: [input], unresolvedUIDs: [],
                                             outputTransport: nil, directions: [:])
        active.pin = input.pin
        let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
        func pcm(_ level: Float) -> AVAudioPCMBuffer {
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 3_840)!
            buffer.frameLength = 3_840 // 240ms, less than the minimum speech stretch on its own.
            for i in 0..<3_840 { buffer.floatChannelData![0][i] = level }
            return buffer
        }
        let selfPCM = pcm(0.125), remotePCM = pcm(0.25)
        let second = mach_absolute_time() - AVAudioTime.hostTime(forSeconds: 0.24)
        let first = second - AVAudioTime.hostTime(forSeconds: 0.24)
        for (paused, permitted) in [(false, true), (true, true), (false, false)] {
            active.clearRepair()
            active.discardedDuringRepair = false
            active.paused = paused
            let mic = try MeetingSource(format), remote = try MeetingSource(format)
            let audio = MeetingAudio(mic: mic, remote: remote)
            active.audio = audio
            mic.inbox.push(selfPCM.audioBufferList, hostTime: first)
            remote.inbox.push(remotePCM.audioBufferList, hostTime: first)
            try audio.drain { _, _ in preconditionFailure("Speech should still be pending") }
            mic.inbox.push(selfPCM.audioBufferList, hostTime: second)
            remote.inbox.push(remotePCM.audioBufferList, hostTime: second)
            try audio.drain { _, _ in preconditionFailure("Speech should still be pending") }
            precondition(mic.hasPendingSpeech && remote.hasPendingSpeech)

            var output: [String: MeetingStretch] = [:]
            precondition(active.observeRoute(scope: [10], inventory: nil, now: 200) == .reconnecting)
            active.rebuildRoute(now: 200, final: permitted ? { source, stretch in
                precondition(output.updateValue(stretch, forKey: source) == nil)
            } : nil)
            precondition(active.audio == nil)
            precondition(active.recoverBy == (paused ? nil : 203))
            if permitted && !paused {
                precondition(output.count == 2 && output["self"]?.durationMs == 480 && output["remote"]?.durationMs == 480)
                precondition(output["self"]!.samples.max()! < output["remote"]!.samples.max()!)
                precondition(!active.discardedDuringRepair)
                precondition(active.observeRoute(scope: [10], inventory: restored, now: 200.25) == .available(input, devices))
            } else {
                precondition(output.isEmpty && active.discardedDuringRepair)
            }
            mic.inbox.push(selfPCM.audioBufferList, hostTime: second)
            remote.inbox.push(remotePCM.audioBufferList, hostTime: second)
            precondition(mic.inbox.take().isEmpty && remote.inbox.take().isEmpty)
        }
    }

    static func pauseDiscardsWithoutEmitting() throws {
        let active = MeetingSession(app: .init(identity: .init(pid: 42, birth: 100), bundle: "org.example.call", name: "Example"),
                                    destination: .init(id: "!test:example", label: "Test"), manual: true, usingMic: false)
        let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
        func pcm(_ level: Float) -> AVAudioPCMBuffer {
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 3_840)!
            buffer.frameLength = 3_840
            for i in 0..<3_840 { buffer.floatChannelData![0][i] = level }
            return buffer
        }
        let voiced = pcm(0.125), silent = pcm(0)
        let last = mach_absolute_time()
        let stamps = [last - AVAudioTime.hostTime(forSeconds: 0.24), last]
        for (local, other, count, expected) in [(voiced, silent, 2, true), (silent, voiced, 2, true),
                                                (silent, silent, 2, false), (voiced, silent, 1, false)] {
            let mic = try MeetingSource(format), remote = try MeetingSource(format)
            let audio = MeetingAudio(mic: mic, remote: remote)
            active.paused = false
            active.audio = audio
            for stamp in stamps.prefix(count) {
                mic.inbox.push(local.audioBufferList, hostTime: stamp)
                remote.inbox.push(other.audioBufferList, hostTime: stamp)
                try audio.drain { _, _ in preconditionFailure("Not enough quiet to emit a stretch") }
            }
            active.paused = true
            let discardedSpeech = active.closeAudio { _, _ in preconditionFailure("Pause must never emit audio") }
            precondition(discardedSpeech == expected, "Report only speech long enough for Stop")
            precondition(active.audio == nil)
            let afterStop = active.closeAudio { _, _ in preconditionFailure("Stop while paused must never emit audio") }
            precondition(!afterStop)
        }
    }

    static func stopFlushesConverterTail() throws {
        for rate in [44_100, 48_000] {
            let format = AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: 1)!
            let mic = try MeetingSource(format)
            let audio = MeetingAudio(mic: mic)
            let frames = rate / 10
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames))!
            buffer.frameLength = AVAudioFrameCount(frames)
            for i in 0..<frames { buffer.floatChannelData![0][i] = 0.125 }
            let first = mach_absolute_time() - AVAudioTime.hostTime(forSeconds: 2)
            for i in 0..<10 {
                mic.inbox.push(buffer.audioBufferList, hostTime: first + AVAudioTime.hostTime(forSeconds: Double(i) / 10))
                try audio.drain { _, _ in preconditionFailure("Speech should still be pending") }
            }

            // The inbox is empty. Only the converter can still be holding the end of the speech.
            var durations = [Int]()
            _ = audio.close { _, stretch in durations.append(stretch.durationMs) }
            precondition(durations == [1_000] || durations == [980], "\(rate) Hz Stop lost converter tail: \(durations)")
        }
    }
}
