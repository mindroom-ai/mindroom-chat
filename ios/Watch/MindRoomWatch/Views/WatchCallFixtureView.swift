#if DEBUG
import MindRoomWatchKit
import SwiftUI

/// Screens for simulator captures. No client, credentials, recording, or sockets.
struct WatchCallFixtureView: View {
    let fixture: E2EHooks.CallFixture
    @State private var showPicker = false
    @State private var connectedAt = Date.now.addingTimeInterval(-48)

    private static let directory = CallAgentsResponse(callsEnabled: true, agents: [
        CallAgent(agentName: "atlas", userId: "@atlas:example.org", displayName: "Atlas", voiceAvailable: true, busy: false),
        CallAgent(agentName: "nova", userId: "@nova:example.org", displayName: "Nova", voiceAvailable: true, busy: true),
        CallAgent(agentName: "wren", userId: "@wren:example.org", displayName: "Wren", voiceAvailable: false, busy: false),
    ])

    var body: some View {
        switch fixture {
        case .home: home.fullScreenCover(isPresented: $showPicker) { picker }
        case .picker: picker
        case .preview:
            AgentCallContent(name: "Atlas", phase: .active(.speaking), connectedAt: connectedAt,
                             level: 0.13, muted: false, micDenied: false,
                             transcript: "I can explain\nthe next step.",
                             mute: {}, end: {}, redial: {}, close: {})
        }
    }

    private var picker: some View { AgentPickerSheet(response: Self.directory, select: { _ in }) }

    private var home: some View {
        NavigationStack {
            List {
                Section {
                    RoomHomeActions(summary: String(localized: "Tap to talk"), hasUrgent: false, record: {},
                                    call: Self.directory.hasVoiceAgents ? { showPicker = true } : nil)
                }
                Section {
                    ForEach(rows) { row in
                        ThreadRowView(row: row)
                            .listRowBackground(Color.clear)
                            .listRowInsets(EdgeInsets(top: 3, leading: 2, bottom: 3, trailing: 2))
                    }
                }
            }
            .listSectionSpacing(6)
            .containerBackground(for: .navigation) { WatchTheme.homeBackground(hasUrgent: false) }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { RoomHomeTitle(roomName: "Lab Room", pick: {}) }
            }
        }
    }

    private var rows: [ThreadRow] {
        [demoRow("garden", title: "Plan a garden", reply: "Atlas: Start with the sunny spot.", minutesAgo: 3),
         demoRow("map", title: "Sketch a map", reply: "Nova: The trail is ready.", minutesAgo: 12)]
    }

    private func demoRow(_ id: String, title: String, reply: String, minutesAgo: Int) -> ThreadRow {
        let date = Date.now.addingTimeInterval(-60 * Double(minutesAgo))
        let timestamp = Int(date.timeIntervalSince1970 * 1_000)
        return ThreadRow(id: id, rootId: id, title: title, line: reply, state: .idle(date),
                         ts: timestamp, rootTs: timestamp, voiceFile: nil)
    }
}
#endif
