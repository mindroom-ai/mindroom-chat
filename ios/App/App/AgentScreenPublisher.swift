#if os(iOS) && !targetEnvironment(macCatalyst) && canImport(LiveKit)
import AVFoundation
import Capacitor
import Combine
import LiveKit
import ReplayKit
import UIKit
import WebKit

private final class AgentVideoProcessor: NSObject, VideoProcessor, @unchecked Sendable {
    let gate = AgentScreenFrameGate<VideoFrame>(lease: 15, now: {
        let elapsed = AgentVideoProcessor.origin.duration(to: .now).components
        return Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
    })
    private static let origin = ContinuousClock.now
    let bootstrap: Int64?

    init(appOnly: Bool) {
        bootstrap = appOnly ? VideoCapturer.createTimeStampNs() : nil
    }

    func process(frame: VideoFrame) -> VideoFrame? {
        // Only the generated app-track bootstrap can set dimensions before Ready.
        gate.accept(frame, bootstrap: frame.timeStampNs == bootstrap) { source in
            guard let pixels = (source.buffer as? CVPixelVideoBuffer)?.pixelBuffer,
                  let fitted = AgentScreenFrameFitter.fit(pixels) else { return nil }
            if fitted === pixels { return source }
            return VideoFrame(dimensions: Dimensions(width: Int32(CVPixelBufferGetWidth(fitted)),
                height: Int32(CVPixelBufferGetHeight(fitted))), rotation: source.rotation,
                timeStampNs: source.timeStampNs, rtpTimestamp: source.rtpTimestamp,
                buffer: CVPixelVideoBuffer(pixelBuffer: fitted))
        }
    }
}

/// One ephemeral SFU participant. Voice, Matrix membership and permission to renew are in WKWebView.
@MainActor
final class AgentScreenPublisher: NSObject {
    struct Configuration {
        let id: String
        let identity: String
        let parent: String
        let agent: String
        let wholeScreen: Bool
        let strings: SheetStrings
        let url: String
        let token: String
        let key: (data: Data, index: Int32)?

        init?(_ call: CAPPluginCall) {
            guard let id = call.getString("shareId"), UUID(uuidString: id)?.uuidString.lowercased() == id,
                  id[id.index(id.startIndex, offsetBy: 14)] == "4",
                  "89ab".contains(id[id.index(id.startIndex, offsetBy: 19)]),
                  let identity = call.getString("identity"), let parent = call.getString("parentIdentity"),
                  let agent = call.getString("agentIdentity"), parent != agent, !parent.isEmpty, !agent.isEmpty,
                  identity == "\(parent)-ios-\(id)",
                  let source = call.getString("source"), source == "ios_app" || source == "ios_screen",
                  let url = MindRoomScreenSharePlugin.nonEmpty(call.getString("url")),
                  let token = MindRoomScreenSharePlugin.nonEmpty(call.getString("token")),
                  let encrypted = call.getBool("encrypted") else { return nil }
            let key = MindRoomScreenSharePlugin.decodeKey(call)
            guard encrypted ? (key?.data.count == 32 && key?.index == 0) :
                (call.getString("keyBase64") == nil && call.getInt("keyIndex") == nil) else { return nil }
            self.id = id
            self.identity = identity
            self.parent = parent
            self.agent = agent
            wholeScreen = source == "ios_screen"
            strings = SheetStrings(call)
            self.url = url
            self.token = token
            self.key = key
        }
    }

    private struct Publication {
        let track: LocalVideoTrack
        let sid: String
        let agentSID: String
    }

    private enum Phase {
        case idle
        case picker(Configuration, BroadcastPickerSheetController)
        case publishing
        case published(Publication)
        case awaitingSource(Publication, CAPPluginCall)
        case admitting(Publication, CAPPluginCall)
        case admitted(Publication)
        case closed

        var publication: Publication? {
            switch self {
            case .published(let publication), .awaitingSource(let publication, _),
                 .admitting(let publication, _), .admitted(let publication): publication
            default: nil
            }
        }
    }

    let id: String
    private let parent: String
    private let agent: String
    private let wholeScreen: Bool
    private let encrypted: Bool
    private let preparePicker: @MainActor () -> Bool
    private let notify: @MainActor (String, String) -> Void
    private let released: @MainActor () -> Void
    private weak var presenter: UIViewController?
    private var startCall: CAPPluginCall?
    private var phase = Phase.idle
    private var room: Room?
    private var work: Task<Void, Never>?
    private var capture: Task<Bool, Never>?
    private var watchdog: Task<Void, Never>?
    private var releaseTask: Task<Void, Never>?
    private var lifecycle: AgentScreenLifecycle?
    private nonisolated let processor: AgentVideoProcessor
    private static var processorAssociation: UInt8 = 0

    init(_ config: Configuration, webView: WKWebView, presenter: UIViewController, start: CAPPluginCall,
         preparePicker: @escaping @MainActor () -> Bool,
         notify: @escaping @MainActor (String, String) -> Void,
         released: @escaping @MainActor () -> Void) {
        id = config.id
        parent = config.parent
        agent = config.agent
        wholeScreen = config.wholeScreen
        encrypted = config.key != nil
        processor = AgentVideoProcessor(appOnly: !config.wholeScreen)
        self.presenter = presenter
        self.preparePicker = preparePicker
        self.notify = notify
        self.released = released
        startCall = start
        super.init()
        lifecycle = AgentScreenLifecycle(webView: webView,
            replacementEvents: [.capacitorWebViewNavigationStarted, .capacitorWebViewTerminated],
            wholeScreen: config.wholeScreen) { [weak self] reason in self?.lost(reason) }
    }

    func start(_ config: Configuration) {
        guard case .idle = phase, usable, UIApplication.shared.applicationState != .background else {
            return stop("unavailable")
        }
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(backgrounded), name: UIApplication.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(interrupted), name: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil)
        center.addObserver(self, selector: #selector(audioInterrupted), name: AVAudioSession.interruptionNotification, object: nil)
        let pickerDeadline = ContinuousClock.now + .seconds(60)
        watchdog = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                guard !Task.isCancelled, let self else { return }
                guard self.healthy, self.phase.publication != nil || .now < pickerDeadline else {
                    return self.stop("authorization_lost")
                }
                self.admitFirstSource()
                if case .admitted(let publication) = self.phase { self.repeatStationaryFrame(publication.track) }
            }
        }
        if wholeScreen { showPicker(config) }
        else { connectAndPublish(config) }
    }

    private var usable: Bool { processor.gate.valid }
    private var sourceVisible: Bool {
        wholeScreen ? BroadcastManager.shared.isBroadcasting : UIApplication.shared.applicationState != .background
    }
    private var sourceRunning: Bool { wholeScreen || RPScreenRecorder.shared().isRecording }

    private var audienceAgentSID: String? {
        guard let room, room.connectionState == .connected, room.remoteParticipants.count == 2,
              Set(room.remoteParticipants.values.compactMap({ $0.identity?.stringValue })) == Set([parent, agent]),
              room.remoteParticipants.values.allSatisfy({ participant in
                  participant.trackPublications.count <= 1 && participant.trackPublications.values.allSatisfy(isVoice)
              }) else { return nil }
        return room.remoteParticipants.values.first(where: { $0.identity?.stringValue == agent })?.sid?.stringValue
    }

    private func connectAndPublish(_ config: Configuration) {
        phase = .publishing
        work = Task {
            do {
                guard usable, let video = await prepareTrack(), usable else { return stop("capture_failed") }
                let (room, _) = MindRoomScreenSharePlugin.publisher(delegate: self, identity: config.identity, key: config.key)
                self.room = room
                try await room.connect(url: config.url, token: config.token)
                guard usable, sourceVisible,
                      room.localParticipant.identity?.stringValue == config.identity, let agentSID = audienceAgentSID else {
                    return stop("audience")
                }
                // The SFU may park a subscribe request and acknowledge Ready before it has frames.
                // No participant may receive the publication or a transport placeholder yet.
                try await room.localParticipant.setTrackSubscriptionPermissions(allParticipantsAllowed: false, trackPermissions: [])
                guard usable, audienceAgentSID == agentSID else { return stop("audience") }
                try await publish(video, in: room, agentSID: agentSID)
            } catch { stop("start_failed") }
        }
    }

    private nonisolated func isVoice(_ publication: TrackPublication) -> Bool {
        publication.kind == .audio && publication.source == .microphone &&
            publication.encryptionType == (encrypted ? .gcm : .none)
    }

    private func showPicker(_ config: Configuration) {
        guard let presenter, !BroadcastManager.shared.isBroadcasting else { return stop("unavailable") }
        let sheet = BroadcastPickerSheetController(strings: config.strings, opensAutomatically: false, preparePicker: { [weak self] in
            guard let self, self.usable, self.approvalSheet != nil else { return false }
            return self.preparePicker()
        }, onUnavailable: { [weak self] in self?.stop("unavailable") }) { [weak self] in self?.stop("cancelled") }
        phase = .picker(config, sheet)
        presenter.present(sheet, animated: true)
    }

    var approvalSheet: BroadcastPickerSheetController? {
        if case .picker(_, let sheet) = phase { return sheet }
        return nil
    }

    var broadcastOwnerID: String? { wholeScreen ? id : nil }

    func broadcastChanged(_ broadcasting: Bool) {
        guard wholeScreen else { return }
        if broadcasting {
            guard BroadcastManager.shared.isBroadcasting else { return }
            guard case .picker(let config, let sheet) = phase else {
                if !usable { BroadcastManager.shared.requestStop() }
                return
            }
            guard usable, UIApplication.shared.applicationState != .background else {
                BroadcastManager.shared.requestStop()
                return stop("authorization_lost")
            }
            // An unbound SFU participant would block verified speech during Apple's picker.
            // Only the plugin-routed approval may create the sender connection.
            connectAndPublish(config)
            notify("approved", "")
            sheet.dismissPicker()
        } else if hasApprovedBroadcast { stop("system") }
    }

    private var hasApprovedBroadcast: Bool {
        guard wholeScreen else { return false }
        if case .publishing = phase { return true }
        return phase.publication != nil
    }

    private var trackName: String { "mindroom.screen.v1:\(id)" }

    private func prepareTrack() async -> LocalVideoTrack? {
        let video: LocalVideoTrack
        if wholeScreen {
            video = await LocalVideoTrack.createBroadcastScreenCapturerTrack(name: trackName, options:
                ScreenShareCaptureOptions(fps: 5, appAudio: false, useBroadcastExtension: true, useScreenCaptureKit: false))
        } else {
            video = await LocalVideoTrack.createBufferTrack(name: trackName, options: BufferCaptureOptions(fps: 5))
        }
        guard usable, let buffer = video.capturer as? BufferCapturer else { return nil }
        // LiveKit's processor is weak. Keep the *closed* gate attached even if a stale SDK
        // capture callback keeps this capturer alive beyond disconnect and session release.
        objc_setAssociatedObject(buffer, &Self.processorAssociation, processor, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        buffer.processor = processor
        if !wholeScreen {
            guard let slate = Self.bootstrapBuffer(), let bootstrap = processor.bootstrap else { return nil }
            buffer.capture(slate, timeStampNs: bootstrap)
            let deadline = ContinuousClock.now + .seconds(1)
            while buffer.dimensions == nil && usable && .now < deadline {
                try? await Task.sleep(for: .milliseconds(20))
            }
            guard buffer.dimensions != nil, usable else { return nil }
        }
        return video
    }

    private func publish(_ video: LocalVideoTrack, in room: Room, agentSID: String) async throws {
        let publication = try await room.localParticipant.publish(videoTrack: video, options:
            VideoPublishOptions(screenShareEncoding: VideoEncoding(maxBitrate: 1_500_000, maxFps: 5),
                                simulcast: false, preferredCodec: .vp8))
        let bound = Publication(track: video, sid: publication.sid.stringValue, agentSID: agentSID)
        guard authorizes(bound) else { return stop("capture_failed") }
        phase = .published(bound)
        startCall?.resolve(["trackSid": bound.sid])
        startCall = nil
    }

    private static func bootstrapBuffer() -> CVPixelBuffer? {
        var pixel: CVPixelBuffer?
        guard CVPixelBufferCreate(nil, 720, 1280, kCVPixelFormatType_32BGRA, nil, &pixel) == kCVReturnSuccess,
              let pixel, CVPixelBufferLockBaseAddress(pixel, []) == kCVReturnSuccess else { return nil }
        defer { CVPixelBufferUnlockBaseAddress(pixel, []) }
        guard let base = CVPixelBufferGetBaseAddress(pixel) else { return nil }
        memset(base, 0, CVPixelBufferGetDataSize(pixel))
        return pixel
    }

    private func authorizes(_ bound: Publication) -> Bool {
        guard usable, audienceAgentSID == bound.agentSID,
              let room, room.localParticipant.trackPublications.count == 1,
              let publication = room.localParticipant.trackPublications.values.first,
              publication.sid.stringValue == bound.sid, publication.track === bound.track,
              publication.kind == .video, publication.source == .screenShareVideo, publication.name == trackName,
              publication.encryptionType == (encrypted ? .gcm : .none), !publication.isMuted,
              bound.track.capturer.captureState == .started else { return false }
        return sourceVisible
    }

    private var healthy: Bool {
        guard usable else { return false }
        if let publication = phase.publication, !authorizes(publication) { return false }
        // While waiting for the first sample, the app-only recorder can still be in its prompt.
        switch phase {
        case .admitting, .admitted: return sourceRunning
        default: return true
        }
    }

    func heartbeat() -> Bool {
        guard healthy, processor.gate.renew() else {
            stop("authorization_lost")
            return false
        }
        return true
    }

    func ready(_ call: CAPPluginCall) {
        guard case .published(let bound) = phase, bound.sid == call.getString("trackSid"),
              authorizes(bound), let buffer = bound.track.capturer as? BufferCapturer,
              processor.gate.ready() else {
            return call.reject("Private screen share ended", "INVALID_STATE")
        }
        phase = .awaitingSource(bound, call)
        if !wholeScreen { startAppCapture(buffer) }
    }

    private func admitFirstSource() {
        guard case .awaitingSource(let bound, let call) = phase, let room,
              sourceRunning,
              processor.gate.claimFirstSource() else { return }
        phase = .admitting(bound, call)
        work = Task {
            do {
                guard authorizes(bound), sourceRunning else {
                    return stop("authorization_lost")
                }
                try await room.localParticipant.setTrackSubscriptionPermissions(allParticipantsAllowed: false,
                    trackPermissions: [ParticipantTrackPermission(participantSid: bound.agentSID,
                        allTracksAllowed: false, allowedTrackSids: [bound.sid])])
                guard case .admitting = phase, authorizes(bound), sourceRunning else {
                    return stop("authorization_lost")
                }
                phase = .admitted(bound)
                call.resolve()
            } catch { stop("permissions_failed") }
        }
    }

    private func startAppCapture(_ buffer: BufferCapturer) {
        let recorder = RPScreenRecorder.shared()
        guard !recorder.isRecording, recorder.isAvailable else { return stop("capture_failed") }
        recorder.isMicrophoneEnabled = false
        recorder.delegate = self
        let sampleHandler: @Sendable (CMSampleBuffer, RPSampleBufferType, Error?) -> Void = { [weak self, weak buffer] sample, type, error in
            if error != nil { self?.lost("capture_failed"); return }
            if type == .video { buffer?.capture(sample) }
        }
        capture = Task {
            guard usable else { return false }
            do {
                try await recorder.startCapture(handler: sampleHandler)
                return true
            } catch {
                stop("capture_failed")
                return false
            }
        }
    }

    private func repeatStationaryFrame(_ track: LocalVideoTrack) {
        guard let frame = processor.gate.stationaryFrame(),
              let pixels = (frame.buffer as? CVPixelVideoBuffer)?.pixelBuffer,
              let buffer = track.capturer as? BufferCapturer else { return }
        buffer.capture(pixels, rotation: frame.rotation)
    }

    @objc private func backgrounded() {
        if !hasApprovedBroadcast { stop("background") }
    }

    @objc private nonisolated func interrupted() { lost("interrupted") }

    @objc private nonisolated func audioInterrupted(_ event: Notification) {
        if event.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
            interrupted()
        }
    }

    func stop(_ reason: String) {
        processor.gate.close()
        if case .closed = phase { return }
        let previous = phase
        let stopBroadcast = hasApprovedBroadcast
        phase = .closed
        lifecycle = nil
        watchdog?.cancel()
        NotificationCenter.default.removeObserver(self)
        if stopBroadcast { BroadcastManager.shared.requestStop() }
        if case .picker(_, let sheet) = previous { sheet.dismissPicker() }
        if case .awaitingSource(_, let call) = previous { call.reject("Private screen share ended", "INVALID_STATE") }
        if case .admitting(_, let call) = previous { call.reject("Private screen share ended", "INVALID_STATE") }
        startCall?.reject("Private screen share ended", reason == "cancelled" ? "PICKER_CANCELLED" : "START_FAILED")
        startCall = nil
        // Keep ownership of the socket and recorder until teardown finishes.
        releaseTask = Task {
            async let disconnect: Void = room?.disconnect() ?? ()
            if let capture {
                let didStart = await capture.value
                let recorder = RPScreenRecorder.shared()
                recorder.delegate = nil
                if didStart && recorder.isRecording {
                    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                        recorder.stopCapture { _ in done.resume() }
                    }
                }
            }
            await work?.value
            await disconnect
            await room?.disconnect()
            if stopBroadcast {
                // ReplayKit can acknowledge its Stop after the SFU room is gone.
                _ = await BroadcastManager.shared.isBroadcastingPublisher.values.first(where: { !$0 })
            }
            released()
        }
        notify("stopped", reason)
    }

    func waitForRelease() async { await releaseTask?.value }

    private nonisolated func lost(_ reason: String) {
        processor.gate.close()
        Task { @MainActor [weak self] in self?.stop(reason) }
    }
}

extension AgentScreenPublisher: RoomDelegate, RPScreenRecorderDelegate {
    nonisolated func room(_ room: Room, participantDidConnect participant: RemoteParticipant) {
        // LiveKit also reports the initial roster through participantDidConnect during connect.
        let identity = participant.identity?.stringValue
        if identity != parent && identity != agent { lost("audience") }
    }
    nonisolated func room(_ room: Room, participant: RemoteParticipant, didPublishTrack publication: RemoteTrackPublication) {
        if !isVoice(publication) || participant.trackPublications.count > 1 { lost("audience") }
    }
    nonisolated func room(_ room: Room, participantDidDisconnect participant: RemoteParticipant) { lost("audience") }
    nonisolated func room(_ room: Room, didStartReconnectWithMode reconnectMode: ReconnectMode) { lost("disconnected") }
    nonisolated func room(_ room: Room, didDisconnectWithError error: LiveKitError?) { lost("disconnected") }
    nonisolated func screenRecorderDidChangeAvailability(_ screenRecorder: RPScreenRecorder) { lost("capture_failed") }
    nonisolated func screenRecorder(_ screenRecorder: RPScreenRecorder,
                                   didStopRecordingWith previewViewController: RPPreviewViewController?, error: Error?) {
        lost("interrupted")
    }
}
#endif
