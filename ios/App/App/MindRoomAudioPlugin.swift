import AVFoundation
@preconcurrency import Capacitor
import UIKit
import UniformTypeIdentifiers

@objc(MindRoomAudioPlugin)
public final class MindRoomAudioPlugin: CAPPlugin, CAPBridgedPlugin, AVAssetWriterDelegate {
    public let identifier = "MindRoomAudioPlugin"
    public let jsName = "MindRoomAudio"
    public let pluginMethods: [CAPPluginMethod] = [
        "startDictationCapture", "stopDictationCapture", "cancelDictationCapture",
        "startVoiceRecording", "pauseVoiceRecording", "resumeVoiceRecording",
        "stopVoiceRecording", "cancelVoiceRecording", "getSpeechAvailability",
        "prepareSpeechTranscriber", "transcribeAudio", "cancelTranscription"
    ].map { CAPPluginMethod(name: $0, returnType: CAPPluginReturnPromise) }

    private enum Priority: String { case builtIn, system }
    private enum CaptureError: Error { case noMicrophone, conversion, writer }
    private static let frameSamples = 1_536
    private let listenerLock = NSLock()
    private let audioQueue = DispatchQueue(label: "chat.mindroom.audio")
    // All mutable capture and bridge state belongs to audioQueue.
    private var capture: Capture?
    private var pendingStart: CAPPluginCall?
    private var navigationEpoch = 0
    private var ownsAudioSession = false
    private var observers: [NSObjectProtocol] = []
    private var transcriptions: [String: Task<Void, Never>] = [:]
    #if canImport(Speech)
    @available(iOS 26.0, *)
    private var speech: MindRoomSpeechTranscriber { .shared }
    #endif

    private class Capture {
        let id = UUID().uuidString
        let priority: Priority
        let engine = AVAudioEngine()
        let voice: Voice?
        var converter: AVAudioConverter?
        var pcm = [Int16]()
        var seq = 0
        var finishing = false

        init(priority: Priority, voice: Voice?) {
            self.priority = priority
            self.voice = voice
        }
    }

    private class Voice {
        static let rate: Int32 = 24_000
        let writer: AVAssetWriter
        let input: AVAssetWriterInput
        var samplesWritten: Int64 = 0
        var paused = false

        init(delegate: AVAssetWriterDelegate) throws {
            writer = AVAssetWriter(contentType: .mpeg4Movie)
            writer.outputFileTypeProfile = .mpeg4AppleHLS
            writer.preferredOutputSegmentInterval = CMTime(seconds: 1, preferredTimescale: 1)
            writer.initialSegmentStartTime = .zero
            writer.delegate = delegate
            input = AVAssetWriterInput(mediaType: .audio, outputSettings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: Self.rate,
                AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 32_000
            ])
            input.expectsMediaDataInRealTime = true
            guard writer.canAdd(input) else { throw CaptureError.writer }
            writer.add(input)
            guard writer.startWriting() else { throw writer.error ?? CaptureError.writer }
            writer.startSession(atSourceTime: .zero)
        }

        func append(_ buffer: AVAudioPCMBuffer) throws {
            guard writer.status == .writing else { throw writer.error ?? CaptureError.writer }
            guard input.isReadyForMoreMediaData else { return }
            let pts = CMTime(value: samplesWritten, timescale: Self.rate)
            var sample: CMSampleBuffer?
            guard CMAudioSampleBufferCreateWithPacketDescriptions(
                allocator: kCFAllocatorDefault, dataBuffer: nil, dataReady: false,
                makeDataReadyCallback: nil, refcon: nil, formatDescription: buffer.format.formatDescription,
                sampleCount: Int(buffer.frameLength), presentationTimeStamp: pts,
                packetDescriptions: nil, sampleBufferOut: &sample
            ) == noErr, let sample,
            CMSampleBufferSetDataBufferFromAudioBufferList(
                sample, blockBufferAllocator: kCFAllocatorDefault, blockBufferMemoryAllocator: kCFAllocatorDefault,
                flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment, bufferList: buffer.audioBufferList
            ) == noErr, CMSampleBufferSetDataReady(sample) == noErr,
            input.append(sample) else { throw writer.error ?? CaptureError.writer }
            samplesWritten += Int64(buffer.frameLength)
        }
    }

    public override func load() {
        observe(AVAudioSession.interruptionNotification) { plugin, note in
            if note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
                plugin.interruptCapture()
            }
        }
        observe(AVAudioSession.mediaServicesWereResetNotification) { plugin, _ in plugin.interruptCapture() }
        observe(AVAudioSession.routeChangeNotification) { plugin, note in plugin.updatePreferredInput(note) }
        observe(.AVAudioEngineConfigurationChange) { plugin, note in
            guard let capture = plugin.capture, !capture.finishing,
                  note.object as? AVAudioEngine === capture.engine else { return }
            do {
                try plugin.removeTap(capture, drain: true)
                try plugin.startTap(capture)
            } catch { plugin.interruptCapture() }
        }
        observe(.capacitorWebViewNavigationStarted) { plugin, note in
            if note.object as AnyObject? === plugin.webView { plugin.navigationStarted() }
        }
        observe(.capacitorWebViewTerminated) { plugin, note in
            if note.object as AnyObject? === plugin.webView { plugin.navigationStarted() }
        }
        observe(UIApplication.willTerminateNotification) { plugin, _ in plugin.navigationStarted() }
    }

    deinit { observers.forEach(NotificationCenter.default.removeObserver) }

    // Capacitor normally changes listeners on its bridge queue, but clears them on the main thread
    // when the WebView resets. Serialize both with notifications from the audio queue.
    public override func addListener(_ call: CAPPluginCall) {
        listenerLock.withLock { super.addListener(call) }
    }

    public override func removeListener(_ call: CAPPluginCall) {
        listenerLock.withLock { super.removeListener(call) }
    }

    public override func removeAllListeners(_ call: CAPPluginCall?) {
        listenerLock.withLock { eventListeners?.removeAllObjects() }
        call?.resolve()
    }

    private func emit(_ name: String, data: [String: Any]) {
        listenerLock.withLock { notifyListeners(name, data: data) }
    }

    private func observe(_ name: Notification.Name, _ handler: @escaping (MindRoomAudioPlugin, Notification) -> Void) {
        observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { [weak self] note in
            self?.audioQueue.async { [weak self] in
                if let self { handler(self, note) }
            }
        })
    }

    private func configureAudioSession(priority: Priority) throws {
        let session = AVAudioSession.sharedInstance()
        switch priority {
        case .builtIn:
            try session.setCategory(.playAndRecord, mode: .default, options: [.allowBluetoothA2DP])
            ownsAudioSession = true
            if let builtIn = session.availableInputs?.first(where: { $0.portType == .builtInMic }) {
                // Some routes expose the port before activation but only accept it afterward.
                try? session.setPreferredInput(builtIn)
            } else { try? session.setPreferredInput(nil) }
            try session.setActive(true)
            let builtIn = session.availableInputs?.first(where: { $0.portType == .builtInMic })
            if session.preferredInput?.uid != builtIn?.uid { try session.setPreferredInput(builtIn) }
        case .system:
            try session.setCategory(.playAndRecord, mode: .default, options: [.allowBluetoothHFP, .allowBluetoothA2DP])
            ownsAudioSession = true
            try? session.setPreferredInput(nil)
            try session.setActive(true)
        }
    }

    private func releaseAudioSession() {
        guard ownsAudioSession else { return }
        ownsAudioSession = false
        let session = AVAudioSession.sharedInstance()
        try? session.setPreferredInput(nil)
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func updatePreferredInput(_ note: Notification) {
        guard ownsAudioSession, let capture, capture.priority == .builtIn, !capture.finishing,
              let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: raw),
              [.newDeviceAvailable, .oldDeviceUnavailable, .override].contains(reason) else { return }
        let session = AVAudioSession.sharedInstance()
        if !session.currentRoute.inputs.contains(where: { $0.portType == .builtInMic }),
           let builtIn = session.availableInputs?.first(where: { $0.portType == .builtInMic }) {
            try? session.setPreferredInput(builtIn)
        }
    }

    private static func requestMicrophonePermission(_ reply: @escaping (Bool) -> Void) {
        if #available(iOS 17.0, *) {
            AVAudioApplication.requestRecordPermission(completionHandler: reply)
        } else {
            AVAudioSession.sharedInstance().requestRecordPermission(reply)
        }
    }

    @objc func startDictationCapture(_ call: CAPPluginCall) { start(call, voice: false) }
    @objc func startVoiceRecording(_ call: CAPPluginCall) { start(call, voice: true) }

    private func start(_ call: CAPPluginCall, voice: Bool) {
        audioQueue.async { [self] in
            guard self.capture == nil, self.pendingStart == nil else {
                return call.reject("Microphone is already in use", "MICROPHONE_BUSY")
            }
            self.pendingStart = call
            let epoch = self.navigationEpoch
            Self.requestMicrophonePermission { [weak self] granted in
                guard let self else { return }
                self.audioQueue.async {
                    guard self.navigationEpoch == epoch, self.pendingStart === call else { return }
                    self.pendingStart = nil
                    guard granted else { return call.reject("Microphone permission denied", "PERMISSION_DENIED") }
                    let priority = Priority(rawValue: call.getString("priority") ?? "") ?? .system
                    do {
                        try self.configureAudioSession(priority: priority)
                        let capture = Capture(priority: priority, voice: voice ? try Voice(delegate: self) : nil)
                        self.capture = capture
                        try self.startTap(capture)
                        call.resolve(["id": capture.id])
                    } catch {
                        if let capture = self.capture { self.cancel(capture) }
                        else { self.releaseAudioSession() }
                        call.reject(error.localizedDescription, (error as? CaptureError) == .noMicrophone
                            ? "NO_MICROPHONE" : "AUDIO_CAPTURE_FAILED", error)
                    }
                }
            }
        }
    }

    private func startTap(_ capture: Capture) throws {
        let input = capture.engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw CaptureError.noMicrophone }
        let rate = capture.voice == nil ? 16_000.0 : Double(Voice.rate)
        guard let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: rate, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: format, to: target) else { throw CaptureError.conversion }
        capture.converter = converter
        input.installTap(onBus: 0, bufferSize: 1_024, format: format) { [weak self, weak capture] buffer, _ in
            // The input node may reuse its storage after the tap callback returns.
            guard buffer.frameLength > 0, let copy = Self.copyBuffer(buffer) else { return }
            self?.audioQueue.async { [weak self, weak capture] in
                guard let self, let capture, capture.converter === converter, capture.voice?.paused != true else { return }
                do { try self.convert(capture, with: converter, input: copy) }
                catch { self.interruptCapture() }
            }
        }
        try capture.engine.start()
    }

    private static func copyBuffer(_ input: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let copy = AVAudioPCMBuffer(pcmFormat: input.format, frameCapacity: input.frameLength) else { return nil }
        copy.frameLength = input.frameLength
        let source = UnsafeMutableAudioBufferListPointer(input.mutableAudioBufferList)
        let destination = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
        for (from, to) in zip(source, destination) {
            if let src = from.mData, let dst = to.mData { memcpy(dst, src, Int(to.mDataByteSize)) }
        }
        return copy
    }

    private func convert(_ capture: Capture, with converter: AVAudioConverter, input: AVAudioPCMBuffer?) throws {
        let ratio = converter.outputFormat.sampleRate / converter.inputFormat.sampleRate
        let capacity = max(2_048, Int(ceil(Double(input?.frameLength ?? 0) * ratio)))
        guard let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: AVAudioFrameCount(capacity)) else {
            throw CaptureError.conversion
        }
        var next = input
        while true {
            var error: NSError?
            output.frameLength = 0
            let status = converter.convert(to: output, error: &error) { _, status in
                if let buffer = next {
                    next = nil
                    status.pointee = .haveData
                    return buffer
                }
                status.pointee = input == nil ? .endOfStream : .noDataNow
                return nil
            }
            guard status != .error else { throw error ?? CaptureError.conversion }
            let count = Int(output.frameLength)
            if count > 0, let channel = output.int16ChannelData?[0] {
                let samples = UnsafeBufferPointer(start: channel, count: count)
                if let voice = capture.voice {
                    try voice.append(output)
                    if input != nil { emit("voiceLevel", data: ["id": capture.id, "rms": Self.rms(samples)]) }
                } else {
                    capture.pcm.append(contentsOf: samples)
                    while capture.pcm.count >= Self.frameSamples {
                        emitFrame(capture, capture.pcm.prefix(Self.frameSamples))
                        capture.pcm.removeFirst(Self.frameSamples)
                    }
                }
            }
            if status != .haveData || count == 0 { break }
        }
    }

    private static func rms(_ samples: some Collection<Int16>) -> Double {
        let sum = samples.reduce(0.0) { total, sample in
            let normalized = Double(sample) / 32_768
            return total + normalized * normalized
        }
        return sqrt(sum / Double(samples.count))
    }

    private static func encode(_ samples: some Collection<Int16>) -> String {
        samples.withContiguousStorageIfAvailable { Data(buffer: $0).base64EncodedString() }
            ?? Array(samples).withUnsafeBufferPointer { Data(buffer: $0).base64EncodedString() }
    }

    private func emitFrame(_ capture: Capture, _ samples: some Collection<Int16>) {
        emit("pcmFrame", data: [
            "id": capture.id, "seq": capture.seq, "pcm16": Self.encode(samples), "rms": Self.rms(samples)
        ])
        capture.seq += 1
    }

    private func removeTap(_ capture: Capture, drain: Bool) throws {
        guard let converter = capture.converter else { return }
        capture.converter = nil
        capture.engine.stop()
        capture.engine.inputNode.removeTap(onBus: 0)
        if drain { try convert(capture, with: converter, input: nil) }
    }

    private func paddedTail(_ capture: Capture) -> [Int16]? {
        guard !capture.pcm.isEmpty else { return nil }
        return capture.pcm + Array(repeating: 0, count: Self.frameSamples - capture.pcm.count)
    }

    private func withCapture(_ call: CAPPluginCall, voice: Bool, _ action: @escaping (Capture) -> Void) {
        audioQueue.async {
            guard let capture = self.capture, call.getString("id") == capture.id,
                  (capture.voice != nil) == voice, !capture.finishing else { return call.resolve() }
            action(capture)
        }
    }

    @objc func stopDictationCapture(_ call: CAPPluginCall) {
        withCapture(call, voice: false) { capture in
            try? self.removeTap(capture, drain: true)
            self.capture = nil
            self.releaseAudioSession()
            if let tail = self.paddedTail(capture) { call.resolve(["tailPcm16": Self.encode(tail)]) }
            else { call.resolve() }
        }
    }

    @objc func cancelDictationCapture(_ call: CAPPluginCall) { cancel(call, voice: false) }
    @objc func cancelVoiceRecording(_ call: CAPPluginCall) { cancel(call, voice: true) }

    private func cancel(_ call: CAPPluginCall, voice: Bool) {
        withCapture(call, voice: voice) { capture in
            self.cancel(capture)
            call.resolve()
        }
    }

    private func cancel(_ capture: Capture) {
        try? removeTap(capture, drain: false)
        capture.voice?.writer.cancelWriting()
        self.capture = nil
        releaseAudioSession()
    }

    @objc func pauseVoiceRecording(_ call: CAPPluginCall) { setVoicePaused(call, true) }
    @objc func resumeVoiceRecording(_ call: CAPPluginCall) { setVoicePaused(call, false) }

    private func setVoicePaused(_ call: CAPPluginCall, _ paused: Bool) {
        withCapture(call, voice: true) { capture in
            capture.voice?.paused = paused
            call.resolve()
        }
    }

    @objc func stopVoiceRecording(_ call: CAPPluginCall) {
        withCapture(call, voice: true) { self.finishVoice($0, call: call) }
    }

    private func finishVoice(_ capture: Capture, call: CAPPluginCall?) {
        guard !capture.finishing, let voice = capture.voice else { return }
        capture.finishing = true
        try? removeTap(capture, drain: true)
        if call == nil { releaseAudioSession() }
        let complete = {
            self.capture = nil
            self.releaseAudioSession()
            if let call {
                if voice.writer.status == .failed { call.reject("Voice recording could not finish", "AUDIO_CAPTURE_FAILED", voice.writer.error) }
                else { call.resolve() }
            } else { self.emit("voiceInterrupted", data: ["id": capture.id]) }
        }
        if voice.writer.status == .writing, voice.samplesWritten > 0 {
            voice.input.markAsFinished()
            voice.writer.finishWriting { self.audioQueue.async(execute: complete) }
        } else {
            if voice.writer.status == .writing { voice.writer.cancelWriting() }
            complete()
        }
    }

    public func assetWriter(_ writer: AVAssetWriter, didOutputSegmentData data: Data, segmentType: AVAssetSegmentType) {
        audioQueue.async {
            guard let capture = self.capture, capture.voice?.writer === writer else { return }
            self.emit("voiceChunk", data: ["id": capture.id, "data": data.base64EncodedString()])
        }
    }

    private func interruptCapture() {
        pendingStart?.reject("Microphone request interrupted", "CANCELLED")
        pendingStart = nil
        if let capture {
            if capture.voice != nil { finishVoice(capture, call: nil) }
            else {
                try? removeTap(capture, drain: true)
                if let tail = paddedTail(capture) { emitFrame(capture, tail) }
                self.capture = nil
                releaseAudioSession()
                emit("captureInterrupted", data: ["id": capture.id])
            }
        }
        releaseAudioSession()
    }

    private func navigationStarted() {
        navigationEpoch += 1
        interruptCapture()
        transcriptions.values.forEach { $0.cancel() }
        transcriptions.removeAll()
    }

    @objc func getSpeechAvailability(_ call: CAPPluginCall) {
        #if canImport(Speech)
        if #available(iOS 26.0, *) {
            Task { call.resolve(await speech.getAvailability()) }
            return
        }
        #endif
        call.resolve(["available": false])
    }

    @objc func prepareSpeechTranscriber(_ call: CAPPluginCall) {
        #if canImport(Speech)
        if #available(iOS 26.0, *) {
            Task {
                do {
                    try await speech.prepare(locale: call.getString("locale"))
                    call.resolve()
                } catch { Self.rejectSpeech(call, error) }
            }
            return
        }
        #endif
        call.reject("On-device speech is unavailable", "SPEECH_UNAVAILABLE")
    }

    @objc func transcribeAudio(_ call: CAPPluginCall) {
        #if canImport(Speech)
        if #available(iOS 26.0, *) {
            audioQueue.async {
                guard let id = call.getString("requestId"), !id.isEmpty, self.transcriptions[id] == nil,
                      let base64 = call.getString("wavBase64"), let data = Data(base64Encoded: base64), !data.isEmpty else {
                    return call.reject("Invalid transcription request", "INVALID_AUDIO")
                }
                let epoch = self.navigationEpoch
                self.transcriptions[id] = Task {
                    let result: Result<MindRoomSpeechTranscriber.Transcript, Error>
                    do {
                        result = .success(try await self.speech.transcribe(
                            requestId: id, wavData: data, locale: call.getString("locale")
                        ))
                    } catch { result = .failure(error) }
                    self.audioQueue.async {
                        guard self.navigationEpoch == epoch else { return call.reject("Transcription cancelled", "CANCELLED") }
                        self.transcriptions.removeValue(forKey: id)
                        switch result {
                        case .success(let value): call.resolve(["text": value.text, "seconds": value.seconds])
                        case .failure(let error): Self.rejectSpeech(call, error)
                        }
                    }
                }
            }
            return
        }
        #endif
        call.reject("On-device speech is unavailable", "SPEECH_UNAVAILABLE")
    }

    @objc func cancelTranscription(_ call: CAPPluginCall) {
        #if canImport(Speech)
        if #available(iOS 26.0, *) {
            audioQueue.async {
                if let id = call.getString("requestId") { self.transcriptions[id]?.cancel() }
                call.resolve()
            }
            return
        }
        #endif
        call.reject("On-device speech is unavailable", "SPEECH_UNAVAILABLE")
    }

    #if canImport(Speech)
    @available(iOS 26.0, *)
    private static func rejectSpeech(_ call: CAPPluginCall, _ error: Error) {
        let code = (error as? MindRoomSpeechTranscriber.Failure)?.rawValue
            ?? (error is CancellationError ? "CANCELLED" : "TRANSCRIPTION_FAILED")
        call.reject(error.localizedDescription, code, error)
    }
    #endif
}
