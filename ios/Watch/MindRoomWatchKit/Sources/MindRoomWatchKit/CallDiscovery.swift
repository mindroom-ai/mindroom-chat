import Combine
import Foundation

/// One room's latest call directory. Room and thread share it; replacing the origin or its binding
/// policy clears the directory and prevents any canceled lookup from publishing into the new scope.
@MainActor
public final class CallDiscovery {
    public struct State: Equatable, Sendable {
        public fileprivate(set) var server: ResolvedCallServer?
        public fileprivate(set) var response: CallAgentsResponse?
        public fileprivate(set) var error: String?
    }

    @Published public private(set) var state = State()
    private var load: Task<Void, Never>?

    public init() {}
    deinit { load?.cancel() }

    public func useServer(_ server: ResolvedCallServer?) {
        guard state.server != server else { return }
        load?.cancel()
        load = nil
        state = State(server: server)
    }

    /// Screen loads share a pending request. A new config or state read restarts it, since its answer
    /// may predate the change. Keep the last directory visible during a same-server reload.
    @discardableResult
    public func refresh(restart: Bool = false, using fetch: @escaping @MainActor (ResolvedCallServer) async throws -> CallAgentsResponse)
        -> Task<Void, Never>? {
        guard let server = state.server else { return nil }
        if let load {
            if !restart { return load }
            load.cancel()
        }
        if state.error != nil { state = State(server: server) }
        let task = Task { [weak self] in
            let next: State
            do {
                try Task.checkCancellation()
                next = State(server: server, response: try await fetch(server))
            } catch {
                next = State(server: server, error: error.localizedDescription)
            }
            guard let self, !Task.isCancelled else { return }
            self.load = nil
            if self.state != next { self.state = next }
        }
        load = task
        return task
    }
}
