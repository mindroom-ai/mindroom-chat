public enum AgentCallPhase: Equatable, Sendable {
    case idle
    case starting
    case active(AgentCallTurnState)
    case ending
    case ended(reason: String, willWriteback: Bool)
    case failed(String)
}

public enum AgentCallCommand: Equatable, Sendable {
    case reportConnected
    /// Stop queued playback for the segment. The audio engine knows how many samples to acknowledge as played.
    case flushOutput(segmentId: Int)
}

public struct AgentCallStateMachine: Equatable, Sendable {
    public private(set) var phase: AgentCallPhase = .idle
    public private(set) var callId: String?
    public private(set) var agentDisplayName = ""
    public private(set) var muted = false
    public private(set) var activeSegmentId: Int?
    public private(set) var lastTranscript: CallTranscript?
    /// Changes whenever queued output is invalidated, so pending playback from that generation can be discarded.
    public private(set) var outputFlushGeneration = 0

    public init() {}

    public mutating func start(agentDisplayName: String) {
        guard !isInCall else { return }
        reset()
        self.agentDisplayName = agentDisplayName
        phase = .starting
    }

    public mutating func setMuted(_ value: Bool) {
        guard phase == .starting || isActive else { return }
        muted = value
    }

    public mutating func beginEnding() {
        guard phase == .starting || isActive else { return }
        phase = .ending
    }

    /// Return commands only when a message causes a transition or invalidates queued output.
    @discardableResult
    public mutating func receive(_ message: CallServerMessage) -> [AgentCallCommand] {
        guard isInCall else { return [] }
        switch message {
        case let .ready(id, name) where phase == .starting:
            callId = id
            agentDisplayName = name
            phase = .active(.connecting)
            return [.reportConnected]
        case let .state(turn) where isActive:
            phase = .active(turn)
        case let .transcript(transcript) where callId != nil && transcript.isFinal:
            lastTranscript = transcript
        case let .outputSegment(id, .start) where isActive:
            activeSegmentId = id
        // The server's segment flush is an end-of-segment marker, not a request to discard audio.
        case let .clearOutput(id) where activeSegmentId == id:
            return flushOutput()
        case let .error(_, message, true):
            return fail(message)
        case let .ended(reason, willWriteback):
            phase = .ended(reason: reason, willWriteback: willWriteback)
            return flushOutput()
        default:
            break
        }
        return []
    }

    @discardableResult
    public mutating func fail(_ message: String) -> [AgentCallCommand] {
        guard isInCall else { return [] }
        phase = .failed(message)
        return flushOutput()
    }

    /// Reset after tearing down the transport and audio, preserving the monotonic flush generation.
    public mutating func reset() {
        phase = .idle
        callId = nil
        agentDisplayName = ""
        muted = false
        activeSegmentId = nil
        lastTranscript = nil
    }

    private var isActive: Bool {
        if case .active = phase { return true }
        return false
    }

    private var isInCall: Bool { isActive || phase == .starting || phase == .ending }

    private mutating func flushOutput() -> [AgentCallCommand] {
        guard let activeSegmentId else { return [] }
        self.activeSegmentId = nil
        outputFlushGeneration += 1
        return [.flushOutput(segmentId: activeSegmentId)]
    }
}
