import AVFoundation
import Combine
import MindRoomWatchKit

@MainActor
final class CallAudioEngine {
    let microphone: AsyncStream<CallMicFrame>
    private let continuation: AsyncStream<CallMicFrame>.Continuation
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private let outputFormat = AVAudioFormat(standardFormatWithSampleRate: Double(CallAudioFormat.sampleRate), channels: 1)!
    private var input: CallMicInput?
    private var observers: Set<AnyCancellable> = []
    private let playout: (CallClientMessage) -> Void
    private let lostAudio: (String) -> Void

    private var segment: CallPlayoutSegment?

    init(playout: @escaping (CallClientMessage) -> Void, lostAudio: @escaping (String) -> Void) {
        (microphone, continuation) = CallMicrophoneBuffer.makeTapStream(of: CallMicFrame.self)
        self.playout = playout
        self.lostAudio = lostAudio
    }

    func start(muted: Bool) throws {
        let node = engine.inputNode
        #if targetEnvironment(simulator)
        try? node.setVoiceProcessingEnabled(true)
        #else
        try node.setVoiceProcessingEnabled(true)
        #endif
        let hardware = node.outputFormat(forBus: 0)
        guard hardware.sampleRate > 0, hardware.channelCount > 0,
              let input = CallMicInput(hardware: hardware, frames: continuation, muted: muted) else {
            throw CallConnectionError.invalidAudio
        }
        self.input = input
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: outputFormat)
        let tapSize = AVAudioFrameCount(hardware.sampleRate * Double(CallAudioFormat.frameMs) / 1_000)
        node.installTap(onBus: 0, bufferSize: tapSize, format: hardware) { buffer, _ in input.convert(buffer) }
        try engine.start()
        player.play()
        observeAudioSession()
    }

    func setMuted(_ muted: Bool) { input?.setMuted(muted) }

    func accepts(_ frame: CallMicFrame) -> Bool { input?.accepts(frame) == true }

    func stop() {
        observers.removeAll()
        continuation.finish()
        segment?.interrupt()
        segment = nil
        if player.engine != nil { player.stop() }
        engine.stop()
        if input != nil { engine.inputNode.removeTap(onBus: 0) }
        input = nil
    }

    func startSegment(_ id: Int) {
        if let segment {
            guard segment.id != id else { return }
            clearOutput(segmentId: segment.id)
        }
        guard engine.isRunning else { return }
        let segment = CallPlayoutSegment(id: id)
        self.segment = segment
        // One consumer per segment, not a main-actor task per PCM buffer completion.
        Task { [weak self] in
            for await _ in segment.updates {
                guard let self, self.segment === segment else { return }
                self.acknowledge(segment)
            }
        }
    }

    /// Schedule PCM16LE on the float player timeline; report only samples that were actually played.
    func play(_ data: Data) throws -> Double {
        guard let segment else { return 0 }
        let count = data.count / 2
        guard data.count > 0, data.count <= CallAudioFormat.frameBytes * 10, data.count.isMultiple(of: 2),
              let buffer = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: AVAudioFrameCount(count)),
              let samples = buffer.floatChannelData?[0],
              let end = segment.schedule(count) else { throw CallConnectionError.invalidAudio }
        buffer.frameLength = AVAudioFrameCount(count)
        var energy = 0.0
        data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            for index in 0..<count {
                let bits = UInt16(bytes[index * 2]) | UInt16(bytes[index * 2 + 1]) << 8
                let sample = Float(Int16(bitPattern: bits)) / 32_768
                samples[index] = sample
                energy += Double(sample * sample)
            }
        }
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { @Sendable _ in
            segment.didPlay(through: end)
        }
        return (energy / Double(count)).squareRoot()
    }

    func finishSegment(_ id: Int) {
        guard let segment, segment.id == id else { return }
        acknowledge(segment, flushing: true)
    }

    @discardableResult
    func clearOutput(segmentId: Int) -> Bool {
        guard let segment, segment.id == segmentId else { return false }
        let interrupted = segment.interrupt()
        self.segment = nil
        player.stop()
        player.reset()
        player.play()
        if let interrupted { playout(interrupted) }
        return true
    }

    private func acknowledge(_ segment: CallPlayoutSegment, flushing: Bool = false) {
        let messages = segment.takeAcknowledgements(flushing: flushing)
        if case .playout(_, .finished, _)? = messages.last { self.segment = nil }
        for message in messages { playout(message) }
    }

    private func observeAudioSession() {
        let center = NotificationCenter.default
        center.publisher(for: AVAudioSession.interruptionNotification)
            .sink { [weak self] notification in
                guard notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue else { return }
                Task { @MainActor in self?.lostAudio(String(localized: "Call audio was interrupted.")) }
            }.store(in: &observers)
        center.publisher(for: .AVAudioEngineConfigurationChange, object: engine)
            .merge(with: center.publisher(for: AVAudioSession.routeChangeNotification))
            .sink { [weak self] _ in
                Task { @MainActor in
                    guard let self, !self.engine.isRunning else { return }
                    self.lostAudio(String(localized: "The call’s audio route changed."))
                }
            }.store(in: &observers)
    }
}

struct CallMicFrame: Sendable {
    let data: Data
    let level: Double
    let generation: Int
}

/// The tap and mute switch share only this converter state, never the AVAudioEngine or a UI object.
private final class CallMicInput: @unchecked Sendable {
    private let lock = NSLock()
    private let converter: AVAudioConverter
    private let format: AVAudioFormat
    private let frames: AsyncStream<CallMicFrame>.Continuation
    private var accumulator = PCMFrameAccumulator()
    private var muted: Bool
    private var generation = 0

    init?(hardware: AVAudioFormat, frames: AsyncStream<CallMicFrame>.Continuation, muted: Bool) {
        guard let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(CallAudioFormat.sampleRate),
                                         channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: hardware, to: format) else { return nil }
        self.format = format
        self.converter = converter
        self.frames = frames
        self.muted = muted
    }

    func setMuted(_ muted: Bool) {
        lock.withLock {
            guard self.muted != muted else { return }
            self.muted = muted
            generation += 1
            accumulator.reset()
            converter.reset()
        }
    }

    func accepts(_ frame: CallMicFrame) -> Bool {
        lock.withLock { !muted && generation == frame.generation }
    }

    func convert(_ buffer: AVAudioPCMBuffer) {
        lock.withLock {
            guard !muted else { return }
            let capacity = ceil(Double(buffer.frameLength) * format.sampleRate / buffer.format.sampleRate)
            guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(capacity)) else { return }
            var supplied = false
            var error: NSError?
            let status = converter.convert(to: output, error: &error) { _, status in
                status.pointee = supplied ? .noDataNow : .haveData
                let input = supplied ? nil : buffer
                supplied = true
                return input
            }
            guard status != .error, let channel = output.int16ChannelData?[0] else { return }
            let samples = UnsafeBufferPointer(start: channel, count: Int(output.frameLength))
            let level = PCMFrameAccumulator.rmsLevel(samples)
            for frame in accumulator.append(samples) {
                frames.yield(CallMicFrame(data: frame, level: level, generation: generation))
            }
        }
    }
}
