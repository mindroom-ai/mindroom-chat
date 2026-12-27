import AppKit
import AVFoundation
import CoreAudio
import Darwin

private let hal = AudioObjectID(kAudioObjectSystemObject)

private func address(_ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

private func property<T>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ initial: T,
                         scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> T? {
    var addr = address(selector, scope), value = initial, size = UInt32(MemoryLayout<T>.size)
    let status = withUnsafeMutableBytes(of: &value) {
        AudioObjectGetPropertyData(object, &addr, 0, nil, &size, $0.baseAddress!)
    }
    return status == noErr && size == MemoryLayout<T>.size ? value : nil
}

private func stringProperty(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
    guard let result = property(object, selector, nil as Unmanaged<CFString>?), let string = result else { return nil }
    return string.takeRetainedValue() as String
}

private func objects(_ selector: AudioObjectPropertySelector, object: AudioObjectID = hal,
                     scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> [AudioObjectID]? {
    var addr = address(selector, scope), size: UInt32 = 0
    let stride = UInt32(MemoryLayout<AudioObjectID>.stride)
    guard AudioObjectGetPropertyDataSize(object, &addr, 0, nil, &size) == noErr,
          size <= 65_536, size % stride == 0 else { return nil }
    guard size > 0 else { return [] }
    let capacity = size
    var values = [AudioObjectID](repeating: 0, count: Int(capacity / stride))
    guard values.withUnsafeMutableBytes({ AudioObjectGetPropertyData(object, &addr, 0, nil, &size, $0.baseAddress!) }) == noErr,
          size <= capacity, size % stride == 0 else { return nil }
    return Array(values.prefix(Int(size / stride)))
}

// Poll on the drain cadence: a wired jack can switch data sources without changing the device ID.
func meetingPlaybackRoute(for scope: [AudioObjectID]) -> MeetingPlaybackRoute? {
    let output = kAudioObjectPropertyScopeOutput
    return MeetingPlaybackRoute(scope: scope, read: { objects(kAudioProcessPropertyDevices, object: $0, scope: output) }) { id in
        guard property(id, kAudioDevicePropertyDeviceIsAlive, UInt32(0)) == 1 else { return nil }
        return .init(id: id, transport: property(id, kAudioDevicePropertyTransportType, UInt32(0)),
                     sources: objects(kAudioDevicePropertyDataSource, object: id, scope: output),
                     streams: objects(kAudioDevicePropertyStreams, object: id, scope: output)?.count,
                     jack: property(id, kAudioDevicePropertyJackIsConnected, UInt32(0), scope: output))
    }
}

func meetingLoudspeaker(for scope: [AudioObjectID]) -> AudioObjectID? {
    guard let route = meetingPlaybackRoute(for: scope),
          route.jack != 1, MeetingSpeakerRoute.isLoudspeaker(transport: route.transport, sources: route.sources, streamCount: route.streams) else { return nil }
    return route.id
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
    private let parent: pid_t
    private let ownBundle: String?
    init(parent: pid_t) {
        self.parent = parent
        ownBundle = NSRunningApplication(processIdentifier: parent)?.bundleIdentifier
    }

    private func excluded(_ lineage: [MeetingProcessID]) -> Bool {
        lineage.contains { $0.pid == parent || $0.pid == getpid() }
    }

    func snapshot(ignoring: Set<String>) -> MeetingSnapshot {
        let apps = NSWorkspace.shared.runningApplications.compactMap { app -> MeetingApp? in
            guard app.activationPolicy == .regular || app.activationPolicy == .accessory,
                  let bundle = app.bundleIdentifier, bundle != ownBundle, !ignoring.contains(bundle) else { return nil }
            let line = ancestry(app.processIdentifier)
            guard let identity = line.first, !excluded(line) else { return nil }
            return MeetingApp(identity: identity, bundle: bundle, name: String((app.localizedName ?? bundle).prefix(80)))
        }
        var complete = true
        let streams = objects(kAudioHardwarePropertyProcessObjectList)?.compactMap { object -> MeetingSnapshot.Stream? in
            let running = property(object, kAudioProcessPropertyIsRunningInput, UInt32(0))
            let input = running.flatMap { $0 <= 1 ? $0 == 1 : nil }
            guard let pid = property(object, kAudioProcessPropertyPID, pid_t(0)) else {
                if input != false { complete = false }
                return nil
            }
            let line = ancestry(pid)
            guard !line.isEmpty else {
                if input != false { complete = false }
                return nil
            }
            guard !excluded(line) else { return nil }
            return .init(object: object, lineage: line, input: input)
        }
        return MeetingSnapshot(apps: apps, streams: streams, hintAttributionComplete: complete)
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

    var isKnown: Bool {
        guard let input, let output, let available else { return false }
        return available.contains(input) && available.contains(output)
    }
}

extension MeetingDevices {
    init(excluding aggregate: AudioObjectID?) {
        let input = property(hal, kAudioHardwarePropertyDefaultInputDevice, AudioObjectID(0))
        let output = property(hal, kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(0))
        self.input = input == aggregate ? nil : input
        self.output = output == aggregate ? nil : output
        available = objects(kAudioHardwarePropertyDevices)?.filter { $0 != 0 && $0 != aggregate }.sorted()
    }
}

struct MeetingInputPin: Equatable {
    let uid: String
    let transport: UInt32
    var bluetooth: Bool {
        transport == kAudioDeviceTransportTypeBluetooth || transport == kAudioDeviceTransportTypeBluetoothLE
    }

    var physical: Bool {
        bluetooth || [kAudioDeviceTransportTypeBuiltIn, kAudioDeviceTransportTypeUSB, kAudioDeviceTransportTypePCI,
                      kAudioDeviceTransportTypeFireWire, kAudioDeviceTransportTypeThunderbolt,
                      kAudioDeviceTransportTypeHDMI, kAudioDeviceTransportTypeDisplayPort].contains(transport)
    }

    func mayOpen(approval: Self?) -> Bool { physical && (!bluetooth || approval == self) }
}

struct MeetingInput: Equatable {
    let object: AudioObjectID
    let uid: String
    let label: String
    let transport: UInt32
    var pin: MeetingInputPin { MeetingInputPin(uid: uid, transport: transport) }

    func isLive() -> Bool {
        object != 0 && property(object, kAudioDevicePropertyDeviceIsAlive, UInt32(0)) == 1 &&
            property(object, kAudioDevicePropertyTransportType, UInt32(0)) == transport &&
            stringProperty(object, kAudioDevicePropertyDeviceUID) == uid
    }

    static func label(_ raw: String, suffix: String = "") -> String {
        let cleaned = raw.unicodeScalars.prefix(512).map { scalar in
            (scalar == "\u{200c}" || scalar == "\u{200d}" ||
                ![.control, .format, .lineSeparator, .paragraphSeparator].contains(scalar.properties.generalCategory))
                ? String(scalar) : " "
        }.joined().split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return String(String.UnicodeScalarView(cleaned.unicodeScalars.prefix(80 - suffix.unicodeScalars.count))) + suffix
    }
}

private func meetingBrowserMicName(_ name: String) -> String {
    name.precomposedStringWithCanonicalMapping.replacingOccurrences(of: #" \((?:Built-in|[0-9a-f]{4}:[0-9a-f]{4})\)$"#,
        with: "", options: [.regularExpression, .caseInsensitive])
}

struct MeetingInputInventory {
    struct Direction {
        let input: Bool?
        let output: Bool?
    }

    let topology: MeetingDevices
    let inputs: [MeetingInput]
    let unresolvedUIDs: Set<String?> // nil means an unreadable device whose UID is unknown.
    let outputTransport: UInt32?
    let directions: [AudioObjectID: Direction]

    // Full names of every input, including devices that are not eligible for the native menu.
    // An incomplete inventory cannot establish a unique correspondence with Chromium.
    var browserNames: [AudioObjectID: [String]]? = nil

    var defaultInput: MeetingInput? { inputs.first { $0.object == topology.input } }

    func browserBinding(_ pin: MeetingInputPin?) -> [String]? {
        guard let input = resolve(pin), !input.pin.bluetooth, unresolvedUIDs.isEmpty,
              let browserNames, let names = browserNames[input.object], !names.isEmpty,
              names.allSatisfy({ name in !browserNames.contains { $0.key != input.object && $0.value.contains {
                  meetingBrowserMicName($0) == meetingBrowserMicName(name)
              } } }) else { return nil }
        return names
    }

    func resolve(_ pin: MeetingInputPin?) -> MeetingInput? { inputs.first { $0.pin == pin } }

    func mayHaveUnreadableInput(uid: String) -> Bool { unresolvedUIDs.contains(nil) || unresolvedUIDs.contains(uid) }

    func confirmsLoss(of pin: MeetingInputPin?) -> Bool {
        guard let pin, resolve(pin) == nil else { return false }
        return !mayHaveUnreadableInput(uid: pin.uid) || inputs.contains { $0.uid == pin.uid }
    }

    func suggested(_ app: MeetingApp?, snapshot: MeetingSnapshot, excluding aggregate: AudioObjectID?) -> MeetingInput? {
        guard let app, let processObjects = snapshot.hintObjects(for: app) else { return nil }
        return hint(processObjects: processObjects, excluding: aggregate) { object in
            var addr = address(kAudioProcessPropertyDevices, kAudioObjectPropertyScopeInput)
            let scoped = AudioObjectHasProperty(object, &addr)
            return objects(kAudioProcessPropertyDevices, object: object,
                           scope: scoped ? kAudioObjectPropertyScopeInput : kAudioObjectPropertyScopeGlobal)
                .map { ($0, scoped) }
        }
    }

    func hint(processObjects: [AudioObjectID], excluding aggregate: AudioObjectID?,
              read: (AudioObjectID) -> ([AudioObjectID], Bool)?) -> MeetingInput? {
        var candidate: AudioObjectID?
        for object in processObjects {
            guard let (devices, scoped) = read(object) else { return nil }
            var found = false
            for device in devices where device != aggregate {
                guard let direction = directions[device] else { return nil }
                if !scoped, direction.input == false, direction.output == true { continue }
                guard direction.input == true, direction.output == false,
                      candidate == nil || candidate == device else { return nil }
                candidate = device
                found = true
            }
            if !found { return nil }
        }
        return inputs.first { $0.object == candidate }
    }
}

// Metadata is read only on the observation/commit paths. Cache names independently of topology.
struct MeetingInputReader {
    private var labels = [AudioObjectID: (uid: String, label: String)]()
    private var refreshAt: TimeInterval = 0

    mutating func read(excluding aggregate: AudioObjectID?) -> MeetingInputInventory? {
        let topology = MeetingDevices(excluding: aggregate)
        guard let available = topology.available else { return nil }
        let now = ProcessInfo.processInfo.systemUptime
        if now >= refreshAt { labels.removeAll(keepingCapacity: true); refreshAt = now + 2 }
        let outputTransport = topology.output.flatMap { property($0, kAudioDevicePropertyTransportType, UInt32(0)) }
        var unresolvedUIDs = Set<String?>()
        var directions = [AudioObjectID: MeetingInputInventory.Direction]()
        var counts = [String: Int]()
        var names = [AudioObjectID: (uid: String, label: String)]()
        var inputs = [MeetingInput]()
        var browserNames = [AudioObjectID: [String]]()
        var browserComplete = true
        for object in Set(available).sorted() {
            let alive = property(object, kAudioDevicePropertyDeviceIsAlive, UInt32(0))
            guard alive != 0 else { continue }
            let uid: String? = stringProperty(object, kAudioDevicePropertyDeviceUID).flatMap { value in
                value.utf8.count <= 1024 && !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                    value.rangeOfCharacter(from: .controlCharacters) == nil ? value : nil
            }
            guard alive == 1 else { unresolvedUIDs.insert(uid); continue }
            let input = hasChannels(object, scope: kAudioObjectPropertyScopeInput)
            let output = hasChannels(object, scope: kAudioObjectPropertyScopeOutput)
            directions[object] = .init(input: input, output: output)
            if input != false {
                // Chromium lists physical and virtual inputs by the full CoreAudio device name.
                if input == true, let name = stringProperty(object, kAudioObjectPropertyName), name.utf8.count <= 1024,
                   !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                   name.rangeOfCharacter(from: .controlCharacters) == nil {
                    browserNames[object] = [name]
                } else { browserComplete = false }
            }
            guard let uid else {
                if input != false { unresolvedUIDs.insert(nil) }
                continue
            }
            counts[uid, default: 0] += 1
            guard input != false else { continue }
            guard let input, let transport = property(object, kAudioDevicePropertyTransportType, UInt32(0)) else {
                unresolvedUIDs.insert(uid); continue
            }
            guard input, MeetingInputPin(uid: uid, transport: transport).physical else { continue }
            let label = labels[object].flatMap { $0.uid == uid ? $0.label : nil }
                ?? MeetingInput.label(browserNames[object]?.first ?? stringProperty(object, kAudioObjectPropertyName) ?? "")
            names[object] = (uid, label)
            inputs.append(MeetingInput(object: object, uid: uid, label: label, transport: transport))
        }
        labels = names
        return MeetingInputInventory(topology: topology, inputs: meetingUniqueInputs(inputs, counts: counts),
                                     unresolvedUIDs: unresolvedUIDs, outputTransport: outputTransport, directions: directions,
                                     browserNames: browserComplete ? browserNames : nil)
    }

    private func hasChannels(_ object: AudioObjectID, scope: AudioObjectPropertyScope) -> Bool? {
        guard let streams = objects(kAudioDevicePropertyStreams, object: object, scope: scope) else { return nil }
        for stream in streams {
            guard let format = property(stream, kAudioStreamPropertyVirtualFormat, AudioStreamBasicDescription()) else { return nil }
            if format.mChannelsPerFrame > 0 { return true }
        }
        return false
    }
}

func meetingUniqueInputs(_ inputs: [MeetingInput], counts: [String: Int]) -> [MeetingInput] {
    meetingNamedInputs(inputs.filter { counts[$0.uid] == 1 })
}

private func meetingNamedInputs(_ inputs: [MeetingInput]) -> [MeetingInput] {
    let counts = Dictionary(grouping: inputs, by: \.label).mapValues(\.count)
    var ordinals = [String: Int]()
    return inputs.sorted { $0.uid < $1.uid }.map { input in
        ordinals[input.label, default: 0] += 1
        let ordinal = ordinals[input.label, default: 1]
        let label = input.label.isEmpty ? "Microphone \(ordinal)" : MeetingInput.label(input.label,
            suffix: (counts[input.label] ?? 0) > 1 ? " (\(ordinal))" : "")
        return MeetingInput(object: input.object, uid: input.uid, label: label, transport: input.transport)
    }.sorted {
        let order = $0.label.localizedStandardCompare($1.label)
        return order == .orderedSame ? $0.uid < $1.uid : order == .orderedAscending
    }
}

enum MeetingAudioError: String, Error {
    case microphone = "MICROPHONE_DENIED", systemAudio = "SYSTEM_AUDIO_DENIED", app = "APP_EXITED"
    case unavailable = "DEVICE_UNAVAILABLE", failed = "CAPTURE_FAILED"
}

struct MeetingMicFormat: Equatable, Sendable {
    let sampleRate: Double
    let channels: [Int]

    init?(_ streams: [AudioStreamBasicDescription]) {
        guard let rate = streams.first?.mSampleRate, (8_000...384_000).contains(rate), streams.count <= 32 else { return nil }
        let channels = streams.map { Int($0.mChannelsPerFrame) }
        guard (1...32).contains(channels.reduce(0, +)), zip(streams, channels).allSatisfy({ stream, count in
            let ignored = kAudioFormatFlagIsNonMixable | (count == 1 ? kAudioFormatFlagIsNonInterleaved : 0)
            return count > 0 && stream.mSampleRate == rate && stream.mFormatID == kAudioFormatLinearPCM &&
                stream.mFormatFlags & ~ignored == kAudioFormatFlagsNativeFloatPacked && stream.mBitsPerChannel == 32 &&
                stream.mFramesPerPacket == 1 && stream.mBytesPerFrame == count * 4 && stream.mBytesPerPacket == count * 4
        }) else { return nil }
        sampleRate = rate
        self.channels = channels
    }

    static func read(_ device: AudioObjectID) -> Self? {
        guard let streams = objects(kAudioDevicePropertyStreams, object: device, scope: kAudioObjectPropertyScopeInput),
              (1...32).contains(streams.count) else { return nil }
        let formats = streams.compactMap { property($0, kAudioStreamPropertyVirtualFormat, AudioStreamBasicDescription()) }
        return formats.count == streams.count ? Self(formats) : nil
    }

    var mono: AVAudioFormat? { AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1) }
}

// Callback data is copied into a bounded inbox. Converters and speech gates run on the helper's main loop.
final class MeetingAudioInbox: @unchecked Sendable {
    static let maxCallbackFrames = 16_384
    private let lock = NSLock()
    private let format: AVAudioFormat
    typealias Chunk = (pcm: AVAudioPCMBuffer, startedAtMs: Int64, hostTimeSec: Double?)
    private var queued = [Chunk]()
    private var frames = 0
    private enum State { case waiting, accepting, sealed }
    private var state: State

    init(_ format: AVAudioFormat, accepting: Bool = true) {
        self.format = format
        state = accepting ? .accepting : .waiting
    }

    func activate() {
        lock.lock()
        if state == .waiting { state = .accepting }
        lock.unlock()
    }

    func push(_ audio: UnsafePointer<AudioBufferList>, timestamp: AudioTimeStamp, mic: MeetingMicFormat? = nil) {
        push(audio, hostTime: timestamp.mHostTime, hostTimeValid: timestamp.mFlags.contains(.hostTimeValid), mic: mic)
    }

    func push(_ audio: UnsafePointer<AudioBufferList>, hostTime: UInt64, hostTimeValid: Bool = true,
              mic: MeetingMicFormat? = nil) {
        guard lock.try() else { return }
        defer { lock.unlock() }
        guard state == .accepting else { return }
        let source = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: audio))
        let stride: Int, first: AudioBuffer?
        if let mic {
            guard source.count == mic.channels.count else { return }
            first = zip(source, mic.channels).first { buffer, width in
                buffer.mNumberChannels == width && buffer.mData != nil && buffer.mDataByteSize >= width * 4
            }?.0
            stride = Int(first?.mNumberChannels ?? 0) * 4
        } else {
            first = source.first
            stride = Int(format.streamDescription.pointee.mBytesPerFrame)
        }
        guard let first, stride > 0 else { return }
        let count = Int(first.mDataByteSize) / stride
        guard count > 0, count <= Self.maxCallbackFrames, frames + count <= Int(format.sampleRate * 2),
              let copy = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)) else { return }
        copy.frameLength = AVAudioFrameCount(count)
        if let mic {
            guard let mono = copy.floatChannelData?[0] else { return }
            mono.initialize(repeating: 0, count: count)
            var channels = 0
            for (buffer, width) in zip(source, mic.channels) {
                guard let data = buffer.mData, buffer.mNumberChannels == width,
                      buffer.mDataByteSize >= count * width * 4 else { continue }
                let samples = data.assumingMemoryBound(to: Float.self)
                for frame in 0..<count {
                    for channel in 0..<width { mono[frame] += samples[frame * width + channel] }
                }
                channels += width
            }
            // Keep stereo gain without burying one active input on a wide interface.
            let scale: Float = channels <= 1 ? 1 : 0.5
            for frame in 0..<count { mono[frame] = mono[frame].isFinite ? max(-1, min(1, mono[frame] * scale)) : 0 }
        } else {
            let destination = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
            guard source.count == destination.count else { return }
            for (from, to) in zip(source, destination) {
                guard let src = from.mData, let dst = to.mData, from.mDataByteSize >= to.mDataByteSize else { return }
                memcpy(dst, src, Int(to.mDataByteSize))
            }
        }
        let now = Date().timeIntervalSince1970
        // Preserve the wire clock's raw-stamp projection; only the echo reference requires the validity flag.
        let host = hostTime == 0 ? nil : AVAudioTime.seconds(forHostTime: hostTime)
        let age = host.map { AVAudioTime.seconds(forHostTime: mach_absolute_time()) - $0 } ?? Double(count) / format.sampleRate
        queued.append((copy, Int64((now - max(0, age)) * 1000), hostTimeValid ? host : nil))
        frames += count
    }

    func pushMic(_ samples: [Float], count: Int, offset: Int = 0, host: Double, now: Double) {
        lock.lock()
        defer { lock.unlock() }
        guard state == .accepting, count > 0, frames + count <= Int(format.sampleRate * 2),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)),
              let mono = buffer.floatChannelData?[0] else { return }
        buffer.frameLength = AVAudioFrameCount(count)
        samples.withUnsafeBufferPointer { mono.update(from: $0.baseAddress!.advanced(by: offset), count: count) }
        let stamp = Date().timeIntervalSince1970 + min(0, host - now)
        queued.append((buffer, Int64(stamp * 1000), host))
        frames += count
    }

    func take() -> [Chunk] {
        lock.lock()
        defer { lock.unlock() }
        let batch = queued
        queued = []
        frames = 0
        return batch
    }

    func seal(discard: Bool) {
        lock.lock()
        state = .sealed
        if discard { queued = []; frames = 0 }
        lock.unlock()
    }
}

final class MeetingSource {
    let inbox: MeetingAudioInbox
    private let converter: AVAudioConverter
    private let output: AVAudioPCMBuffer
    private var gate = MeetingStretcher()
    private var meter: MeetingMeter?
    var observePCM: (([Int16], Double?) -> Void)?
    var preprocess: MeetingStretcher.Preprocess?
    private var inputFrames = 0, outputFrames = 0
    private var nextInputHost: Double?
    private var outputClock: Double?
    private var trustedFrom = 0
    let external: Bool
    var hasSignal: Bool { meter?.hasSignal == true }

    func beginMeter(now: TimeInterval) { meter = MeetingMeter(now: now) }
    func takeMeter(now: TimeInterval) -> MeetingLane {
        let energy = gate.takeEnergy()
        return meter?.take(energy: energy, now: now) ?? MeetingLane()
    }
    var hasPendingSpeech: Bool { gate.hasPendingSpeech }

    init(_ format: AVAudioFormat, accepting: Bool = true, converter: AVAudioConverter? = nil, external: Bool = false) throws {
        guard format.sampleRate >= 8_000, format.sampleRate <= 384_000, (1...32).contains(format.channelCount),
              let pcm = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(MeetingStretcher.rate),
                                      channels: 1, interleaved: true),
              let converter = converter ?? AVAudioConverter(from: format, to: pcm),
              let output = AVAudioPCMBuffer(pcmFormat: pcm, frameCapacity: AVAudioFrameCount(ceil(
                  Double(MeetingAudioInbox.maxCallbackFrames * MeetingStretcher.rate) / format.sampleRate))) else { throw MeetingAudioError.unavailable }
        inbox = MeetingAudioInbox(format, accepting: accepting)
        self.external = external
        self.converter = converter
        converter.downmix = true
        self.output = output
    }

    func drain(_ emit: (MeetingStretch) -> Void) throws {
        for (input, stamp, host) in inbox.take() {
            // A browser-to-HAL handoff seeds the previous producer's capture end.
            // Carry the speech only if HAL starts near it on the same monotonic clock.
            if inputFrames == 0, let boundary = nextInputHost,
               host.map({ (0...Double(MeetingStretcher.maxGapMs) / 1000).contains($0 - boundary) }) != true,
               let prior = gate.finish(includePartial: true) { emit(prior) }
            let ratio = Double(MeetingStretcher.rate) / input.format.sampleRate
            let position = Double(inputFrames) * ratio
            if inputFrames > 0, let host,
               nextInputHost.map({ abs($0 - host) < 0.5 / input.format.sampleRate }) != true {
                // Keep the converter and upload PCM unchanged. Its buffered/filter-overlap samples
                // across a clock break cannot be assigned to the new run of valid timestamps.
                trustedFrom = Int(ceil(position + Double(converter.primeInfo.leadingFrames) * ratio))
            }
            outputClock = host.map { $0 - position / Double(MeetingStretcher.rate) }
            inputFrames += Int(input.frameLength)
            nextInputHost = host.map { $0 + Double(input.frameLength) / input.format.sampleRate }
            try convert(input, atMs: stamp, emit)
        }
    }

    private func convert(_ input: AVAudioPCMBuffer?, atMs: Int64?, _ emit: (MeetingStretch) -> Void) throws {
        var next = input
        var stamp = atMs
        while true {
            var error: NSError?
            output.frameLength = 0
            let status = converter.convert(to: output, error: &error) { _, state in
                if let buffer = next { next = nil; state.pointee = .haveData; return buffer }
                state.pointee = input == nil ? .endOfStream : .noDataNow
                return nil
            }
            guard status != .error else {
                // Invalidate the echo reference now, and don't timestamp any remaining converter tail.
                outputClock = nil
                observePCM?([], nil)
                throw MeetingAudioError.failed
            }
            if let data = output.int16ChannelData?[0], output.frameLength > 0 {
                let samples = Array(UnsafeBufferPointer(start: data, count: Int(output.frameLength)))
                let host = outputFrames >= trustedFrom
                    ? outputClock.map { $0 + Double(outputFrames) / Double(MeetingStretcher.rate) } : nil
                outputFrames += samples.count
                observePCM?(samples, host)
                // The browser packet timeline detects gaps and resets this source before admitting new PCM.
                gate.append(samples, atMs: stamp, hostTimeSec: host, inferGaps: !external, preprocess: preprocess).forEach(emit)
                if let time = stamp { stamp = time + Int64(samples.count * 1000 / MeetingStretcher.rate) }
            }
            if status != .haveData || output.frameLength == 0 { break }
        }
    }

    func breakMicTimeline(_ emit: (MeetingStretch) -> Void) {
        finish(emit)
        converter.reset()
        inputFrames = 0
        outputFrames = 0
        nextInputHost = nil
        outputClock = nil
        trustedFrom = 0
    }

    func finish(_ emit: (MeetingStretch) -> Void) {
        try? drain(emit)
        // Even an empty inbox can leave PCM buffered by the converter. Continue on the gate's clock.
        try? convert(nil, atMs: nil, emit)
        if let stretch = gate.finish(includePartial: external) { emit(stretch) }
    }

    func handoff(to next: MeetingSource, _ emit: (MeetingStretch) -> Void) throws -> Double? {
        try drain(emit)
        try convert(nil, atMs: nil, emit)
        next.gate = gate
        next.meter = meter
        if external { next.nextInputHost = nextInputHost }
        return nextInputHost ?? (inputFrames > 0 ? AVAudioTime.seconds(forHostTime: mach_absolute_time()) : nil)
    }
}

final class MeetingAudio {
    let id = UUID()
    private var runningRemote = false
    private var tap = AudioObjectID(kAudioObjectUnknown)
    private(set) var aggregate = AudioObjectID(kAudioObjectUnknown)
    private var io: AudioDeviceIOProcID?
    private var micIO: AudioDeviceIOProcID?
    var mic: MeetingSource?
    private var remote: MeetingSource?
    private var micFormat: MeetingMicFormat?
    private var remoteFormat: AVAudioFormat?
    private(set) var boundInput: MeetingInput?
    var remoteHasSignal: Bool { remote?.hasSignal ?? false }
    private let bleed: MeetingBleedGate?
    var browser: MeetingBrowserLane?
    private var playback: MeetingPlaybackRoute?
    private var playbackOutput: (() -> MeetingPlaybackRoute?)?
    private var nativeGate = false
    private var speakerOutput: () -> AudioObjectID?
    let monotonicNow: () -> Double

    init(mic: MeetingSource? = nil, remote: MeetingSource? = nil, bleedEnabled: Bool = true,
         speakerOutput: @escaping () -> AudioObjectID? = { nil },
         playbackOutput: (() -> MeetingPlaybackRoute?)? = nil,
         monotonicNow: @escaping () -> Double = { AVAudioTime.seconds(forHostTime: mach_absolute_time()) }) {
        self.mic = mic
        self.remote = remote
        self.bleed = bleedEnabled ? MeetingBleedGate() : nil
        self.speakerOutput = speakerOutput
        self.playbackOutput = playbackOutput
        self.monotonicNow = monotonicNow
        wireBleedGate()
    }

    var nativeMicRunning: Bool { mic?.external == false }
    var playbackRoute: MeetingPlaybackRoute? { playback }
    var observedCoupling: Bool { bleed?.couplingConfirmed == true }

    private func wireBleedGate() {
        guard let bleed else { return }
        remote?.observePCM = { bleed.reference($0, at: $1) }
        mic?.preprocess = { [weak self] pcm, time in
            guard let self else { return (pcm, .pass) }
            let observe = playbackOutput != nil && !nativeGate
            return (pcm, bleed.classify(pcm, at: time, observing: observe))
        }
    }

    func pollPlayback() {
        guard let bleed else { return }
        let now = monotonicNow()
        guard let playbackOutput else {
            bleed.setRoute(speakerOutput(), confirmedAt: now)
            return
        }
        let route = playbackOutput()
        if route != playback {
            playback = route
            // Reset even when a jack change preserves the HAL object ID.
            bleed.setRoute(nil, confirmedAt: now)
        }
        nativeGate = route.map { $0.jack != 1 && MeetingSpeakerRoute.isLoudspeaker(
            transport: $0.transport, sources: $0.sources, streamCount: $0.streams) } ?? false
        let observe = nativeMicRunning && (nativeGate || browser != nil)
        bleed.setRoute(observe ? route?.id : nil, confirmedAt: now)
    }

    func start(scope: [AudioObjectID], input selected: MeetingInput, approval: MeetingInputPin? = nil) throws {
        guard !scope.isEmpty, selected.pin.mayOpen(approval: approval), selected.isLive() else { throw MeetingAudioError.unavailable }
        var started = false
        defer { if !started { _ = close() } }
        let description = CATapDescription(stereoMixdownOfProcesses: scope)
        description.name = "MindRoom Meeting Audio"
        description.isPrivate = true
        description.isExclusive = false
        #if MACOS_SDK_26_OR_LATER
        if #available(macOS 26, *) { description.isProcessRestoreEnabled = false }
        #endif
        description.muteBehavior = .unmuted
        try check(AudioHardwareCreateProcessTap(description, &tap))
        guard let format = tapFormat else { throw MeetingAudioError.unavailable }
        remoteFormat = format
        let remoteSource = try MeetingSource(format, accepting: false)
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
        boundInput = selected
        playbackOutput = { meetingPlaybackRoute(for: scope) }
        wireBleedGate()
        try check(AudioDeviceCreateIOProcIDWithBlock(&io, aggregate, nil) { [inbox = remoteSource.inbox] _, data, stamp, _, _ in
            inbox.push(data, timestamp: stamp.pointee)
        })
        guard let io else { throw MeetingAudioError.unavailable }
        try check(AudioDeviceStart(aggregate, io))
        runningRemote = true
        try startNativeMic()
        remoteSource.beginMeter(now: ProcessInfo.processInfo.systemUptime)
        remoteSource.inbox.activate()
        pollPlayback()
        started = true
    }

    func startNativeMic() throws {
        guard micIO == nil, let selected = boundInput, trustedBinding,
              let layout = MeetingMicFormat.read(selected.object), let mono = layout.mono else { throw MeetingAudioError.unavailable }
        let source = try MeetingSource(mono, accepting: false)
        // Open only the pinned hardware device. For duplex devices HAL provides zeroed output; leave it untouched.
        let status = AudioDeviceCreateIOProcIDWithBlock(&micIO, selected.object, nil) { [inbox = source.inbox] _, data, stamp, _, _ in
            inbox.push(data, timestamp: stamp.pointee, mic: layout)
        }
        guard status == noErr, let micIO else { throw MeetingAudioError.failed }
        guard trustedBinding else {
            AudioDeviceDestroyIOProcID(selected.object, micIO)
            self.micIO = nil
            throw MeetingAudioError.unavailable
        }
        guard AudioDeviceStart(selected.object, micIO) == noErr else {
            AudioDeviceDestroyIOProcID(selected.object, micIO)
            self.micIO = nil
            throw MeetingAudioError.failed
        }
        guard trustedBinding else { stopNativeMic(); throw MeetingAudioError.unavailable }
        mic = source
        micFormat = layout
        wireBleedGate()
        source.beginMeter(now: ProcessInfo.processInfo.systemUptime)
        source.inbox.activate()
    }

    func stopNativeMic() {
        if let micIO, let boundInput {
            AudioDeviceStop(boundInput.object, micIO)
            AudioDeviceDestroyIOProcID(boundInput.object, micIO)
            self.micIO = nil
        }
        micFormat = nil
    }

    func finishMic(_ final: (String, MeetingStretch) -> Void) {
        mic?.inbox.seal(discard: false)
        stopNativeMic()
        mic?.finish { final("self", $0) }
        mic = nil
    }

    func handoffMic(to next: MeetingSource, _ emit: (String, MeetingStretch) -> Void) throws -> Double? {
        guard let mic, nativeMicRunning else { return nil }
        mic.inbox.seal(discard: false)
        stopNativeMic()
        let end = try mic.handoff(to: next) { emit("self", $0) }
        self.mic = next
        return end
    }

    var trustedBinding: Bool { boundInput?.isLive() == true }

    private var tapFormat: AVAudioFormat? {
        property(tap, kAudioTapPropertyFormat, AudioStreamBasicDescription()).flatMap {
            AVAudioFormat(streamDescription: [$0])
        }
    }

    var formatsCurrent: Bool {
        guard let boundInput, let remoteFormat, tapFormat == remoteFormat else { return false }
        return micFormat == nil || MeetingMicFormat.read(boundInput.object) == micFormat
    }

    func takeMeters(now: TimeInterval) -> (mic: MeetingLane, remote: MeetingLane) {
        (mic?.takeMeter(now: now) ?? MeetingLane(), remote?.takeMeter(now: now) ?? MeetingLane())
    }

    private func check(_ status: OSStatus) throws {
        guard status != noErr else { return }
        // HAL can report an explicit permission failure, but has no public TCC preflight API.
        if status == kAudioDevicePermissionsError || status == 0x7065726d { throw MeetingAudioError.systemAudio }
        throw MeetingAudioError.unavailable
    }

    func drainRemote(_ emit: (String, MeetingStretch) -> Void) throws {
        try remote?.drain { emit("remote", $0) }
    }

    func drain(binding: MeetingMicBinding? = nil, _ emit: (String, MeetingStretch) -> Void) throws {
        pollPlayback()
        do {
            try drainRemote(emit)
        } catch {
            // The failed converter invalidated the reference. Give the mic its normal cut before recovery discards it.
            try? mic?.drain { emit("self", $0) }
            throw error
        }
        do {
            if let browser {
                try browser.update(binding, audio: self, emitAudio: emit)
                try browser.drain(into: self, emit)
            }
            try mic?.drain { emit("self", $0) }
        } catch { throw MeetingMicFailure() }
    }

    func close(final: ((String, MeetingStretch) -> Void)? = nil, discardMic: Bool = false, browserBinding: () -> MeetingMicBinding? = { nil },
               waitForMicTail: Bool = false, afterSealing: () -> Void = {}) -> Bool {
        let cutoff = monotonicNow()
        remote?.inbox.seal(discard: final == nil)
        let keepMic = final != nil && !discardMic
        if nativeMicRunning || !keepMic { mic?.inbox.seal(discard: !keepMic) }
        // A discarding lane reports only already-qualified speech, without draining its PCM.
        let discardedSpeech = (!keepMic && mic?.hasPendingSpeech == true) || (final == nil && remote?.hasPendingSpeech == true)
        // Present Stop before any teardown, converter drain, or bounded mic wait.
        afterSealing()
        let drainBrowser = keepMic && mic?.external == true && browser?.isOpen(for: browserBinding) == true
        if keepMic, micIO != nil || browser == nil { pollPlayback() }
        stopNativeMic()
        if let io {
            if runningRemote { AudioDeviceStop(aggregate, io); runningRemote = false }
            AudioDeviceDestroyIOProcID(aggregate, io)
            self.io = nil
        }
        if aggregate != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(aggregate); aggregate = kAudioObjectUnknown }
        if tap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tap); tap = kAudioObjectUnknown }
        if let final {
            remote?.finish { final("remote", $0) }
            if drainBrowser { try? browser?.drain(into: self, cutoff: cutoff, waitForTail: waitForMicTail, final) }
        }
        browser?.revoke(waitForClose: false)
        if keepMic, let final { finishMic(final) }
        bleed?.setRoute(nil, confirmedAt: monotonicNow())
        mic = nil
        remote = nil
        micFormat = nil
        remoteFormat = nil
        boundInput = nil
        return discardedSpeech
    }

    deinit { _ = close() }
}
