import Foundation

@main
struct AgentScreenFrameGateTests {
    static func main() {
        var now: TimeInterval = 10
        let gate = AgentScreenFrameGate<String>(lease: 5, now: { now })
        precondition(gate.accept("unapproved portrait") == nil)
        precondition(gate.stationaryFrame() == nil)
        precondition(gate.ready())
        precondition(gate.accept("portrait") == "portrait")
        now += 0.25
        precondition(gate.stationaryFrame() == nil)
        precondition(gate.accept("landscape") == "landscape")
        now += 1.1
        precondition(gate.stationaryFrame() == "landscape")
        precondition(gate.renew())
        now += 5.1
        precondition(gate.accept("expired") == nil)
        precondition(!gate.renew() && !gate.ready())
        precondition(gate.stationaryFrame() == nil)

        let next = AgentScreenFrameGate<Int>(lease: 5, now: { now })
        precondition(next.ready())
        precondition(next.accept(90) == 90)
        next.close()
        precondition(next.accept(180) == nil)
        precondition(!next.ready() && next.stationaryFrame() == nil)
    }
}
