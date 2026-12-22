// Failure diagnostic only. Never emit audio in place of the real helper.
import AVFoundation
import CoreAudio
import Foundation

let system = AudioObjectID(kAudioObjectSystemObject)
var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice,
    mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
var device: AudioDeviceID = 0
var size = UInt32(MemoryLayout.size(ofValue: device))
let defaultStatus = AudioObjectGetPropertyData(system, &address, 0, nil, &size, &device)
let engine = AVAudioEngine()
let input = engine.inputNode
let unit = input.audioUnit!
let bind = AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &device, size)
print("Selected input \(device) (status \(defaultStatus)), AU CurrentDevice set OSStatus=\(bind)")
print("AVAudioEngine input format \(input.inputFormat(forBus: 0)); output format \(input.outputFormat(forBus: 0))")
input.installTap(onBus: 0, bufferSize: 1024, format: nil) { _, _ in }
do {
    try engine.start()
    print("Standalone AVAudioEngine.start() succeeded")
    Thread.sleep(forTimeInterval: 1)
    engine.stop()
} catch {
    print("Standalone AVAudioEngine.start() threw: \(error as NSError)")
    exit(1)
}
