#if os(iOS) && !targetEnvironment(macCatalyst) && canImport(LiveKit)
import AVFoundation
import Capacitor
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
        if frame.timeStampNs == bootstrap { return gate.valid ? frame : nil }
        return gate.accept(frame)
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
    private var room: Room?
    private var track: LocalVideoTrack?
    private var sid: String?
    private var picker: BroadcastPickerSheetController?
    private var approved = false
    private var closed = false
    private var readyRequested = false
    private var work: Task<Void, Never>?
    private var capture: Task<Void, Never>?
    private var appRecording = false
    private var watchdog: Task<Void, Never>?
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
        let (room, _) = MindRoomScreenSharePlugin.publisher(delegate: self, identity: config.identity, key: config.key)
        self.room = room
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(backgrounded), name: UIApplication.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(interrupted), name: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil)
        center.addObserver(self, selector: #selector(audioInterrupted), name: AVAudioSession.interruptionNotification, object: nil)
        let pickerDeadline = ContinuousClock.now + .seconds(60)
        watchdog = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                guard !Task.isCancelled, let self else { return }
                if !self.processor.gate.valid || (self.sid == nil && .now >= pickerDeadline) ||
                    (self.sid != nil && !self.captureIsHealthy) {
                    self.stop("authorization_lost")
                    return
                }
                self.repeatStationaryFrame()
            }
        }
        work = Task {
            do {
                // Resolve buffer-track dimensions with generated pixels before there is an SFU
                // connection. A bootstrap image cannot be mistaken for a granted sample.
                if !wholeScreen {
                    guard await prepareTrack() != nil else { return stop("capture_failed") }
                }
                guard !closed, processor.gate.valid else { return stop("authorization_lost") }
                try await room.connect(url: config.url, token: config.token)
                guard !closed, processor.gate.valid, UIApplication.shared.applicationState != .background,
                      room.localParticipant.identity?.stringValue == config.identity, audienceIsCurrent,
                      let agentSID = room.remoteParticipants.values.first(where: { $0.identity?.stringValue == agent })?.sid?.stringValue else {
                    return stop("audience")
                }
                // No track exists yet. Only the pinned agent SID may ever subscribe.
                try await room.localParticipant.setTrackSubscriptionPermissions(allParticipantsAllowed: false,
                    trackPermissions: [ParticipantTrackPermission(participantSid: agentSID, allTracksAllowed: true)])
                guard !closed, audienceIsCurrent else { return stop("audience") }
                if wholeScreen { showPicker(config.strings) }
                else { await publish(room) }
            } catch { stop("start_failed") }
        }
    }

    private var audienceIsCurrent: Bool {
        guard let room, room.connectionState == .connected, room.remoteParticipants.count == 2 else { return false }
        return Set(room.remoteParticipants.values.compactMap { $0.identity?.stringValue }) == Set([parent, agent]) &&
            room.remoteParticipants.values.allSatisfy { participant in
                participant.trackPublications.count <= 1 && participant.trackPublications.values.allSatisfy(isVoice)
            }
    }

    private nonisolated func isVoice(_ publication: TrackPublication) -> Bool {
        publication.kind == .audio && publication.source == .microphone &&
            publication.encryptionType == (encrypted ? .gcm : .none)
    }

    private func showPicker(_ strings: SheetStrings) {
        guard let presenter, UIApplication.shared.applicationState != .background,
              !BroadcastManager.shared.isBroadcasting else { return stop("unavailable") }
        let sheet = BroadcastPickerSheetController(strings: strings, opensAutomatically: false, preparePicker: { [weak self] in
            guard let self, !self.closed else { return false }
            return self.preparePicker()
        }) { [weak self] in self?.stop("cancelled") }
        picker = sheet
        presenter.present(sheet, animated: true)
    }

    func broadcastChanged(_ broadcasting: Bool) {
        guard wholeScreen else { return }
        if broadcasting {
            guard BroadcastManager.shared.isBroadcasting else { return }
            guard !closed, processor.gate.valid, let room else {
                BroadcastManager.shared.requestStop()
                return
            }
            guard !approved else { return }
            approved = true
            notify("approved", "")
            dismissPicker()
            work = Task { await publish(room) }
        } else if approved { stop("system") }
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
        guard !closed, let buffer = video.capturer as? BufferCapturer else { return nil }
        // LiveKit's processor is weak. Keep the *closed* gate attached even if a stale SDK
        // capture callback keeps this capturer alive beyond disconnect and session release.
        objc_setAssociatedObject(buffer, &Self.processorAssociation, processor, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
        buffer.processor = processor
        if !wholeScreen {
            guard let slate = Self.bootstrapBuffer(), let bootstrap = processor.bootstrap else { return nil }
            buffer.capture(slate, timeStampNs: bootstrap)
            let deadline = ContinuousClock.now + .seconds(1)
            while buffer.dimensions == nil && !closed && .now < deadline {
                try? await Task.sleep(for: .milliseconds(20))
            }
            guard buffer.dimensions != nil, !closed else { return nil }
        }
        track = video
        return video
    }

    private func publish(_ room: Room) async {
        let video = wholeScreen ? await prepareTrack() : track
        guard let video, !closed, audienceIsCurrent else { return stop("audience") }
        do {
            let publication = try await room.localParticipant.publish(videoTrack: video, options:
                VideoPublishOptions(screenShareEncoding: VideoEncoding(maxBitrate: 1_500_000, maxFps: 5),
                                    simulcast: false, preferredCodec: .vp8))
            guard !closed, audienceIsCurrent, captureIsHealthy, publication.kind == .video,
                  publication.source == .screenShareVideo, publication.name == trackName,
                  publication.encryptionType == (encrypted ? .gcm : .none) else { return stop("capture_failed") }
            sid = publication.sid.stringValue
            startCall?.resolve(["trackSid": publication.sid.stringValue])
            startCall = nil
        } catch { stop("publish_failed") }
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

    private var captureIsHealthy: Bool {
        track?.capturer.captureState == .started && (wholeScreen
            ? BroadcastManager.shared.isBroadcasting && approved
            : UIApplication.shared.applicationState != .background && (!appRecording || RPScreenRecorder.shared().isRecording))
    }

    func heartbeat() -> Bool {
        guard !closed, (sid == nil || (audienceIsCurrent && captureIsHealthy)), processor.gate.renew() else {
            stop("authorization_lost")
            return false
        }
        return true
    }

    func ready(_ trackSid: String?) -> Bool {
        guard !closed, !readyRequested, let sid, sid == trackSid, captureIsHealthy, audienceIsCurrent,
              let buffer = track?.capturer as? BufferCapturer, processor.gate.ready() else { return false }
        readyRequested = true
        if !wholeScreen { startAppCapture(buffer) }
        return true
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
            do {
                try await recorder.startCapture(handler: sampleHandler)
                appRecording = true
            } catch { stop("capture_failed") }
        }
    }

    private func repeatStationaryFrame() {
        guard captureIsHealthy, let frame = processor.gate.stationaryFrame(),
              let pixels = (frame.buffer as? CVPixelVideoBuffer)?.pixelBuffer,
              let buffer = track?.capturer as? BufferCapturer else { return }
        buffer.capture(pixels, rotation: frame.rotation)
    }

    @objc private func backgrounded() {
        if !wholeScreen || !approved { stop("background") }
    }

    @objc private func interrupted() { stop("interrupted") }

    @objc private func audioInterrupted(_ event: Notification) {
        if event.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
            interrupted()
        }
    }

    private func dismissPicker() {
        guard let sheet = picker else { return }
        picker = nil
        sheet.dismiss(animated: true)
    }

    func stop(_ reason: String) {
        processor.gate.close()
        guard !closed else { return }
        closed = true
        lifecycle = nil
        watchdog?.cancel()
        NotificationCenter.default.removeObserver(self)
        if approved { BroadcastManager.shared.requestStop() }
        dismissPicker()
        startCall?.reject("Private screen share ended", "CANCELLED")
        startCall = nil
        notify("stopped", reason)
        // Keep ownership of the socket and recorder until teardown finishes.
        Task {
            async let disconnect: Void = room?.disconnect() ?? ()
            await capture?.value
            if appRecording {
                let recorder = RPScreenRecorder.shared()
                recorder.delegate = nil
                await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                    recorder.stopCapture { _ in done.resume() }
                }
            }
            await work?.value
            await disconnect
            await room?.disconnect()
            released()
        }
    }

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
