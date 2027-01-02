import ApplicationServices
import Foundation

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success ? value : nil
}

func button(_ element: AXUIElement, depth: Int = 0) -> AXUIElement? {
    guard depth < 15 else { return nil }
    if attribute(element, kAXRoleAttribute) as? String == kAXButtonRole,
       attribute(element, kAXTitleAttribute) as? String == "Transcribe",
       attribute(element, kAXEnabledAttribute) as? Bool == true { return element }
    for child in attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
        if let match = button(child, depth: depth + 1) { return match }
    }
    return nil
}

precondition(AXIsProcessTrusted(), "The hosted runner agent lacks Accessibility permission")
let app = AXUIElementCreateApplication(Int32(CommandLine.arguments[1])!)
AXUIElementSetMessagingTimeout(app, 1)
let deadline = ProcessInfo.processInfo.systemUptime + 15
while ProcessInfo.processInfo.systemUptime < deadline {
    for window in attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
        where attribute(window, kAXTitleAttribute) as? String == "Meeting transcription" {
        if let transcribe = button(window) {
            // Opening CoreAudio in the button callback can outlast the normal AX timeout.
            AXUIElementSetMessagingTimeout(app, 8)
            let status = AXUIElementPerformAction(transcribe, kAXPressAction as CFString)
            print("AXPress native Transcribe: \(status.rawValue)")
            exit(status == .success || status == .cannotComplete ? 0 : 1)
        }
    }
    Thread.sleep(forTimeInterval: 0.25)
}
print("No enabled native Transcribe button found")
exit(1)
