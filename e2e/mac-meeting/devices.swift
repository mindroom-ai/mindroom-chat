import CoreAudio
import Foundation

let hal = AudioObjectID(kAudioObjectSystemObject)

func select(_ uid: String, as selector: AudioObjectPropertySelector, rate: Double, usb: Bool = false) {
    var qualifier = "org.example.meeting-check.\(uid)" as CFString
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyTranslateUIDToDevice,
        mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var device = AudioObjectID(0), size = UInt32(MemoryLayout<AudioObjectID>.size)
    let lookup = withUnsafePointer(to: &qualifier) {
        AudioObjectGetPropertyData(hal, &address, UInt32(MemoryLayout<CFString>.size), $0, &size, &device)
    }
    precondition(lookup == noErr && device != 0, "Fixture device \(uid) did not load: \(lookup)")

    address.mSelector = kAudioDevicePropertyNominalSampleRate
    var nominal = 0.0, rateSize = UInt32(MemoryLayout<Double>.size)
    precondition(AudioObjectGetPropertyData(device, &address, 0, nil, &rateSize, &nominal) == noErr && nominal == rate,
                 "Fixture device \(uid) has rate \(nominal), expected \(rate)")
    if usb {
        address.mSelector = kAudioDevicePropertyTransportType
        var transport = UInt32(0), transportSize = UInt32(MemoryLayout<UInt32>.size)
        precondition(AudioObjectGetPropertyData(device, &address, 0, nil, &transportSize, &transport) == noErr &&
                     transport == kAudioDeviceTransportTypeUSB, "Fixture input must look like a physical microphone")
    }
    address.mSelector = selector
    let status = AudioObjectSetPropertyData(hal, &address, 0, nil, size, &device)
    var selected = AudioObjectID(0)
    precondition(status == noErr && AudioObjectGetPropertyData(hal, &address, 0, nil, &size, &selected) == noErr &&
                 selected == device, "Could not select fixture device \(uid): \(status)")
    print("Default \(uid): \(Int(nominal)) Hz")
}

select("mic", as: kAudioHardwarePropertyDefaultInputDevice, rate: 48000, usb: true)
select("speaker", as: kAudioHardwarePropertyDefaultOutputDevice, rate: 44100)
