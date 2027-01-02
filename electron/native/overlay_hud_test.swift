import AppKit
import QuartzCore

// No NSApplication, screens, NSEvents, input monitors or windows in these tests.
@MainActor
private final class Fixture: OverlaySurface {
    let id = "00112233-4455-4677-8899-aabbccddeeff"
    var ids = [31, 32, 33]
    var stopWindows: [CGWindowID] = []
    var events: [[String: Any]] = []
    var layers: [String: () -> Void] = [:]
    var timers: [(delay: Int, fire: () -> Void)] = []
    var cancelled: [Int] = []
    var decision: ((Bool) -> Void)?
    var refuse = false
    var now = 100.0
    lazy var session: OverlaySession = {
        let result = OverlaySession(surface: self) { [unowned self] event in
            if event["type"] as? String == "confirm_result", event["requestId"] as? String == id {
                check(decision == nil, "result must follow orderOut")
            }
            events.append(event)
        }
        result.now = { [unowned self] in now }
        result.schedule = { [unowned self] delay, fire in
            let index = timers.count
            timers.append((delay, fire))
            return { [unowned self] in cancelled.append(index) }
        }
        return result
    }()

    func prepare() -> [Int] {
        check(layers.isEmpty && decision == nil, "tear down before changing windows")
        return ids
    }
    func add(_ draw: Draw, dismiss: @escaping () -> Void) -> Bool {
        if refuse { return false }
        layers[draw.id] = dismiss
        return true
    }
    func remove(_ id: String, animated: Bool) { layers[id] = nil }
    func show(_ prompt: Confirmation, decide: @escaping (Bool) -> Void) -> Bool {
        if refuse { return false }
        decision = decide
        return true
    }
    func hideConfirmation() { decision = nil }
    func send(_ line: String) { session.receive(Data(line.utf8)) }
    func draw(_ name: String, ttl: Int = 3000) {
        send(#"{"type":"draw","id":"\#(name)","ttlMs":\#(ttl),"primitives":[{"kind":"circle","cx":1,"cy":1,"r":8,"color":"blue"}]}"#)
    }
    func show(_ request: String? = nil, timeout: Int = 15000) {
        send(#"{"type":"confirm_show","requestId":"\#(request ?? id)","x":40,"y":55,"summary":"Click Format in Charts","timeoutMs":\#(timeout)}"#)
    }
    func expect(_ expected: [String: Any]) {
        check(NSDictionary(dictionary: events.removeFirst()).isEqual(to: expected), "expected \(expected)")
    }
    func failed(_ name: String) { expect(["type": "annotation_dismissed", "id": name, "reason": "failed"]) }
    func result(_ value: String, _ request: String? = nil) {
        expect(["type": "confirm_result", "requestId": request ?? id, "decision": value])
    }
}

private func check(_ condition: @autoclosure () -> Bool, _ why: String, line: UInt = #line) {
    if !condition() {
        FileHandle.standardError.write(Data("FAIL: line \(line): \(why)\n".utf8))
        exit(1)
    }
}

@main
@MainActor
private enum OverlayTests {
    static func main() throws {
        topology()
        stopSafety()
        annotations()
        confirmations()
        clickProvenance()
        try geometryAndRendering()
        offscreenPills()
        print("Overlay HUD tests passed: topology, NDJSON, lifetime, consent, physical click gate, geometry, offscreen layers")
    }

    static func topology() {
        for ids in [[], [0, 2, 3], [1, 1, 2], [-1, 2, 3], [1, 2, Int(UInt32.max) + 1], Array(1...33)] {
            let hud = Fixture()
            hud.ids = ids
            check(!hud.session.install() && hud.events.isEmpty, "invalid exclusion ids")
        }
        let hud = Fixture()
        check(hud.session.install(), "initial windows")
        hud.expect(["type": "overlay_windows", "windowIds": [31, 32, 33]])
        hud.draw("g")
        hud.expect(["type": "annotation_shown", "id": "g"])
        hud.show()
        let stale = hud.decision!
        hud.ids = overlayWindowIds(canvases: [31, 34], close: 32, confirmation: 33)
        check(hud.session.install(), "topology changed")
        hud.failed("g")
        hud.result("cancel")
        hud.expect(["type": "overlay_windows", "windowIds": [31, 34, 32, 33]])
        stale(true)
        check(hud.events.isEmpty && hud.cancelled.count == 2, "stale click")

        let sleeping = Fixture()
        sleeping.draw("old")
        sleeping.expect(["type": "annotation_shown", "id": "old"])
        sleeping.show()
        let oldClick = sleeping.decision!
        sleeping.session.invalidate()
        sleeping.failed("old")
        sleeping.result("cancel")
        oldClick(true)
        for timer in sleeping.timers { timer.fire() }
        check(sleeping.events.isEmpty && sleeping.layers.isEmpty, "sleep revokes all presentation")
    }

    static func stopSafety() {
        let hud = Fixture()
        hud.send(#"{"type":"stop_windows","windowIds":[22,23]}"#)
        check(hud.stopWindows == [22, 23], "only owned panel IDs are forwarded")
        let screen = Display(frame: CGRect(x: 0, y: 0, width: 1440, height: 900),
                             visible: CGRect(x: 0, y: 34, width: 1440, height: 840), primaryHeight: 900)
        let floating = CGRect(x: 543, y: 44, width: 354, height: 34)
        let share = CGRect(x: 448, y: 88, width: 544, height: 130)
        let stops = [floating, share].map(screen.appKit)
        check(stops[0].maxY == screen.visible.maxY - 18, "actual HUD bounds in AppKit coordinates")
        let prompt = Confirmation(requestId: "test", summary: "Click Format in Charts", detail: nil,
                                  x: 720, y: 126, timeoutMs: 3000)
        let original = ConfirmationPill(prompt, on: screen, dark: false, motion: false)!.layer.frame
        check(!clearOfStops(original, stops), "fixture exercises real collision with both Stop pills")
        let frame = ConfirmationPill(prompt, on: screen, dark: false, motion: false, stops: stops)!.layer.frame
        check(clearOfStops(frame, stops) && screen.visible.contains(frame), "avoid both Stop pills")
        let dragged = CGRect(x: frame.maxX - 60, y: frame.midY, width: 230, height: 34)
        check(!clearOfStops(frame, [dragged]), "drag onto Approve must cancel rather than move it")
        check(!clearOfStops(CGRect(x: dragged.minX, y: dragged.minY, width: 20, height: 20), [dragged]),
              "dismiss button also stays clear of Stop")
        check(ConfirmationPill(prompt, on: screen, dark: false, motion: false, stops: [screen.frame]) == nil,
              "no safe placement means no confirmation")
        check(overlayLevel.rawValue < NSWindow.Level.floating.rawValue, "all presentation stays below both Stop panels")
    }

    static func annotations() {
        let hud = Fixture()
        for n in 0...20 {
            hud.draw("g-\(n)", ttl: n == 0 ? -8 : 90_000)
            if n == 20 { hud.expect(["type": "annotation_dismissed", "id": "g-0", "reason": "expired"]) }
            hud.expect(["type": "annotation_shown", "id": "g-\(n)"])
        }
        check(hud.layers.count == 20 && hud.cancelled == [0], "FIFO")
        check(hud.timers.first?.delay == 1000 && hud.timers.last?.delay == 60000, "ttlMs bounds")
        let stale = hud.layers["g-4"]!
        stale()
        hud.expect(["type": "annotation_dismissed", "id": "g-4", "reason": "user"])
        hud.draw("g-4")
        hud.expect(["type": "annotation_shown", "id": "g-4"])
        hud.timers[4].fire()
        stale()
        hud.timers.last!.fire()
        hud.expect(["type": "annotation_dismissed", "id": "g-4", "reason": "expired"])
        hud.send(#"{"type":"clear","id":null}"#)
        hud.send(#"{"type":"clear","id":[]}"#)
        hud.send(#"{"type":"clear","id":"g-2"}"#)
        check(hud.layers.count == 18 && hud.layers["g-2"] == nil, "bad scoped clear cannot clear all")
        hud.send(#"{"type":"clear"}"#)
        check(hud.layers.isEmpty && hud.events.isEmpty, "explicit clear")
        for bad in ["[]", "[{}]", #"[{"kind":"rect","color":"orange"}]"#,
                    "[" + Array(repeating: "{\"kind\":\"arrow\"}", count: 11).joined(separator: ",") + "]"] {
            hud.send(#"{"type":"draw","id":"bad","primitives":\#(bad)}"#)
            hud.failed("bad")
        }
        hud.refuse = true
        hud.draw("hidden")
        hud.failed("hidden")
        check(hud.layers.isEmpty, "refusal must not be acknowledged as shown")
    }

    static func confirmations() {
        let other = "00112233-4455-4677-8899-aabbccddeefa"
        let malformed = Fixture()
        for bad in ["", "not-a-uuid", "00112233-4455-5677-8899-aabbccddeeff"] {
            malformed.show(bad)
            malformed.result("cancel", bad)
        }
        for bad in ["\"\"", #""Click\nFormat""#, "null", "true", "400", "\"" + String(repeating: "x", count: 121) + "\""] {
            malformed.send(#"{"type":"confirm_show","requestId":"\#(malformed.id)","x":1,"y":1,"timeoutMs":3000,"summary":\#(bad)}"#)
            malformed.result("cancel")
        }
        malformed.show(timeout: 0)
        malformed.result("cancel")
        let compact = other.replacingOccurrences(of: "-", with: "")
        malformed.show(compact, timeout: 1200)
        check(malformed.timers.last?.delay == 1200, "do not extend a short grant")
        malformed.send(#"{"type":"confirm_result","requestId":"\#(compact)","decision":"approve"}"#)
        malformed.send(#"{"type":"confirm_approve","requestId":"\#(compact)"}"#)
        check(malformed.decision != nil && malformed.events.isEmpty, "stdin cannot approve")
        malformed.timers.last!.fire()
        malformed.result("timeout", compact)
        for decision in [true, false] {
            let hud = Fixture()
            hud.show()
            check(hud.timers.first?.delay == 15000, "countdown")
            hud.draw("blocked")
            hud.failed("blocked")
            hud.show(other)
            hud.result("cancel", other)
            let click = hud.decision!
            click(decision)
            hud.result(decision ? "approve" : "cancel")
            click(true)
            hud.timers.first!.fire()
            check(hud.events.isEmpty, "at most one result")
            hud.show()
            hud.result("cancel")
        }
        let hud = Fixture()
        hud.show()
        hud.show()
        hud.result("cancel")
        hud.show(other)
        hud.send(#"{"type":"confirm_cancel","requestId":"\#(hud.id)"}"#)
        check(hud.decision != nil, "mismatched cancellation")
        hud.send(#"{"type":"confirm_cancel","requestId":"\#(other)"}"#)
        hud.result("cancel", other)
        let invalid = Fixture()
        invalid.send(#"{"type":"confirm_show","requestId":"\#(invalid.id)","x":"no"}"#)
        invalid.result("cancel")
        invalid.refuse = true
        invalid.show(other)
        invalid.result("cancel", other)
        for lateClick in [true, false] {
            let timer = Fixture()
            timer.show(timeout: 99000)
            check(timer.timers.first?.delay == 60000, "bounded deadline")
            timer.now += 60.1
            if lateClick { timer.decision!(true) } else { timer.timers.first!.fire() }
            timer.result("timeout")
        }
    }

    static func clickProvenance() {
        func edge(_ held: Bool, pid: Int64 = 0, state: Int64 = 1, tag: Int64 = 0,
                  number: Int64 = 95, time: Double? = nil) -> MouseEdge {
            MouseEdge(number: number, pid: pid, state: state, userData: tag, held: held,
                      timestamp: time ?? (held ? 12.0 : 12.1))
        }
        func attempt(_ down: MouseEdge?, _ up: MouseEdge?) -> Bool {
            var gate = ClickGate(visibleSince: 11)
            gate.press(down)
            let approved = gate.release(up)
            check(!gate.release(edge(false, number: down?.number ?? 95)), "release consumes down")
            return approved
        }
        check(attempt(edge(true), edge(false)), "deliberate click")
        for number in [-32768, -1] as [Int64] {
            check(attempt(edge(true, number: number), edge(false, number: number)), "matched signed click \(number)")
            check(!attempt(edge(true, number: number), edge(false, number: 65535)), "different raw event numbers")
        }
        check(!attempt(edge(true, number: 0), edge(false, number: 0)), "zero is not a pairing identifier")
        check(!attempt(edge(true), edge(false, number: 96)), "mismatched release")
        check(!attempt(edge(true), edge(false, time: 11.9)), "stale release")
        check(!attempt(edge(true, time: 11.01), edge(false)), "click-through on presentation")
        for down in [true, false] {
            let invalid: [MouseEdge?] = [nil, edge(down, pid: 411), edge(down, state: -1),
                                         edge(down, state: 0), edge(down, tag: 44), edge(!down)]
            for bad in invalid {
                check(!attempt(down ? bad : edge(true), down ? edge(false) : bad), "untrusted edge")
            }
        }
    }

    static func geometryAndRendering() throws {
        let primary = Display(frame: CGRect(x: 0, y: 0, width: 1440, height: 900),
                              visible: CGRect(x: 0, y: 34, width: 1440, height: 840), primaryHeight: 900)
        let secondary = Display(frame: CGRect(x: -1280, y: 900, width: 1280, height: 720),
                                visible: CGRect(x: -1280, y: 900, width: 1280, height: 690), primaryHeight: 900)
        check(primary.local(400, 50) == CGPoint(x: 400, y: 850), "single display")
        check(secondary.local(-1250, -700) == CGPoint(x: 30, y: 700), "negative origin")
        check(secondary.contains(-1280, -720) && !secondary.contains(-1280, 0), "half-open bounds")
        let payload = #"""
        {"id":"guide","primitives":[
          {"kind":"rect","x":-1250,"y":-650,"width":190,"height":58,"strokeWidth":12,"fillAlpha":1,"color":"amber"},
          {"kind":"circle","cx":-1180,"cy":-623,"r":1,"strokeWidth":0,"fillAlpha":-1,"color":"green"},
          {"kind":"arrow","x1":-980,"y1":-570,"x2":-1050,"y2":-616,"color":"violet"},
          {"kind":"label","x":-1279,"y":-720,"text":"1.\n Format","color":"blue"}
        ]}
        """#
        let draw = try JSONDecoder().decode(Draw.self, from: Data(payload.utf8))
        let layers = draw.primitives.compactMap { $0.render(on: secondary, dark: true, motion: false) }
        check(layers.count == 4, "every primitive rendered")
        let rect = layers[0] as! CAShapeLayer, circle = layers[1] as! CAShapeLayer
        check(rect.path?.boundingBoxOfPath == CGRect(x: 30, y: 592, width: 190, height: 58), "local rectangle")
        check(rect.frame.contains(rect.path!.boundingBoxOfPath) && rect.frame.width == 200, "bounded backing layer")
        check(rect.lineWidth == 8 && abs(rect.fillColor!.alpha - 0.35) < 0.001, "upper bounds")
        check(circle.lineWidth == 1 && circle.fillColor!.alpha == 0 && circle.path?.boundingBox.width == 8, "lower bounds")
        check(layers[3].frame.minX == 8 && layers[3].frame.maxY == 682, "visible area inset")
        let label = (layers[3].sublayers?.first as! CATextLayer).string as! NSAttributedString
        check(label.string.hasSuffix("1. Format") && !label.string.contains("\n"), "control characters stripped")
        check(layers.allSatisfy { $0.animationKeys() == nil }, "reduce motion")
        let arrow = draw.primitives[2].render(on: secondary, dark: true, motion: true)
        check(arrow?.animation(forKey: "strokeEnd")?.duration == 0.18, "stroke reveal")
        for invalid in [#"{"kind":"rect","x":2,"y":2,"width":-1,"height":1}"#,
                        #"{"kind":"arrow","x1":1,"y1":1,"x2":2,"y2":-1}"#,
                        #"{"kind":"circle","cx":1,"cy":1}"#,
                        #"{"kind":"label","x":12,"y":45,"text":"\u0000\n"}"#] {
            let item = try JSONDecoder().decode(Primitive.self, from: Data(invalid.utf8))
            check(item.render(on: primary, dark: false, motion: false) == nil, "malformed primitive")
        }
        let long = Confirmation(requestId: "test", summary: String(repeating: "W", count: 120),
                                detail: String(repeating: "M", count: 160), x: -5, y: -715, timeoutMs: 3000)
        let pill = ConfirmationPill(long, on: secondary, dark: true, motion: true)!
        check(secondary.visible.insetBy(dx: 8, dy: 8).contains(pill.layer.frame), "top-right pill clamping")
        let ring = pill.layer.sublayers!.compactMap { $0 as? CAShapeLayer }.first!
        check(ring.strokeEnd == 0 && ring.animation(forKey: "strokeEnd")?.duration == 3, "countdown ring")
        check(pill.layer.frame.height > 100 && pill.layer.frame.maxY < 1615, "wrap labels, appear below target")
        check(ConfirmationPill(long, on: primary, dark: false, motion: false) == nil, "refuse offscreen prompt")
        check(draw.primitives.allSatisfy { $0.render(on: primary, dark: false, motion: true) == nil }, "wrong display")
    }

    // Render only the native pill layers against a synthetic two-tone backdrop.
    // --fixture streams the PNG to the caller, without writing an image on the test machine.
    static func offscreenPills() {
        let frame = CGRect(x: 0, y: 0, width: 656, height: 106)
        let display = Display(frame: frame, visible: frame, primaryHeight: frame.height)
        let root = CALayer()
        root.frame = CGRect(x: 0, y: 0, width: 656, height: 212)
        for dark in [true, false] {
            let row = CALayer()
            row.frame = frame.offsetBy(dx: 0, dy: dark ? 0 : 106)
            row.backgroundColor = CGColor(gray: dark ? 0.06 : 0.9, alpha: 1)
            let prompt = Confirmation(requestId: "fixture", summary: "Click Format in Charts",
                                      detail: "One click on the selected chart", x: 328, y: 92, timeoutMs: 15000)
            let pill = ConfirmationPill(prompt, on: display, dark: dark, motion: false)!
            check(pill.layer.frame.minY == 26, "12 pt above target")
            check(pill.layer.bounds.contains(pill.approve) && pill.layer.bounds.contains(pill.cancel)
                  && !pill.approve.intersects(pill.cancel), "button hit regions")
            check(pill.layer.sublayers?.last?.frame == pill.approve, "approve visual matches click area")
            row.addSublayer(pill.layer)
            root.addSublayer(row)
        }
        let width = Int(root.frame.width * 2), height = Int(root.frame.height * 2)
        let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.scaleBy(x: 2, y: 2)
        root.render(in: context)
        let bytes = context.data!.assumingMemoryBound(to: UInt8.self)
        let blue = stride(from: 0, to: width * height * 4, by: 4).filter {
            bytes[$0] < 60 && bytes[$0 + 1] < 120 && bytes[$0 + 2] > 180
        }
        check(blue.count > 9000, "both approve buttons rendered in the offscreen fixture")
        if CommandLine.arguments.contains("--fixture") {
            let rep = NSBitmapImageRep(cgImage: context.makeImage()!)
            let png = rep.representation(using: .png, properties: [:])!
            print("OVERLAY_FIXTURE " + png.base64EncodedString())
        }
    }
}
