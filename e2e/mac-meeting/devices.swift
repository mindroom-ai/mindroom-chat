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
for device in devices {
    let name = read(device, kAudioObjectPropertyName, nil as Unmanaged<CFString>?)??.takeRetainedValue() as String? ?? "?"
    let transport = read(device, kAudioDevicePropertyTransportType, UInt32(0)) ?? 0
    let code = String(bytes: [24, 16, 8, 0].map { UInt8(truncatingIfNeeded: transport >> $0) }, encoding: .ascii) ?? "?"
    if name == "Test Microphone", transport == kAudioDeviceTransportTypeUSB,
       streams(device, kAudioObjectPropertyScopeInput) == 1,
       streams(device, kAudioObjectPropertyScopeOutput) == 0 { testMic = device }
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
    guard let output = read(hal, kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(0)), output != 0,
          output != input, streams(output, kAudioObjectPropertyScopeOutput) > 0 else {
        fatalError("No separate default output")
    }
    print("Selected input \(input) (Test Microphone), separate output \(output)")
}
