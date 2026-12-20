/// The plugin owns outstanding picker requests, including ones whose publisher is gone.
struct AgentBroadcastApproval {
    enum Owner: Equatable { case agent(String), human }
    enum Route { case agent, human, stop, ignore }
    private enum Request { case pending(Owner), broadcasting(Owner) }

    private var request: Request?

    static func shouldStopOrphan(broadcasting: Bool, humanActive: Bool, humanStarting: Bool, agentActive: Bool) -> Bool {
        broadcasting && !humanActive && !humanStarting && !agentActive
    }

    mutating func prepare(_ owner: Owner, broadcasting: Bool) -> Bool {
        if broadcasting {
            guard owner == .human else { return false }
            // Human calls may use Control Center, unless a private request owns the broadcast.
            switch request {
            case .pending(.agent), .broadcasting(.agent): return false
            default: return true
            }
        }
        // ReplayKit reports neither a request ID nor a dismissal. Let another tap bring up
        // the system dialog, but drain an ambiguous broadcast instead of adopting it.
        if request == nil { request = .pending(owner) }
        return true
    }

    mutating func route(broadcasting: Bool, agent: String?) -> Route {
        let owner: Owner
        switch request {
        case .pending(let pending) where broadcasting:
            owner = pending
            request = .broadcasting(pending)
        case .broadcasting(let active):
            owner = active
            if !broadcasting { request = nil }
        case .pending:
            return .ignore
        case nil:
            return broadcasting && agent != nil ? .stop : .human
        }
        switch owner {
        case .agent(let id) where id == agent: return .agent
        case .human where agent == nil: return .human
        default: return broadcasting ? .stop : .ignore
        }
    }
}
