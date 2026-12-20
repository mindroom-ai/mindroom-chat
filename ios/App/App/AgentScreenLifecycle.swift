import CoreFoundation
import Foundation

/// Revocation events owned by one private sender. Human broadcasts do not subscribe.
public final class AgentScreenLifecycle: NSObject {
    private static let broadcastPaused = Notification.Name("chat.mindroom.app.broadcast.paused")
    private let observers: [NSObjectProtocol]

    init(webView: NSObject, replacementEvents: [Notification.Name], wholeScreen: Bool,
         revoke: @escaping @Sendable (String) -> Void) {
        let center = NotificationCenter.default
        // Capacitor posts before resetting or reloading the bridge. Close the gate inline.
        var observers = replacementEvents.map { name in
            center.addObserver(forName: name, object: webView, queue: nil) { _ in
                revoke("webview_lost")
            }
        }
        if wholeScreen {
            observers.append(center.addObserver(forName: Self.broadcastPaused, object: nil, queue: nil) { _ in
                revoke("broadcast_paused")
            })
            _ = Self.relayBroadcastPause
        }
        self.observers = observers
    }

    deinit { observers.forEach(NotificationCenter.default.removeObserver) }

    // Relay the Darwin signal without a per-grant C pointer that could outlive its sender.
    private static let relayBroadcastPause: Void = {
        CFNotificationCenterAddObserver(CFNotificationCenterGetDarwinNotifyCenter(), nil, { _, _, _, _, _ in
            NotificationCenter.default.post(name: broadcastPaused, object: nil)
        }, broadcastPaused.rawValue as CFString, nil, .deliverImmediately)
    }()

    @objc public static func postBroadcastPause() {
        CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(),
            CFNotificationName(broadcastPaused.rawValue as CFString), nil, nil, true)
    }
}
