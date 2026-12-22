import ApplicationServices
import Foundation

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success ? value : nil
}

func find(_ element: AXUIElement, _ title: String, depth: Int = 0) -> AXUIElement? {
    guard depth < 15 else { return nil }
    if attribute(element, kAXRoleAttribute) as? String == kAXButtonRole,
       attribute(element, kAXTitleAttribute) as? String == title,
       attribute(element, kAXEnabledAttribute) as? Bool == true { return element }
    for child in attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
        if let match = find(child, title, depth: depth + 1) { return match }
    }
    return nil
}

let pid = Int32(CommandLine.arguments[1])!
let title = CommandLine.arguments[2]
let app = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(app, 1)
let trusted = AXIsProcessTrusted()
print("AX trusted=\(trusted); target pid=\(pid); requested button=\(title)")
guard trusted else { exit(1) }
for _ in 0..<60 {
    let windows = attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
    for window in windows where attribute(window, kAXTitleAttribute) as? String == "Meeting transcription" {
        if let button = find(window, title) {
            let status = AXUIElementPerformAction(button, kAXPressAction as CFString)
            print("AXPress native \(title): \(status.rawValue)")
            exit(status == .success ? 0 : 1)
        }
    }
    Thread.sleep(forTimeInterval: 0.25)
}
print("No enabled native \(title) button found; AXWindows: \(String(describing: attribute(app, kAXWindowsAttribute)))")
exit(1)
