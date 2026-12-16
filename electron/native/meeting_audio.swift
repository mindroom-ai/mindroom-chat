import AppKit
import AVFoundation
import CoreAudio
import Darwin

private let hal = AudioObjectID(kAudioObjectSystemObject)

private func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                               mElement: kAudioObjectPropertyElementMain)
}

private func property<T>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ initial: T) -> T? {
    var addr = address(selector), value = initial, size = UInt32(MemoryLayout<T>.size)
    let status = withUnsafeMutableBytes(of: &value) {
        AudioObjectGetPropertyData(object, &addr, 0, nil, &size, $0.baseAddress!)
    }
    return status == noErr ? value : nil
}

private func objects(_ selector: AudioObjectPropertySelector) -> [AudioObjectID]? {
    var addr = address(selector), size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(hal, &addr, 0, nil, &size) == noErr, size <= 65_536 else { return nil }
    let stride = MemoryLayout<AudioObjectID>.stride
    guard size > 0 else { return [] }
    var values = [AudioObjectID](repeating: 0, count: Int(size) / stride)
    guard values.withUnsafeMutableBytes({ AudioObjectGetPropertyData(hal, &addr, 0, nil, &size, $0.baseAddress!) }) == noErr else { return nil }
    return Array(values.prefix(Int(size) / stride))
}

private func process(_ pid: pid_t) -> (id: MeetingProcessID, parent: pid_t)? {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    guard pid > 1, proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size, info.pbi_uid == getuid() else { return nil }
    let birth = info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec
    return (MeetingProcessID(pid: pid, birth: birth), pid_t(info.pbi_ppid))
}

private func ancestry(_ pid: pid_t) -> [MeetingProcessID] {
    var pid = pid, line = [MeetingProcessID]()
    while let node = process(pid), line.count < 64 {
        guard line.last.map({ node.id.birth <= $0.birth && !line.contains(node.id) }) ?? true else { break }
        line.append(node.id)
        pid = node.parent
    }
    return line
}

@MainActor
final class MeetingProcesses {
    struct Stream {
        let object: AudioObjectID
        let lineage: [MeetingProcessID]
        let input: Bool
    }

    struct Snapshot {
        let apps: [MeetingApp]
        let streams: [Stream]?

        var micUsers: Set<MeetingProcessID> {
            let appIDs = Set(apps.map(\.identity))
            return Set((streams ?? []).compactMap { stream in
                stream.input ? stream.lineage.first(where: appIDs.contains) : nil
            })
        }

        func hasConsentTrigger(for app: MeetingApp, manual: Bool) -> Bool {
            manual || micUsers.contains(app.identity)
        }

        func scope(_ app: MeetingApp) -> [AudioObjectID]? {
            streams?.filter { $0.lineage.contains(app.identity) }.map(\.object).sorted()
        }

        func usingMic(_ app: MeetingApp) -> Bool {
            streams?.contains { $0.input && $0.lineage.contains(app.identity) } == true
        }
    }

    private let parent: pid_t
    private let ownBundle: String?
    init(parent: pid_t) {
        self.parent = parent
        ownBundle = NSRunningApplication(processIdentifier: parent)?.bundleIdentifier
    }

    private func excluded(_ lineage: [MeetingProcessID]) -> Bool {
        lineage.contains { $0.pid == parent || $0.pid == getpid() }
    }

    func snapshot(ignoring: Set<String>) -> Snapshot {
        let apps = NSWorkspace.shared.runningApplications.compactMap { app -> MeetingApp? in
            guard app.activationPolicy == .regular || app.activationPolicy == .accessory,
                  let bundle = app.bundleIdentifier, bundle != ownBundle, !ignoring.contains(bundle) else { return nil }
            let line = ancestry(app.processIdentifier)
            guard let identity = line.first, !excluded(line) else { return nil }
            return MeetingApp(identity: identity, bundle: bundle, name: String((app.localizedName ?? bundle).prefix(80)))
        }
        let streams = objects(kAudioHardwarePropertyProcessObjectList)?.compactMap { object -> Stream? in
            guard let pid = property(object, kAudioProcessPropertyPID, pid_t(0)) else { return nil }
            let line = ancestry(pid)
            guard !line.isEmpty, !excluded(line) else { return nil }
            let input = property(object, kAudioProcessPropertyIsRunningInput, UInt32(0)) == 1
            return Stream(object: object, lineage: line, input: input)
        }
        return Snapshot(apps: apps, streams: streams)
    }

    func alive(_ app: MeetingApp) -> Bool { process(app.pid)?.id == app.identity }

    func foregroundIdentity() -> MeetingProcessID? {
        guard let app = NSWorkspace.shared.frontmostApplication,
              let identity = process(app.processIdentifier)?.id, !app.isTerminated else { return nil }
        return identity
    }
}

// Compare topology without our own private aggregate, whose creation is not a route change.
struct MeetingDevices: Equatable {
    let input: AudioObjectID?
    let output: AudioObjectID?
    let available: [AudioObjectID]?

    init(excluding aggregate: AudioObjectID?) {
        input = property(hal, kAudioHardwarePropertyDefaultInputDevice, AudioObjectID(0))
        output = property(hal, kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(0))
        available = objects(kAudioHardwarePropertyDevices)?.filter { $0 != aggregate }.sorted()
    }
}

enum MeetingAudioError: String, Error {
    case microphone = "MICROPHONE_DENIED", systemAudio = "SYSTEM_AUDIO_DENIED", app = "APP_EXITED"
    case unavailable = "DEVICE_UNAVAILABLE", failed = "CAPTURE_FAILED"
}

// Callback data is copied into a bounded inbox. Converters and speech gates run on the helper's main loop.
final class MeetingAudioInbox: @unchecked Sendable {
    static let maxCallbackFrames = 16_384
    private let lock = NSLock()
    private let format: AVAudioFormat
    private var queued = [(AVAudioPCMBuffer, Int64)]()
    private var frames = 0
    private var accepting = true

    init(_ format: AVAudioFormat) { self.format = format }

    func push(_ audio: UnsafePointer<AudioBufferList>, hostTime: UInt64) {
        guard lock.try() else { return }
        defer { lock.unlock() }
        guard accepting else { return }
        let source = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: audio))
        let stride = Int(format.streamDescription.pointee.mBytesPerFrame)
        guard let first = source.first, stride > 0 else { return }
        let count = Int(first.mDataByteSize) / stride
        guard count > 0, count <= Self.maxCallbackFrames, queued.count < 128, frames + count <= Int(format.sampleRate * 2),
              let copy = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)) else { return }
        copy.frameLength = AVAudioFrameCount(count)
        let destination = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
        guard source.count == destination.count else { return }
        for (from, to) in zip(source, destination) {
            guard let src = from.mData, let dst = to.mData, from.mDataByteSize >= to.mDataByteSize else { return }
            memcpy(dst, src, Int(to.mDataByteSize))
        }
        let now = Date().timeIntervalSince1970
        let age = hostTime == 0 ? Double(count) / format.sampleRate
            : AVAudioTime.seconds(forHostTime: mach_absolute_time()) - AVAudioTime.seconds(forHostTime: hostTime)
        queued.append((copy, Int64((now - max(0, age)) * 1000)))
        frames += count
    }

    func take() -> [(AVAudioPCMBuffer, Int64)] {
        lock.lock()
        defer { lock.unlock() }
        let batch = queued
        queued = []
        frames = 0
        return batch
    }

    func seal(discard: Bool) {
        lock.lock()
        accepting = false
        if discard { queued = []; frames = 0 }
        lock.unlock()
    }
}

final class MeetingSource {
    let inbox: MeetingAudioInbox
    private let converter: AVAudioConverter
    private let output: AVAudioPCMBuffer
    private var gate = MeetingStretcher()
    private(set) var hasSignal = false

    init(_ format: AVAudioFormat) throws {
        guard format.sampleRate >= 8_000, format.sampleRate <= 384_000, (1...32).contains(format.channelCount),
              let pcm = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(MeetingStretcher.rate),
                                      channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: format, to: pcm),
              let output = AVAudioPCMBuffer(pcmFormat: pcm, frameCapacity: AVAudioFrameCount(ceil(
                  Double(MeetingAudioInbox.maxCallbackFrames * MeetingStretcher.rate) / format.sampleRate))) else { throw MeetingAudioError.unavailable }
        inbox = MeetingAudioInbox(format)
        self.converter = converter
        converter.downmix = true
        self.output = output
    }

    func drain(_ emit: (MeetingStretch) -> Void) throws {
        for (input, stamp) in inbox.take() {
            var next: AVAudioPCMBuffer? = input
            var stamp = stamp
            while true {
                var error: NSError?
                output.frameLength = 0
                let status = converter.convert(to: output, error: &error) { _, state in
                    if let buffer = next { next = nil; state.pointee = .haveData; return buffer }
                    state.pointee = .noDataNow
                    return nil
                }
                guard status != .error else { throw MeetingAudioError.failed }
                if let data = output.int16ChannelData?[0], output.frameLength > 0 {
                    let samples = Array(UnsafeBufferPointer(start: data, count: Int(output.frameLength)))
                    if !hasSignal { hasSignal = samples.contains { $0 != 0 } }
                    gate.append(samples, atMs: stamp).forEach(emit)
                    stamp += Int64(samples.count * 1000 / MeetingStretcher.rate)
                }
                if status != .haveData || output.frameLength == 0 { break }
            }
        }
    }

    func finish(_ emit: (MeetingStretch) -> Void) {
        try? drain(emit)
        if let stretch = gate.finish() { emit(stretch) }
    }
}

final class MeetingAudio {
    let id = UUID()
    private lazy var engine = AVAudioEngine()
    private var installedMic = false
    private var runningRemote = false
    private var tap = AudioObjectID(kAudioObjectUnknown)
    private(set) var aggregate = AudioObjectID(kAudioObjectUnknown)
    private var io: AudioDeviceIOProcID?
    private var observer: NSObjectProtocol?
    private var mic: MeetingSource?
    private var remote: MeetingSource?
    var remoteHasSignal: Bool { remote?.hasSignal ?? false }

    init(mic: MeetingSource? = nil, remote: MeetingSource? = nil) {
        self.mic = mic
        self.remote = remote
    }

    func start(scope: [AudioObjectID], changed: @escaping @Sendable () -> Void) throws {
        guard !scope.isEmpty else { throw MeetingAudioError.unavailable }
        let input = engine.inputNode
        let micSource = try MeetingSource(input.outputFormat(forBus: 0))
        mic = micSource
        let description = CATapDescription(stereoMixdownOfProcesses: scope)
        description.name = "MindRoom Meeting Audio"
        description.isPrivate = true
        description.isExclusive = false
        #if MACOS_SDK_26_OR_LATER
        if #available(macOS 26, *) { description.isProcessRestoreEnabled = false }
        #endif
        description.muteBehavior = .unmuted
        try check(AudioHardwareCreateProcessTap(description, &tap))
        guard let asbd = property(tap, kAudioTapPropertyFormat, AudioStreamBasicDescription()),
              let format = AVAudioFormat(streamDescription: [asbd]) else { throw MeetingAudioError.unavailable }
        let remoteSource = try MeetingSource(format)
        remote = remoteSource
        let spec: [String: Any] = [
            kAudioAggregateDeviceNameKey: "MindRoom Meeting Audio",
            kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceIsPrivateKey: true,
            // Do not block AudioDeviceStart until the selected app next plays sound.
            kAudioAggregateDeviceTapAutoStartKey: false,
            kAudioAggregateDeviceTapListKey: [[kAudioSubTapUIDKey: description.uuid.uuidString,
                                               kAudioSubTapDriftCompensationKey: true]],
        ]
        try check(AudioHardwareCreateAggregateDevice(spec as CFDictionary, &aggregate))
        try check(AudioDeviceCreateIOProcIDWithBlock(&io, aggregate, nil) { [inbox = remoteSource.inbox] _, data, stamp, _, _ in
            inbox.push(data, hostTime: stamp.pointee.mHostTime)
        })
        guard let io else { throw MeetingAudioError.unavailable }
        try check(AudioDeviceStart(aggregate, io))
        runningRemote = true
        input.installTap(onBus: 0, bufferSize: 1024, format: nil) { [inbox = micSource.inbox] buffer, time in
            inbox.push(buffer.audioBufferList, hostTime: time.isHostTimeValid ? time.hostTime : 0)
        }
        installedMic = true
        try engine.start()
        observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine,
                                                          queue: nil) { _ in changed() }
    }

    private func check(_ status: OSStatus) throws {
        guard status != noErr else { return }
        // HAL can report an explicit permission failure, but has no public TCC preflight API.
        if status == kAudioDevicePermissionsError || status == 0x7065726d { throw MeetingAudioError.systemAudio }
        throw MeetingAudioError.unavailable
    }

    func drain(_ emit: (String, MeetingStretch) -> Void) throws {
        try mic?.drain { emit("self", $0) }
        try remote?.drain { emit("remote", $0) }
    }

    func close(final: ((String, MeetingStretch) -> Void)? = nil) {
        mic?.inbox.seal(discard: final == nil)
        remote?.inbox.seal(discard: final == nil)
        if let observer { NotificationCenter.default.removeObserver(observer); self.observer = nil }
        if installedMic { engine.stop(); engine.inputNode.removeTap(onBus: 0); installedMic = false }
        if let io {
            if runningRemote { AudioDeviceStop(aggregate, io); runningRemote = false }
            AudioDeviceDestroyIOProcID(aggregate, io)
            self.io = nil
        }
        if aggregate != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(aggregate); aggregate = kAudioObjectUnknown }
        if tap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tap); tap = kAudioObjectUnknown }
        if let final {
            mic?.finish { final("self", $0) }
            remote?.finish { final("remote", $0) }
        }
        mic = nil
        remote = nil
    }

    deinit { close() }
}
