import ApplicationServices
import Foundation

func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success ? value : nil
}

func trace(_ text: String) {
    FileHandle.standardOutput.write(Data((text + "\n").utf8))
}

func dump(_ element: AXUIElement, depth: Int = 0) {
    guard depth < 10 else { return }
    let keys = [kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXEnabledAttribute]
    let fields = keys.map { key in
        let value = attribute(element, key).map { String(describing: $0) } ?? "-"
        return "\(key)=\(value.debugDescription)"
    }
    trace(String(repeating: "  ", count: depth) + fields.joined(separator: " "))
    for child in attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
        dump(child, depth: depth + 1)
    }
}

func find(_ element: AXUIElement, depth: Int = 0, matching: (AXUIElement) -> Bool) -> AXUIElement? {
    guard depth < 15 else { return nil }
    if matching(element) { return element }
    for child in attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
        if let match = find(child, depth: depth + 1, matching: matching) { return match }
    }
    return nil
}

func locate(_ query: () -> AXUIElement?, tries: Int = 60) -> AXUIElement? {
    for _ in 0..<tries {
        if let element = query() { return element }
        Thread.sleep(forTimeInterval: 0.25)
    }
    return nil
}

let pid = Int32(CommandLine.arguments[1])!
let title = CommandLine.arguments[2]
let app = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(app, 1)
let trusted = AXIsProcessTrusted()
trace("AX trusted=\(trusted); target pid=\(pid); requested button=\(title)")
guard trusted else { exit(1) }
guard let window = locate({
    (attribute(app, kAXWindowsAttribute) as? [AXUIElement] ?? []).first {
        attribute($0, kAXTitleAttribute) as? String == "Meeting transcription"
    }
}) else {
    trace("Could not locate the native Meeting transcription window")
    dump(app)
    exit(1)
}

func fail(_ reason: String, popup: AXUIElement? = nil) -> Never {
    trace(reason)
    trace("Prompt AX dump:")
    dump(window)
    if let popup, let menu = attribute(popup, "AXShownMenuUIElement"), CFGetTypeID(menu) == AXUIElementGetTypeID() {
        trace("Shown menu AX dump:")
        dump(unsafeDowncast(menu, to: AXUIElement.self))
    }
    exit(1)
}

func clickAtCenter(_ element: AXUIElement) -> Bool {
    guard CGPreflightPostEventAccess(),
          let position = attribute(element, kAXPositionAttribute), CFGetTypeID(position) == AXValueGetTypeID(),
          let dimensions = attribute(element, kAXSizeAttribute), CFGetTypeID(dimensions) == AXValueGetTypeID()
    else { return false }
    var point = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(unsafeDowncast(position, to: AXValue.self), .cgPoint, &point),
          AXValueGetValue(unsafeDowncast(dimensions, to: AXValue.self), .cgSize, &size),
          size.width > 0, size.height > 0 else { return false }
    point.x += size.width / 2
    point.y += size.height / 2
    guard let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
          let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left)
    else { return false }
    trace("Mouse click at \(point)")
    down.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.06)
    up.post(tap: .cghidEventTap)
    return true
}

func visibleMenu(_ popup: AXUIElement) -> AXUIElement? {
    if let menu = attribute(popup, "AXShownMenuUIElement"), CFGetTypeID(menu) == AXUIElementGetTypeID() {
        return unsafeDowncast(menu, to: AXUIElement.self)
    }
    return (attribute(popup, kAXChildrenAttribute) as? [AXUIElement] ?? []).first {
        attribute($0, kAXRoleAttribute) as? String == kAXMenuRole
    }
}

let pairs = Array(CommandLine.arguments.dropFirst(3))
for i in stride(from: 0, to: pairs.count, by: 2) {
    let label = pairs[i], prefix = pairs[i + 1]
    guard let popup = locate({ find(window) { element in
        attribute(element, kAXRoleAttribute) as? String == kAXPopUpButtonRole &&
        [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute].contains {
            attribute(element, $0) as? String == label
        }
    } }) else {
        fail("Missing pop-up: \(label)")
    }
    // AXPress succeeded on Select an app but left the destination menu closed on a hosted run.
    let mouse = i > 0
    for attempt in 1...(mouse ? 2 : 1) {
        if mouse {
            guard clickAtCenter(popup) else { fail("Could not mouse-click \(label); PostEvent=\(CGPreflightPostEventAccess())") }
        } else {
            let open = AXUIElementPerformAction(popup, kAXPressAction as CFString)
            trace("AXPress pop-up \(label): \(open.rawValue)")
        }
        guard let item = locate({
            let roots = [visibleMenu(popup), popup, window, app].compactMap { $0 }
            for root in roots {
                if let match = find(root, matching: { element in
                    attribute(element, kAXRoleAttribute) as? String == kAXMenuItemRole &&
                    (attribute(element, kAXTitleAttribute) as? String)?.hasPrefix(prefix) == true
                }) { return match }
            }
            return nil
        }) else {
            fail("Missing option \(prefix) in \(label)", popup: popup)
        }
        if mouse {
            Thread.sleep(forTimeInterval: 0.2)
            guard clickAtCenter(item) else { fail("Could not mouse-click option \(prefix)", popup: popup) }
        } else {
            let pressed = AXUIElementPerformAction(item, kAXPressAction as CFString)
            trace("AXPress menu item \(prefix): \(pressed.rawValue)")
            guard pressed == .success else { fail("AXPress did not select \(prefix)", popup: popup) }
        }
        if locate({
            (attribute(popup, kAXValueAttribute) as? String)?.hasPrefix(prefix) == true && visibleMenu(popup) == nil
                ? popup : nil
        }, tries: 16) != nil {
            trace("Selected \(attribute(popup, kAXValueAttribute) as? String ?? "-"); \(label) menu closed")
            Thread.sleep(forTimeInterval: 0.25)
            break
        }
        // A hosted run closed the menu after the physical click without changing the placeholder.
        // Retry only that state, not an unexpected selection or a menu that is still open.
        guard mouse, attempt == 1, visibleMenu(popup) == nil,
              attribute(popup, kAXValueAttribute) as? String == label else {
            fail("Selection not committed or menu still open in \(label)", popup: popup)
        }
        trace("\(label) closed without selecting \(prefix); retrying the same physical choice once")
    }
}

guard let button = locate({ find(window) { element in
    attribute(element, kAXRoleAttribute) as? String == kAXButtonRole &&
    attribute(element, kAXTitleAttribute) as? String == title &&
    attribute(element, kAXEnabledAttribute) as? Bool == true
} }) else {
    fail("No enabled native \(title) button found")
}
// CoreAudio opens synchronously in the click callback; allow slow hosted HAL setup.
AXUIElementSetMessagingTimeout(app, 8)
let status = AXUIElementPerformAction(button, kAXPressAction as CFString)
trace("AXPress native \(title): \(status.rawValue)")
guard status == .success || status == .cannotComplete else { fail("AXPress did not activate \(title)") }
