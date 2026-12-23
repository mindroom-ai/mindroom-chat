import AVFoundation
import CoreAudio
import Foundation

let hal = AudioObjectID(kAudioObjectSystemObject)

func read<T>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ initial: T,
             _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> T? {
    var address = AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    var value = initial, size = UInt32(MemoryLayout<T>.size)
    return withUnsafeMutableBytes(of: &value) {
        AudioObjectGetPropertyData(object, &address, 0, nil, &size, $0.baseAddress!)
    } == noErr ? value : nil
}

func streams(_ object: AudioObjectID, _ scope: AudioObjectPropertyScope) -> Int {
    var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: scope,
                                             mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    AudioObjectGetPropertyDataSize(object, &address, 0, nil, &size)
    return Int(size) / MemoryLayout<AudioObjectID>.size
}

var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal,
                                         mElement: kAudioObjectPropertyElementMain)
var size: UInt32 = 0
let status = AudioObjectGetPropertyDataSize(hal, &address, 0, nil, &size)
var devices = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
AudioObjectGetPropertyData(hal, &address, 0, nil, &size, &devices)
print("status \(status), \(devices.count) devices, microphone authorization \(AVCaptureDevice.authorizationStatus(for: .audio).rawValue)")
print("default input \(read(hal, kAudioHardwarePropertyDefaultInputDevice, AudioObjectID(0)) ?? 0), " +
    "output \(read(hal, kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(0)) ?? 0)")
var testMic: AudioObjectID?
var testSpeaker: AudioObjectID?
var testSpeaker48: AudioObjectID?
for device in devices {
    let name = read(device, kAudioObjectPropertyName, nil as Unmanaged<CFString>?)??.takeRetainedValue() as String? ?? "?"
    let transport = read(device, kAudioDevicePropertyTransportType, UInt32(0)) ?? 0
    let code = String(bytes: [24, 16, 8, 0].map { UInt8(truncatingIfNeeded: transport >> $0) }, encoding: .ascii) ?? "?"
    if name == "Test Microphone", transport == kAudioDeviceTransportTypeUSB,
       streams(device, kAudioObjectPropertyScopeInput) == 1,
       streams(device, kAudioObjectPropertyScopeOutput) == 0 { testMic = device }
    if name == "Test Speaker", streams(device, kAudioDevicePropertyScopeInput) == 0,
       streams(device, kAudioDevicePropertyScopeOutput) == 1 { testSpeaker = device }
    if name == "Test Speaker 48" { testSpeaker48 = device }
    let rate = read(device, kAudioDevicePropertyNominalSampleRate, Float64(0)) ?? 0
    print("\(device) \(name) rate=\(rate) transport=\(code) in=\(streams(device, kAudioObjectPropertyScopeInput)) " +
        "out=\(streams(device, kAudioObjectPropertyScopeOutput))")
}

if CommandLine.arguments.contains("--select-fixture") {
    guard var input = testMic else { fatalError("The USB fixture microphone did not load") }
    var property = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice,
        mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    let result = AudioObjectSetPropertyData(hal, &property, 0, nil, UInt32(MemoryLayout.size(ofValue: input)), &input)
    guard result == noErr, read(hal, kAudioHardwarePropertyDefaultInputDevice, AudioObjectID(0)) == input else {
        fatalError("Could not select Test Microphone: \(result)")
    }
    if CommandLine.arguments.contains("--fixture-output") { selectOutput(testSpeaker, rate: 44100) }
    guard let output = read(hal, kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(0)), output != 0,
          output != input, streams(output, kAudioObjectPropertyScopeOutput) > 0 else {
        fatalError("No separate default output")
    }
    let inputRate = read(input, kAudioDevicePropertyNominalSampleRate, Float64(0)) ?? 0
    let outputRate = read(output, kAudioDevicePropertyNominalSampleRate, Float64(0)) ?? 0
    if let expected = ProcessInfo.processInfo.environment["FIXTURE_SAMPLE_RATE"].flatMap(Double.init) {
        precondition(inputRate == expected && outputRate == 44100, "Unexpected input/output rates")
    }
    print("Selected input \(input) (Test Microphone) at \(inputRate), separate output \(output) at \(outputRate)")
}

func selectOutput(_ speaker: AudioObjectID?, rate: Double) {
    guard var speaker else { fatalError("The test speaker did not load") }
    var property = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice,
        mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    let result = AudioObjectSetPropertyData(hal, &property, 0, nil, UInt32(MemoryLayout.size(ofValue: speaker)), &speaker)
    guard result == noErr, read(hal, kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(0)) == speaker,
          read(speaker, kAudioDevicePropertyNominalSampleRate, Float64(0)) == rate else {
        fatalError("Could not select output at \(rate): \(result)")
    }
    print("Selected default output \(speaker) at \(rate)")
}
if CommandLine.arguments.contains("--output-48") { selectOutput(testSpeaker48, rate: 48000) }
if CommandLine.arguments.contains("--output-44") { selectOutput(testSpeaker, rate: 44100) }

if CommandLine.arguments.contains("--mic-48") || CommandLine.arguments.contains("--mic-44") {
    guard let input = testMic else { fatalError("No test mic") }
    var property = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyNominalSampleRate,
        mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var rate: Float64 = CommandLine.arguments.contains("--mic-44") ? 44100 : 48000
    let result = AudioObjectSetPropertyData(input, &property, 0, nil, UInt32(MemoryLayout.size(ofValue: rate)), &rate)
    guard result == noErr else { fatalError("Could not change microphone rate: \(result)") }
    for _ in 0..<60 {
        if read(input, kAudioDevicePropertyNominalSampleRate, Float64(0)) == rate {
            var stream = AudioObjectID(0), size = UInt32(MemoryLayout<AudioObjectID>.size)
            var streams = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams,
                mScope: kAudioObjectPropertyScopeInput, mElement: kAudioObjectPropertyElementMain)
            if AudioObjectGetPropertyData(input, &streams, 0, nil, &size, &stream) == noErr,
               read(stream, kAudioStreamPropertyVirtualFormat, AudioStreamBasicDescription())?.mSampleRate == rate {
                print("Microphone \(input) nominal and virtual input rate now \(rate)")
                exit(0)
            }
        }
        Thread.sleep(forTimeInterval: 0.1)
    }
    fatalError("Microphone did not expose the requested nominal and stream rates")
}
