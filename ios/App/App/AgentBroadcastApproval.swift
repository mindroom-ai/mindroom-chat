/// ReplayKit's start event is untagged. Keep the last private picker request even after its room is gone.
struct AgentBroadcastApproval {
    enum Route { case agent, human, stop, ignore }

    private var owner: String?

    // Only launching a new system picker can replace a request that never reported a broadcast.
    mutating func prepare(agent: String?, broadcasting: Bool) -> Bool {
        guard !broadcasting || (owner == nil && agent == nil) else { return false }
        owner = agent
        return true
    }

    mutating func route(broadcasting: Bool, sender: String?) -> Route {
        guard let owner else { return .human }
        if !broadcasting { self.owner = nil }
        if sender == owner { return .agent }
        return broadcasting ? .stop : .ignore
    }
}
