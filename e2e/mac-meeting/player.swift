import AppKit
import AVFoundation
import CoreAudio

func property<T>(_ object: AudioObjectID, _ key: AudioObjectPropertySelector, _ initial: T,
                 scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> T? {
    var address = AudioObjectPropertyAddress(mSelector: key, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    var value = initial, size = UInt32(MemoryLayout<T>.size)
    let status = withUnsafeMutableBytes(of: &value) {
        AudioObjectGetPropertyData(object, &address, 0, nil, &size, $0.baseAddress!)
    }
    return status == noErr && size == MemoryLayout<T>.size ? value : nil
}

func processOutput(_ object: AudioObjectID) -> [AudioObjectID] {
    var address = AudioObjectPropertyAddress(mSelector: kAudioProcessPropertyDevices, mScope: kAudioObjectPropertyScopeOutput,
                                             mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    let stride = UInt32(MemoryLayout<AudioObjectID>.stride)
    guard AudioObjectGetPropertyDataSize(object, &address, 0, nil, &size) == noErr,
          size > 0, size <= 1024, size % stride == 0 else { return [] }
    var values = Array(repeating: AudioObjectID(0), count: Int(size / stride))
    guard values.withUnsafeMutableBytes({ AudioObjectGetPropertyData(object, &address, 0, nil, &size, $0.baseAddress!) }) == noErr,
          size <= values.count * Int(stride) else { return [] }
    return Array(values.prefix(Int(size / stride)))
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let url = Bundle.main.url(forResource: "meeting", withExtension: "wav")!
let player = try AVAudioPlayer(contentsOf: url)
player.numberOfLoops = -1
player.prepareToPlay()
precondition(player.play(), "Could not play the meeting fixture")
let pid = ProcessInfo.processInfo.processIdentifier
try String(pid).write(toFile: CommandLine.arguments[1], atomically: true, encoding: .utf8)
_ = FileManager.default.createFile(atPath: CommandLine.arguments[2], contents: nil)
let log = try FileHandle(forWritingTo: URL(fileURLWithPath: CommandLine.arguments[2]))
let hal = AudioObjectID(kAudioObjectSystemObject)
let timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
    var qualifier = pid
    var object = AudioObjectID(0), size = UInt32(MemoryLayout<AudioObjectID>.size)
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
                                             mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    _ = AudioObjectGetPropertyData(hal, &address, UInt32(MemoryLayout.size(ofValue: qualifier)), &qualifier, &size, &object)
    let output = property(hal, kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(0)) ?? 0
    let outputs = processOutput(object)
    let row: [String: Any] = [
        "atMs": Int64(Date().timeIntervalSince1970 * 1000), "pid": pid, "playing": player.isPlaying,
        "time": player.currentTime, "duration": player.duration, "processObject": object,
        "runningOutput": property(object, kAudioProcessPropertyIsRunningOutput, UInt32(0)) ?? 0,
        "defaultOutput": output, "processOutputs": outputs,
        "outputs": Set(outputs + [output]).sorted().map { id -> [String: Any] in
            ["id": id, "rate": property(id, kAudioDevicePropertyNominalSampleRate, Float64(0)) ?? 0,
             "alive": property(id, kAudioDevicePropertyDeviceIsAlive, UInt32(0)) ?? 0,
             "running": property(id, kAudioDevicePropertyDeviceIsRunningSomewhere, UInt32(0)) ?? 0]
        },
    ]
    if let data = try? JSONSerialization.data(withJSONObject: row) {
        log.write(data + Data([10]))
    }
}
timer.fire()
app.run()
