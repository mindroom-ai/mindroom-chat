import MindRoomWatchKit
import SwiftUI

struct AgentPickerSheet: View {
    let target: AgentCallTarget
    var participants: Set<String> = []
    var requestedAgent: String? = nil
    var showPicker = false

    @EnvironmentObject private var session: MatrixSession
    @Environment(\.dismiss) private var dismiss
    @State private var selected: CallAgent?
    @State private var response: CallAgentsResponse?
    @State private var error: String?

    var body: some View {
        if let selected {
            AgentCallView(target: target, agent: selected)
        } else {
            NavigationStack {
                List {
                    if let error {
                        Text(error).foregroundStyle(WatchTheme.coral)
                        Button("Retry") { Task { await load() } }
                    } else if let response {
                        if !response.callsEnabled || response.agents.isEmpty {
                            Text("No voice agents are available in this room.").foregroundStyle(.secondary)
                        } else {
                            ForEach(prioritized(response.agents)) { agent in agentRow(agent) }
                        }
                    } else {
                        ProgressView("Finding agents…").tint(WatchTheme.tealBright)
                    }
                }
                .navigationTitle("Call an agent")
                .containerBackground(for: .navigation) { WatchTheme.threadBackground }
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                }
            }
            .task { await load() }
        }
    }

    private func agentRow(_ agent: CallAgent) -> some View {
        Button { selected = agent } label: {
            HStack(spacing: 7) {
                AgentMonogram(name: agent.displayName)
                VStack(alignment: .leading, spacing: 3) {
                    Text(agent.displayName).font(.headline).lineLimit(2)
                    if agent.busy || !agent.voiceAvailable {
                        StatusPill(text: agent.busy ? "Busy" : "Voice unavailable", foreground: .secondary,
                                   background: WatchTheme.glassFill)
                    }
                }
                Spacer(minLength: 0)
                if canCall(agent) { Image(systemName: "phone.fill").foregroundStyle(WatchTheme.tealBright) }
            }
        }
        .disabled(!canCall(agent))
    }

    private func canCall(_ agent: CallAgent) -> Bool { agent.voiceAvailable && !agent.busy }

    private func prioritized(_ agents: [CallAgent]) -> [CallAgent] {
        agents.sorted { first, second in
            if canCall(first) != canCall(second) { return canCall(first) }
            if participants.contains(first.id) != participants.contains(second.id) { return participants.contains(first.id) }
            return first.displayName.localizedStandardCompare(second.displayName) == .orderedAscending
        }
    }

    private func load() async {
        error = nil
        response = nil
        guard let matrix = try? session.client?.session(), matrix.userId == target.userId else {
            error = String(localized: "Sign in again to make calls.")
            return
        }
        do {
            let result = try await session.apiSession.fetchCallAgents(server: target.server, roomId: target.roomId, matrix: matrix)
            try Task.checkCancellation()
            let callable = result.callsEnabled ? result.agents.filter(canCall) : []
            if let requestedAgent, let agent = callable.first(where: { $0.id == requestedAgent }) {
                selected = agent
            } else if !showPicker, requestedAgent == nil, callable.count == 1 {
                selected = callable[0]
            } else {
                response = result
            }
        } catch {
            if !Task.isCancelled { self.error = error.localizedDescription }
        }
    }
}

struct CallAction: View {
    var compact = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Label("Call", systemImage: "phone.fill")
                .labelStyle(.iconOnly)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(WatchTheme.tealBright)
                .frame(width: compact ? 46 : 36, height: compact ? 46 : 36)
                .background {
                    Circle().fill(WatchTheme.tealDeep)
                        .overlay(Circle().strokeBorder(WatchTheme.tealBright.opacity(0.35), lineWidth: 1))
                }
        }
        .buttonStyle(.plain)
    }
}

extension View {
    @MainActor
    func agentCallCover(_ target: Binding<AgentCallTarget?>, model: RoomModel, participants: Set<String> = [],
                        launchHook: Bool = false) -> some View {
        fullScreenCover(isPresented: Binding(get: { target.wrappedValue != nil }, set: {
            if !$0 { target.wrappedValue = nil }
        })) {
            if let call = target.wrappedValue {
                #if DEBUG
                AgentPickerSheet(target: call, participants: participants,
                                 requestedAgent: launchHook ? E2EHooks.callAgent : nil,
                                 showPicker: launchHook && E2EHooks.openCall == "picker")
                #else
                AgentPickerSheet(target: call, participants: participants)
                #endif
            }
        }
        .onChange(of: model.callTarget()) { _, available in
            // A config change or loss of room access closes stale discovery and active calls alike.
            if let call = target.wrappedValue, available?.server != call.server { target.wrappedValue = nil }
        }
    }
}
