import Foundation
import MindRoomNotificationKit
import XCTest

final class NotificationPayloadTests: XCTestCase {
    func testParsesFullPayload() {
        let userInfo: [AnyHashable: Any] = [
            "room_id": "!room:mindroom.chat",
            "event_id": "$event123",
            "mindroom_account": "tag-abc",
            "sender": "@mindroom_dev:mindroom.chat",
            "sender_display_name": "DevAgent",
            "room_name": "Engineering",
        ]
        let payload = NotificationPayload(userInfo: userInfo)
        XCTAssertEqual(payload.roomId, "!room:mindroom.chat")
        XCTAssertEqual(payload.eventId, "$event123")
        XCTAssertEqual(payload.accountTag, "tag-abc")
        XCTAssertEqual(payload.sender, "@mindroom_dev:mindroom.chat")
        XCTAssertEqual(payload.senderDisplayName, "DevAgent")
        XCTAssertEqual(payload.roomName, "Engineering")
        XCTAssertFalse(payload.isRing)
        XCTAssertFalse(payload.isGatewayFormatted)
    }

    func testFullAlertParserDoesNotClassifyThreadRootOrDirectMention() {
        let fullAlert: [AnyHashable: Any] = [
            "room_id": "!garden:example.org",
            "event_id": "$reply",
            "mindroom_account": "test-tag",
            "sender": "@mira:example.org",
            "sender_display_name": "Mira",
            "mindroom_plain": 1,
        ]
        let expected = NotificationPayload(
            roomId: "!garden:example.org",
            eventId: "$reply",
            accountTag: "test-tag",
            sender: "@mira:example.org",
            senderDisplayName: "Mira",
            isGatewayFormatted: true
        )

        // Hypothetical extra Matrix content, not fields guaranteed by the gateway.
        for (root, mentions) in [("$herbs", []), ("$herbs", ["@reader:example.org"]), ("$trees", [])] {
            var userInfo = fullAlert
            userInfo["content"] = [
                "m.relates_to": ["rel_type": "m.thread", "event_id": root],
                "m.mentions": ["user_ids": mentions],
            ] as [String: Any]
            XCTAssertEqual(NotificationPayload(userInfo: userInfo), expected)
        }
    }

    func testGenericAlertsDoNotNeedSenderOrMessageContent() {
        let eventOnly: [AnyHashable: Any] = [
            "room_id": "!garden:example.org",
            "event_id": "$reply",
            "mindroom_account": "test-tag",
        ]
        let expected = NotificationPayload(
            roomId: "!garden:example.org",
            eventId: "$reply",
            accountTag: "test-tag"
        )
        var encrypted = eventOnly
        encrypted["type"] = "m.room.encrypted"
        encrypted["content"] = [
            "ciphertext": "opaque-test-placeholder",
            "m.relates_to": ["rel_type": "m.thread", "event_id": "$herbs"],
        ] as [String: Any]

        // Neither IDs alone nor a visible root beside ciphertext can establish who was mentioned.
        for userInfo in [eventOnly, encrypted] {
            let payload = NotificationPayload(userInfo: userInfo)
            XCTAssertEqual(payload, expected)
            XCTAssertEqual(payload.effectiveSenderDisplayName(fallbackTitle: "MindRoom iOS"), "MindRoom iOS")
        }
    }

    func testParsesGatewayFormattedFlag() {
        XCTAssertTrue(NotificationPayload(userInfo: ["mindroom_plain": 1]).isGatewayFormatted)
        XCTAssertTrue(NotificationPayload(userInfo: ["mindroom_plain": true]).isGatewayFormatted)
        XCTAssertTrue(NotificationPayload(userInfo: ["mindroom_plain": NSNumber(value: 1)]).isGatewayFormatted)
        XCTAssertTrue(NotificationPayload(userInfo: ["mindroom_plain": NSNumber(value: true)]).isGatewayFormatted)
        XCTAssertFalse(NotificationPayload(userInfo: ["mindroom_plain": NSNumber(value: false)]).isGatewayFormatted)
        XCTAssertFalse(NotificationPayload(userInfo: ["mindroom_plain": NSNumber(value: 0)]).isGatewayFormatted)
        XCTAssertFalse(NotificationPayload(userInfo: ["mindroom_plain": 0]).isGatewayFormatted)
        XCTAssertFalse(NotificationPayload(userInfo: ["mindroom_plain": false]).isGatewayFormatted)
        XCTAssertFalse(NotificationPayload(userInfo: ["mindroom_plain": 2]).isGatewayFormatted)
        XCTAssertFalse(NotificationPayload(userInfo: ["mindroom_plain": "1"]).isGatewayFormatted)
        XCTAssertFalse(NotificationPayload(userInfo: [:]).isGatewayFormatted)
    }

    func testDetectsRingPayloadOnlyForDictionaries() {
        let ringPayload = NotificationPayload(userInfo: ["mindroom_ring": ["call_id": "c1"]])
        XCTAssertTrue(ringPayload.isRing)

        XCTAssertFalse(NotificationPayload(userInfo: ["mindroom_ring": NSNull()]).isRing)
        XCTAssertFalse(NotificationPayload(userInfo: ["mindroom_ring": "ring"]).isRing)
        XCTAssertFalse(NotificationPayload(userInfo: ["mindroom_ring": true]).isRing)
        XCTAssertFalse(NotificationPayload(userInfo: ["mindroom_ring": 1]).isRing)
    }

    func testEffectiveDisplayNameAndRoomNameFallbacks() {
        let withNames = NotificationPayload(
            sender: "@alice:mindroom.chat",
            senderDisplayName: "Alice",
            roomName: "General"
        )
        XCTAssertEqual(withNames.effectiveSenderDisplayName(fallbackTitle: "Fallback"), "Alice")
        XCTAssertEqual(withNames.effectiveRoomName(fallbackSubtitle: "Sub"), "General")

        let missingNames = NotificationPayload(sender: "@alice:mindroom.chat")
        XCTAssertEqual(missingNames.effectiveSenderDisplayName(fallbackTitle: "Fallback Title"), "Fallback Title")
        XCTAssertEqual(missingNames.effectiveSenderDisplayName(fallbackTitle: "   "), "@alice:mindroom.chat")
        XCTAssertEqual(missingNames.effectiveRoomName(fallbackSubtitle: "Room Subtitle"), "Room Subtitle")
        XCTAssertNil(missingNames.effectiveRoomName(fallbackSubtitle: "  "))
    }
}
