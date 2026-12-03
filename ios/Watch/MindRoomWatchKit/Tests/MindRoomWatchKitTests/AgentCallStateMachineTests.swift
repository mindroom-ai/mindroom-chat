import XCTest
@testable import MindRoomWatchKit

final class AgentCallStateMachineTests: XCTestCase {
    func testHandshakeIsRequiredAndReportsConnectedOnlyOnce() {
        var call = AgentCallStateMachine()
        XCTAssertEqual(call.phase, .idle)
        XCTAssertEqual(call.receive(.ready(callId: "stale", agentDisplayName: "Old")), [])
        call.start(agentDisplayName: "Dev (preview)")
        XCTAssertEqual(call.phase, .starting)
        XCTAssertEqual(call.agentDisplayName, "Dev (preview)")
        call.setMuted(true)
        XCTAssertTrue(call.muted)
        XCTAssertEqual(call.receive(.state(.speaking)), [])
        XCTAssertEqual(call.phase, .starting)
        XCTAssertEqual(call.receive(.ready(callId: "c1", agentDisplayName: "Dev")), [.reportConnected])
        XCTAssertEqual(call.callId, "c1")
        XCTAssertEqual(call.agentDisplayName, "Dev")
        XCTAssertEqual(call.phase, .active(.connecting))
        XCTAssertEqual(call.receive(.ready(callId: "other", agentDisplayName: "Other")), [])
        call.start(agentDisplayName: "Other")
        XCTAssertEqual(call.callId, "c1")
        call.receive(.state(.listening))
        XCTAssertEqual(call.phase, .active(.listening))
        call.receive(.state(.thinking))
        XCTAssertEqual(call.phase, .active(.thinking))
        call.receive(.state(.speaking))
        XCTAssertEqual(call.phase, .active(.speaking))
    }

    func testFinalTranscriptAndTargetedBargeIn() {
        var call = activeCall()
        let final = CallTranscript(role: .user, text: "Hello", isFinal: true)
        call.receive(.transcript(final))
        call.receive(.transcript(CallTranscript(role: .assistant, text: "Hel", isFinal: false)))
        XCTAssertEqual(call.lastTranscript, final)
        call.receive(.outputSegment(segmentId: 4, event: .start))
        XCTAssertEqual(call.activeSegmentId, 4)
        XCTAssertEqual(call.receive(.outputSegment(segmentId: 4, event: .flush)), [])
        XCTAssertEqual(call.activeSegmentId, 4, "Tail audio may still be playing after the segment marker")
        XCTAssertEqual(call.receive(.clearOutput(segmentId: 3)), [])
        XCTAssertEqual(call.outputFlushGeneration, 0)
        XCTAssertEqual(call.receive(.clearOutput(segmentId: 4)), [.flushOutput(segmentId: 4)])
        XCTAssertNil(call.activeSegmentId)
        XCTAssertEqual(call.outputFlushGeneration, 1)
        XCTAssertEqual(call.receive(.clearOutput(segmentId: 4)), [])
        call.receive(.outputSegment(segmentId: 5, event: .start))
        XCTAssertEqual(call.receive(.clearOutput(segmentId: 4)), [])
        XCTAssertEqual(call.activeSegmentId, 5)
        XCTAssertEqual(call.outputFlushGeneration, 1)
    }

    func testFinalEndedKeepsWritebackAndCannotBeOverwrittenByDisconnect() {
        var call = activeCall()
        call.receive(.outputSegment(segmentId: 4, event: .start))
        call.setMuted(true)
        call.beginEnding()
        call.receive(.state(.listening))
        XCTAssertEqual(call.phase, .ending)
        XCTAssertEqual(call.receive(.ended(reason: "hangup", willWriteback: true)), [.flushOutput(segmentId: 4)])
        XCTAssertEqual(call.phase, .ended(reason: "hangup", willWriteback: true))
        XCTAssertEqual(call.fail("Connection closed"), [])
        XCTAssertEqual(call.phase, .ended(reason: "hangup", willWriteback: true))
        XCTAssertEqual(call.outputFlushGeneration, 1)
        call.start(agentDisplayName: "Dev")
        XCTAssertEqual(call.phase, .starting)
        XCTAssertNil(call.callId)
        XCTAssertNil(call.lastTranscript)
        XCTAssertFalse(call.muted)
        XCTAssertEqual(call.outputFlushGeneration, 1)
    }

    func testOnlyFatalServerErrorChangesPhaseAndFlushesOnce() {
        var call = activeCall()
        call.receive(.outputSegment(segmentId: 4, event: .start))
        XCTAssertEqual(call.receive(.error(code: "warning", message: "Recoverable", fatal: false)), [])
        XCTAssertEqual(call.phase, .active(.connecting))
        XCTAssertEqual(call.receive(.error(code: "provider_error", message: "Unavailable", fatal: true)), [.flushOutput(segmentId: 4)])
        XCTAssertEqual(call.phase, .failed("Unavailable"))
        XCTAssertNil(call.activeSegmentId)
        XCTAssertEqual(call.receive(.ended(reason: "error", willWriteback: false)), [])
        XCTAssertEqual(call.phase, .failed("Unavailable"))
        call.reset()
        XCTAssertEqual(call.phase, .idle)
        XCTAssertEqual(call.outputFlushGeneration, 1)
    }

    private func activeCall() -> AgentCallStateMachine {
        var call = AgentCallStateMachine()
        call.start(agentDisplayName: "Dev")
        call.receive(.ready(callId: "c1", agentDisplayName: "Dev"))
        return call
    }
}
