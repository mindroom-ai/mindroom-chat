import AppKit
import AVFoundation

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let url = Bundle.main.url(forResource: "meeting", withExtension: "wav")!
let player = try AVAudioPlayer(contentsOf: url)
player.numberOfLoops = -1
player.prepareToPlay()
precondition(player.play(), "Could not play the meeting fixture")
try String(ProcessInfo.processInfo.processIdentifier).write(
    toFile: CommandLine.arguments[1], atomically: true, encoding: .utf8)
withExtendedLifetime(player) { app.run() }
