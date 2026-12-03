import MindRoomWatchKit
import SwiftUI
import UserNotifications

@main
struct MindRoomWatchApp: App {
    @StateObject private var session: MatrixSession
    @Environment(\.scenePhase) private var scenePhase
    private let link: WatchLink
    private let notificationDelegate = NotificationDelegate()

    init() {
        #if DEBUG
        E2EHooks.setUpTracing()
        #endif
        let session = MatrixSession()
        MatrixSession.shared = session
        _session = StateObject(wrappedValue: session)
        link = WatchLink(session: session)
        UNUserNotificationCenter.current().delegate = notificationDelegate
    }

    var body: some Scene {
        WindowGroup {
            Group {
                #if DEBUG
                if E2EHooks.openCall == "preview" {
                    AgentCallContent(name: "Atlas", phase: .active(.speaking), connectedAt: Date().addingTimeInterval(-48),
                                     level: 0.13, muted: false, micDenied: false,
                                     transcript: "I can walk you through the next step.",
                                     mute: {}, end: {}, redial: {}, close: {})
                } else { signedInContent }
                #else
                signedInContent
                #endif
            }
            .environmentObject(session)
            .task { await start() }
            .onOpenURL { url in
                // The complication opens the app recording (`mindroom-watch://record`). At a cold launch
                // the URL comes before the session is restored, so before the home screen is there.
                if url.host == "record" { RecordRequest.shared.pending = true }
            }
        }
        // From the start: credentials that came before the app was in front wait for this.
        .onChange(of: scenePhase, initial: true) { _, phase in
            Task { await session.sceneChanged(inFront: phase == .active) }
            if phase == .background { BackgroundRefresh.schedule() }
        }
        WKNotificationScene(controller: NotificationController.self, category: PushedEvent.category)
        .backgroundTask(.appRefresh(BackgroundRefresh.identifier)) {
            await BackgroundRefresh.run(session)
        }
    }

    @ViewBuilder private var signedInContent: some View {
        if let client = session.client, let userId = try? client.userId() {
            HomeView(client: client, userId: userId)
        } else {
            ConnectView()
        }
    }

    private func start() async {
        #if DEBUG
        if E2EHooks.openCall == "preview" { return }
        // The simulator e2e run hands the credentials over in the launch environment; they replace any session.
        if let json = ProcessInfo.processInfo.environment["MINDROOM_WATCH_E2E_CREDENTIALS"],
           let dictionary = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any],
           let message = WatchLinkMessage(dictionary: dictionary) {
            await session.connect(message)
            return
        }
        #endif
        await session.restore()
        #if DEBUG
        // The secrets bundle the iPhone would send after the sign-in.
        if let bundle = ProcessInfo.processInfo.environment["MINDROOM_WATCH_E2E_SECRETS"],
           let userId = try? session.client?.userId() {
            await session.importSecrets(userId: userId, bundle: bundle)
        }
        #endif
    }
}
