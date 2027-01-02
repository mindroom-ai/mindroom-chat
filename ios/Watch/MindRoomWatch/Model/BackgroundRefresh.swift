import Foundation
import MindRoomWatchKit
import WatchKit
import WidgetKit

/// Every 30 minutes in the background: sync once and update the complications.
enum BackgroundRefresh {
    static let identifier = "refresh"

    static func schedule() {
        WKApplication.shared().scheduleBackgroundRefresh(
            withPreferredDate: Date(timeIntervalSinceNow: 30 * 60), userInfo: identifier as NSString) { _ in }
    }

    @MainActor
    static func run(_ session: MatrixSession) async {
        defer { schedule() }
        await session.restore()
        guard let client = session.client, let userId = try? client.userId(),
              let roomId = DefaultRoom.get(userId: userId) else { return }
        await session.withTemporarySync(for: client) {
            // Room state and threads arrive with the first sync; give it a few seconds.
            do { try await Task.sleep(for: .seconds(8)) } catch { return }
            guard session.client === client, let room = try? client.getRoom(roomId: roomId) else { return }
            let model = RoomModel(room: room, userId: userId, client: client)
            await model.refreshInBackground()
            model.stop()
        }
    }
}

extension RoomModel {
    /// Writes what the complications show when it changed, and asks them to redraw.
    func publishWidgetSnapshot() {
        // The complications show the default room; a room a notification opened has a model too.
        guard isCurrentClient, DefaultRoom.get(userId: userId) == room.id() else { return }
        let snapshot = WidgetSnapshot(roomName: roomName, states: rows.map(\.state), at: Date())
        let old = WidgetSnapshot.read()
        guard old?.roomName != snapshot.roomName || old?.needsYou != snapshot.needsYou || old?.running != snapshot.running else { return }
        snapshot.write()
        WidgetCenter.shared.reloadAllTimelines()
    }
}
