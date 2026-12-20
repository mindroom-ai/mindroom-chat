#if os(iOS) && !targetEnvironment(macCatalyst) && canImport(LiveKit)
import Capacitor
import Combine
import Foundation
import LiveKit
import OSLog
import ReplayKit
import UIKit

/// Publish-only LiveKit room for iOS whole-phone ReplayKit screen sharing
/// (`src/app/calls/nativeScreenShare.ts`). Runs beside WKWebView's call without touching
/// AVAudioSession or subscribing to remote tracks.
@objc(MindRoomScreenSharePlugin)
public final class MindRoomScreenSharePlugin: CAPPlugin, CAPBridgedPlugin, @unchecked Sendable {
    public let identifier = "MindRoomScreenSharePlugin"
    public let jsName = "MindRoomScreenShare"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "updateAllowedParticipants", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "heartbeat", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startAgent", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readyAgent", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "heartbeatAgent", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopAgent", returnType: CAPPluginReturnPromise),
    ]

    private struct Session {
        let generation: Int
        let identity: String
        let room: Room
        var keyProvider: BaseKeyProvider?
        var keyIndex: Int32
        var allowedIdentities: Set<String>
        let leaseSeconds: TimeInterval
        var lastHeartbeatAt = Date()
        var lastHeartbeatLogAt = Date.distantPast
        var isBroadcasting = false
        var watchdogTask: Task<Void, Never>?
    }

    private let log = Logger(subsystem: "chat.mindroom.app", category: "ScreenShare")
    private var broadcastSubscription: AnyCancellable?
    @MainActor private var generation = 0
    @MainActor private var session: Session?
    @MainActor private var humanStarting: Int?
    @MainActor private var agentPublisher: AgentScreenPublisher?
    @MainActor private var agentApproval = AgentBroadcastApproval()
    @MainActor private weak var pickerSheet: BroadcastPickerSheetController?

    override public func load() {
        AudioManager.shared.audioSession.isAutomaticConfigurationEnabled = false
        AudioManager.shared.audioSession.isAutomaticDeactivationEnabled = false
        AudioManager.shared.set(engineObservers: [])
        BroadcastManager.shared.shouldPublishTrack = false
        broadcastSubscription = BroadcastManager.shared.isBroadcastingPublisher
            .dropFirst()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] isBroadcasting in
                MainActor.assumeIsolated { self?.routeBroadcast(isBroadcasting) }
            }
    }

    deinit { broadcastSubscription?.cancel() }

    @objc func start(_ call: CAPPluginCall) {
        guard let url = Self.nonEmpty(call.getString("url")),
              let token = Self.nonEmpty(call.getString("token")),
              let identity = Self.nonEmpty(call.getString("identity")) else {
            return call.reject("Missing url, token, or identity", "INVALID")
        }
        let encrypted = call.getBool("encrypted") ?? false
        let allowed = Set(call.getArray("allowedIdentities") as? [String] ?? [])
        let leaseSeconds = TimeInterval(max(5_000, call.getInt("leaseMs") ?? 90_000)) / 1_000.0
        let strings = SheetStrings(call)
        let initialKey: (data: Data, index: Int32)?
        if encrypted {
            guard let decoded = Self.decodeKey(call) else { return call.reject("Invalid E2EE key payload", "INVALID") }
            initialKey = decoded
        } else {
            initialKey = nil
        }

        Task { @MainActor [weak self] in
            guard let self else { return call.reject("Plugin unavailable", "UNAVAILABLE") }
            guard self.agentPublisher == nil else { return call.reject("Screen share is busy", "BUSY") }
            await self.teardown(expectedGeneration: nil, reason: "replaced")
            guard self.agentPublisher == nil else { return call.reject("Screen share is busy", "BUSY") }
            self.generation += 1
            let gen = self.generation
            self.humanStarting = gen
            defer { if self.humanStarting == gen { self.humanStarting = nil } }
            let (room, keyProvider) = Self.publisher(delegate: self, identity: identity, key: initialKey)
            do { try await room.connect(url: url, token: token) } catch {
                let message = error.localizedDescription
                self.log.error("Screen share connect failed: \(message, privacy: .public)")
                return call.reject("Failed to connect screen share room: \(message)", "CONNECT_FAILED")
            }
            guard self.generation == gen else {
                await room.disconnect()
                return call.reject("Screen share start superseded", "CANCELLED")
            }

            var next = Session(generation: gen, identity: identity, room: room, keyProvider: keyProvider,
                               keyIndex: initialKey?.index ?? 0, allowedIdentities: allowed, leaseSeconds: leaseSeconds)
            next.watchdogTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 60_000_000_000)
                guard !Task.isCancelled, let self, let active = self.session,
                      active.generation == gen, !active.isBroadcasting else { return }
                self.log.info("Screen share picker timed out gen=\(gen, privacy: .public)")
                await self.teardown(expectedGeneration: gen, reason: "picker_timeout")
            }
            self.session = next
            do { try await self.applyPermissions() } catch {
                self.log.error("Failed to apply screen share permissions: \(error.localizedDescription, privacy: .public)")
                await self.teardown(expectedGeneration: gen, reason: "permissions_failed", detail: error.localizedDescription)
                return call.reject("Failed to apply screen share permissions", "PERMISSIONS_FAILED")
            }
            guard self.generation == gen, self.session?.generation == gen else {
                return call.reject("Screen share start superseded", "CANCELLED")
            }
            guard let presenter = self.topPresenter() else {
                if let active = self.session, active.generation == gen {
                    self.session = nil
                    active.watchdogTask?.cancel()
                    await active.room.disconnect()
                }
                return call.reject("Unable to present screen share picker", "UNAVAILABLE")
            }
            let sheet = BroadcastPickerSheetController(strings: strings, preparePicker: { [weak self] in
                guard let self, self.session?.generation == gen else { return false }
                return self.preparePicker(.human)
            }) { [weak self] in
                guard let plugin = self else { return }
                Task { @MainActor [weak plugin] in
                    guard let plugin, let active = plugin.session,
                          active.generation == gen, !active.isBroadcasting else { return }
                    await plugin.teardown(expectedGeneration: gen, reason: "cancelled")
                }
            }
            self.pickerSheet = sheet
            presenter.present(sheet, animated: true)
            call.resolve(["generation": gen])
        }
    }

    @objc func setKey(_ call: CAPPluginCall) {
        guard let gen = call.getInt("generation"), let decoded = Self.decodeKey(call) else {
            return call.reject("Invalid key update payload", "INVALID")
        }
        Task { @MainActor [weak self] in
            guard let self, var active = self.session, active.generation == gen,
                  let provider = active.keyProvider else {
                return call.reject("No matching encrypted screen share session", "INVALID_STATE")
            }
            provider.setKey(keyData: decoded.data, participantId: active.identity, index: decoded.index)
            provider.setCurrentKeyIndex(decoded.index)
            active.keyIndex = decoded.index
            self.session = active
            call.resolve()
        }
    }

    @objc func updateAllowedParticipants(_ call: CAPPluginCall) {
        guard let gen = call.getInt("generation"),
              let identities = call.getArray("identities") as? [String] else {
            return call.reject("Invalid participants payload", "INVALID")
        }
        Task { @MainActor [weak self] in
            guard let self, var active = self.session, active.generation == gen else {
                return call.reject("No matching screen share session", "INVALID_STATE")
            }
            active.allowedIdentities = Set(identities)
            self.session = active
            do {
                try await self.applyPermissions()
                call.resolve()
            } catch {
                self.log.error("Failed to update screen share permissions: \(error.localizedDescription, privacy: .public)")
                await self.teardown(expectedGeneration: gen, reason: "permissions_failed", detail: error.localizedDescription)
                call.reject("Failed to update screen share permissions", "PERMISSIONS_FAILED")
            }
        }
    }

    @objc func heartbeat(_ call: CAPPluginCall) {
        guard let gen = call.getInt("generation") else { return call.reject("Missing generation", "INVALID") }
        Task { @MainActor [weak self] in
            guard let self, var active = self.session, active.generation == gen else {
                return call.reject("No matching screen share session", "INVALID_STATE")
            }
            let now = Date()
            let spacing = now.timeIntervalSince(active.lastHeartbeatAt)
            active.lastHeartbeatAt = now
            if now.timeIntervalSince(active.lastHeartbeatLogAt) >= 30 {
                active.lastHeartbeatLogAt = now
                self.log.info("Heartbeat gen=\(gen, privacy: .public) spacing=\(spacing, format: .fixed(precision: 1), privacy: .public)s broadcasting=\(active.isBroadcasting, privacy: .public) keyIndex=\(active.keyIndex, privacy: .public)")
            }
            self.session = active
            call.resolve()
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        Task { @MainActor [weak self] in
            guard let self else { return call.resolve() }
            self.generation += 1
            await self.teardown(expectedGeneration: nil, reason: "user")
            call.resolve()
        }
    }

    @MainActor
    private func preparePicker(_ owner: AgentBroadcastApproval.Owner) -> Bool {
        agentApproval.prepare(owner, broadcasting: BroadcastManager.shared.isBroadcasting)
    }

    @MainActor
    private func routeBroadcast(_ broadcasting: Bool) {
        guard !broadcasting || BroadcastManager.shared.isBroadcasting else { return }
        let sheet = agentPublisher?.approvalSheet ?? pickerSheet
        if !broadcasting { sheet?.drainingBroadcast(false) }
        switch agentApproval.route(broadcasting: broadcasting, agent: agentPublisher?.broadcastOwnerID) {
        case .agent: agentPublisher?.broadcastChanged(broadcasting)
        case .stop:
            sheet?.drainingBroadcast(true)
            BroadcastManager.shared.requestStop()
        case .human: Task { @MainActor [weak self] in await self?.handleBroadcast(broadcasting) }
        case .ignore: break
        }
    }

    @MainActor
    private func handleBroadcast(_ isBroadcasting: Bool) async {
        guard agentPublisher == nil else { return }
        if isBroadcasting {
            guard var active = session else { return }
            guard !active.isBroadcasting else { return }
            active.watchdogTask?.cancel()
            active.watchdogTask = nil
            session = active
            let gen = active.generation
            do { _ = try await active.room.localParticipant.setScreenShare(enabled: true) } catch {
                log.error("Failed to publish broadcast track: \(error.localizedDescription, privacy: .public)")
                await teardown(expectedGeneration: gen, reason: "publish_failed", detail: error.localizedDescription)
                return
            }
            // ReplayKit Stop is global, but this completion only owns its original human session.
            guard var current = session, current.generation == gen else {
                if AgentBroadcastApproval.shouldStopOrphan(broadcasting: BroadcastManager.shared.isBroadcasting,
                    humanActive: session != nil, humanStarting: humanStarting != nil, agentActive: agentPublisher != nil) {
                    BroadcastManager.shared.requestStop()
                }
                return
            }
            guard BroadcastManager.shared.isBroadcasting else {
                await teardown(expectedGeneration: gen, reason: "system")
                return
            }
            current.isBroadcasting = true
            current.lastHeartbeatAt = Date()
            current.watchdogTask = Task { @MainActor [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(nanoseconds: 5_000_000_000)
                    guard !Task.isCancelled, let self, let live = self.session,
                          live.generation == gen, live.isBroadcasting else { return }
                    let elapsed = Date().timeIntervalSince(live.lastHeartbeatAt)
                    if elapsed > live.leaseSeconds {
                        self.log.error("Screen share lease expired after \(elapsed, format: .fixed(precision: 1), privacy: .public)s")
                        await self.teardown(expectedGeneration: gen, reason: "lease_expired")
                        return
                    }
                }
            }
            session = current
            dismissPickerSheet()
            notifyListeners("stateChange", data: ["generation": gen, "state": "broadcasting"])
        } else if let active = session, active.isBroadcasting {
            await teardown(expectedGeneration: active.generation, reason: "system")
        }
    }

    @MainActor
    private func applyPermissions() async throws {
        guard let active = session else { return }
        let permissions = active.room.remoteParticipants.values.compactMap { participant -> ParticipantTrackPermission? in
            guard let id = participant.identity?.stringValue, active.allowedIdentities.contains(id),
                  let sid = participant.sid?.stringValue else { return nil }
            return ParticipantTrackPermission(participantSid: sid, allTracksAllowed: true)
        }
        try await active.room.localParticipant.setTrackSubscriptionPermissions(
            allParticipantsAllowed: false, trackPermissions: permissions)
    }

    @MainActor
    static func publisher(delegate: RoomDelegate, identity: String, key: (data: Data, index: Int32)?) -> (Room, BaseKeyProvider?) {
        let provider = key.map { key in
            let provider = BaseKeyProvider(options: KeyProviderOptions(
                sharedKey: false, ratchetWindowSize: 10, keyRingSize: 256,
                discardFrameWhenCryptorNotReady: true, keyDerivationAlgorithm: .hkdf))
            provider.setKey(keyData: key.data, participantId: identity, index: key.index)
            provider.setCurrentKeyIndex(key.index)
            return provider
        }
        let room = Room(
            delegate: delegate,
            connectOptions: ConnectOptions(autoSubscribe: false, enableMicrophone: false),
            roomOptions: RoomOptions(
                defaultScreenShareCaptureOptions: ScreenShareCaptureOptions(
                    appAudio: false, useBroadcastExtension: true, useScreenCaptureKit: false),
                defaultVideoPublishOptions: VideoPublishOptions(simulcast: false, preferredCodec: .vp8),
                suspendLocalVideoTracksInBackground: false,
                encryptionOptions: provider.map { EncryptionOptions(keyProvider: $0, encryptionType: .gcm) }))
        return (room, provider)
    }

    @objc func startAgent(_ call: CAPPluginCall) {
        guard let config = AgentScreenPublisher.Configuration(call) else {
            return call.reject("Invalid private screen share", "INVALID")
        }
        DispatchQueue.main.async { [weak self] in
            guard let self, self.agentPublisher == nil, self.session == nil, self.humanStarting == nil,
                  !BroadcastManager.shared.isBroadcasting, let webView = self.webView,
                  let presenter = self.topPresenter() else {
                return call.reject("Screen share unavailable", "UNAVAILABLE")
            }
            let id = config.id
            let sender = AgentScreenPublisher(config, webView: webView, presenter: presenter, start: call,
                preparePicker: { [weak self] in self?.preparePicker(.agent(id)) == true }) { [weak self] state, reason in
                self?.notifyListeners("agentStateChange", data: [
                    "shareId": id, "state": state, "reason": reason
                ])
            } released: { [weak self] in self?.agentPublisher = nil }
            self.agentPublisher = sender
            sender.start(config)
        }
    }

    @objc func readyAgent(_ call: CAPPluginCall) { withAgent(call) { $0.ready($1) } }
    @objc func heartbeatAgent(_ call: CAPPluginCall) {
        withAgent(call) { sender, call in
            if sender.heartbeat() { call.resolve() }
            else { call.reject("Private screen share ended", "INVALID_STATE") }
        }
    }
    @objc func stopAgent(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let sender = self?.agentPublisher, sender.id == call.getString("shareId") else {
                return call.resolve()
            }
            sender.stop("user")
            Task { @MainActor in
                await sender.waitForRelease()
                call.resolve()
            }
        }
    }

    private func withAgent(_ call: CAPPluginCall, _ run: @escaping @MainActor (AgentScreenPublisher, CAPPluginCall) -> Void) {
        DispatchQueue.main.async { [weak self] in
            guard let sender = self?.agentPublisher, sender.id == call.getString("shareId") else {
                return call.reject("Private screen share ended", "INVALID_STATE")
            }
            run(sender, call)
        }
    }

    @MainActor
    private func topPresenter() -> UIViewController? {
        guard var top = bridge?.viewController else { return nil }
        while let presented = top.presentedViewController, !presented.isBeingDismissed { top = presented }
        return top
    }

    @MainActor
    private func dismissPickerSheet() {
        guard let sheet = pickerSheet else { return }
        pickerSheet = nil
        sheet.dismissPicker()
    }

    @MainActor
    private func teardown(expectedGeneration: Int?, reason: String, detail: String? = nil) async {
        guard let active = session else {
            if expectedGeneration == nil { dismissPickerSheet() }
            return
        }
        if let expectedGeneration, active.generation != expectedGeneration { return }
        session = nil
        dismissPickerSheet()
        active.watchdogTask?.cancel()
        if active.isBroadcasting { BroadcastManager.shared.requestStop() }
        await active.room.disconnect()
        var payload: [String: Any] = ["generation": active.generation, "state": "stopped", "reason": reason]
        if let detail, !detail.isEmpty { payload["detail"] = detail }
        notifyListeners("stateChange", data: payload)
    }

    private func refreshPermissions(for room: Room, failClosed: Bool = false) {
        Task { @MainActor [weak self] in
            guard let self, let active = self.session, active.room === room else { return }
            let gen = active.generation
            do { try await self.applyPermissions() } catch {
                self.log.error("Failed to refresh screen share permissions: \(error.localizedDescription, privacy: .public)")
                if failClosed {
                    await self.teardown(expectedGeneration: gen, reason: "permissions_failed", detail: error.localizedDescription)
                }
            }
        }
    }

    static func decodeKey(_ call: CAPPluginCall) -> (data: Data, index: Int32)? {
        guard let b64 = nonEmpty(call.getString("keyBase64")),
              let data = Data(base64Encoded: b64), !data.isEmpty,
              let idx = call.getInt("keyIndex"), (0...255).contains(idx) else { return nil }
        return (data, Int32(idx))
    }

    static func nonEmpty(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else { return nil }
        return trimmed
    }
}

extension MindRoomScreenSharePlugin: RoomDelegate {
    @objc public func room(_ room: Room, participantDidConnect participant: RemoteParticipant) { refreshPermissions(for: room) }
    @objc public func room(_ room: Room, participantDidDisconnect participant: RemoteParticipant) { refreshPermissions(for: room) }
    @objc public func roomDidReconnect(_ room: Room) { refreshPermissions(for: room, failClosed: true) }
    @objc public func room(_ room: Room, didDisconnectWithError error: LiveKitError?) {
        let detail = error?.localizedDescription
        Task { @MainActor [weak self] in
            if let active = self?.session, active.room === room {
                await self?.teardown(expectedGeneration: active.generation, reason: "disconnected", detail: detail)
            }
        }
    }
}
#endif
