import XCTest
@testable import MindRoomWatchKit

private let me = "@bas:x"
private let agent = "@mindroom_mind:x"

private func event(_ id: String, _ ts: Int, sender: String = agent, type: String = "m.room.message", _ content: JSON) -> JSON {
    ["type": type, "event_id": id, "origin_server_ts": ts, "sender": sender, "content": content]
}

private func inThread(_ content: JSON) -> JSON {
    var content = content
    content["m.relates_to"] = ["rel_type": "m.thread", "event_id": "$root"]
    return content
}

private let voiceRoot = event("$root", 1, sender: me, [
    "msgtype": "m.audio", "body": "voice-message.m4a", "org.matrix.msc3245.voice": [:] as JSON,
])

final class ThreadSnapshotTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_000)

    func testCustomApprovalRequiresAnchoredRosterAndIsRemovedOnRevocation() throws {
        let sender = "@custom:x"
        let steward = "@mindroom_steward:x"
        var approval = card("$card", 11)
        approval["sender"] = sender
        func state(bound: String, accounts: [String]) -> TrustedAccounts {
            TrustedAccounts.inRoom(state: [
                ["type": "m.room.power_levels", "state_key": "", "content": ["users": [bound: 100]]],
                ["type": "io.mindroom.router", "state_key": "", "sender": bound, "content": ["user_id": bound]],
                ["type": "io.mindroom.accounts", "state_key": bound, "sender": bound,
                 "content": ["accounts": accounts, "owner_user_id": sender] as JSON],
            ], viewer: me)
        }
        let events = try XCTUnwrap(ThreadSnapshot.kept((voiceRoot, [approval]), ownUserId: me))
        func build(_ trust: TrustedAccounts) -> ThreadSnapshot {
            ThreadSnapshot.build(root: events.root, related: events.related, ownUserId: me, now: now, trust: trust)
        }
        XCTAssertTrue(build(state(bound: sender, accounts: [sender])).approvals.isEmpty)
        let anchored = state(bound: steward, accounts: [sender, "@foreign:elsewhere.org"])
        XCTAssertEqual(anchored.ownerUserId, sender)
        XCTAssertEqual(anchored.agents, [steward, sender])
        XCTAssertEqual(build(anchored).pendingApproval?.eventId, "$card")
        let revoked = state(bound: steward, accounts: [])
        XCTAssertNil(revoked.ownerUserId)
        XCTAssertTrue(build(revoked).approvals.isEmpty)
    }

    func testCustomStewardAndJoinedRosterFoldVoiceEchoesWithoutAgentTrust() {
        let member = "@writer:x"
        // A privileged binding works even when the steward is on a different homeserver.
        for steward in ["@steward:x", "@steward:elsewhere.org"] {
            let trust = voiceFoldTrust(bound: steward, member: member, joined: true)
            for sender in [steward, member] {
                XCTAssertFalse(trust.isAgent(sender, viewer: me))
                var approval = card("$card", 3)
                approval["sender"] = sender
                let transcript = echo("$echo", 2, of: "$root", "🎤 Hello", sender: sender)
                let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [transcript, approval], ownUserId: me, now: now, trust: trust)
                XCTAssertEqual(snapshot.title, "🎤 Hello")
                XCTAssertEqual(ids(snapshot), ["$root"])
                XCTAssertTrue(snapshot.approvals.isEmpty)
            }
        }
    }

    func testAnchoredRosterFoldsVoiceEchoesOnlyAfterJoining() {
        let steward = "@mindroom_steward:x", member = "@writer:x"
        let transcript = echo("$echo", 2, of: "$root", "🎤 Hello", sender: member)
        for joined in [false, true] {
            let trust = voiceFoldTrust(bound: steward, member: member, joined: joined)
            XCTAssertTrue(trust.isAgent(member, viewer: me))
            let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [transcript], ownUserId: me, now: now, trust: trust)
            XCTAssertEqual(snapshot.title, joined ? "🎤 Hello" : "Voice message")
            XCTAssertEqual(ids(snapshot), joined ? ["$root"] : ["$root", "$echo"])
        }
    }

    func testFederatedViewerFoldsJoinedRosterEchoWithoutAgentTrust() {
        let viewer = "@viewer:other.org", steward = "@mindroom_steward:home.org", member = "@agent:home.org"
        let trust = voiceFoldTrust(bound: steward, member: member, joined: true, viewer: viewer)
        XCTAssertFalse(trust.isAgent(member, viewer: viewer))
        let transcript = echo("$echo", 2, of: "$root", "🎤 Hello", sender: member)
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [transcript], ownUserId: viewer, now: now, trust: trust)
        XCTAssertEqual(snapshot.title, "🎤 Hello")
        XCTAssertEqual(ids(snapshot), ["$root"])
    }

    private func voiceFoldTrust(bound: String, member: String, joined: Bool, viewer: String = me) -> TrustedAccounts {
        var state: [JSON] = [
            ["type": "m.room.power_levels", "state_key": "", "content": ["users": [bound: 100]]],
            ["type": "io.mindroom.router", "state_key": "", "sender": bound, "content": ["user_id": bound]],
            ["type": "io.mindroom.accounts", "state_key": bound, "sender": bound, "content": ["accounts": [member]]],
        ]
        if joined { state.append(["type": "m.room.member", "state_key": member, "content": ["membership": "join"]]) }
        return TrustedAccounts.inRoom(state: state, viewer: viewer)
    }

    func testVoiceRootTakesTheTranscriptAsTitleAndAgentReplyAsLine() {
        let echo = event("$echo", 2, sender: "@mindroom_router:x", ["msgtype": "m.text", "body": "Router agent is transcribing…",
            "com.mindroom.visible_router_voice_echo": true,
            "m.relates_to": ["rel_type": "m.thread", "event_id": "$root", "m.in_reply_to": ["event_id": "$root"]] as JSON])
        let echoEdit = event("$echoEdit", 3, sender: "@mindroom_router:x", ["m.new_content": ["body": "🎤 Remind me to call the dentist",
            "com.mindroom.visible_router_voice_echo": true] as JSON,
            "m.relates_to": ["rel_type": "m.replace", "event_id": "$echo"] as JSON])
        let reply = event("$reply", 4, inThread(["msgtype": "m.text", "body": "…"]))
        let replyEdit = event("$replyEdit", 5, ["m.new_content": ["body": "🔧 `scheduler` [1]\nReminder set for **Saturday**.",
            "io.mindroom.ai_run": ["version": 1, "status": "completed"]] as JSON,
            "m.relates_to": ["rel_type": "m.replace", "event_id": "$reply"] as JSON])
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [echo, echoEdit, reply, replyEdit], ownUserId: me, now: now,
                                            trust: TrustedAccounts(foldAccounts: ["@mindroom_router:x"]))
        XCTAssertTrue(snapshot.isVoiceRoot)
        XCTAssertEqual(snapshot.title, "🎤 Remind me to call the dentist")
        XCTAssertEqual(snapshot.reply?.sender, agent)
        XCTAssertEqual(snapshot.reply?.text, "Reminder set for Saturday.")
        XCTAssertEqual(snapshot.reply?.tools, 1)
        XCTAssertEqual(snapshot.reply?.run, .finished)
        XCTAssertEqual(snapshot.latestTs, 5)
        XCTAssertEqual(snapshot.rootTs, 1)
    }

    func testAITitleWinsOverTheTranscript() {
        let summary = event("$sum", 6, sender: "@mindroom_router:x", inThread(["msgtype": "m.notice", "body": "Dentist reminder",
            "io.mindroom.thread_summary": ["version": 1, "summary": "Dentist reminder"] as JSON]))
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [summary], ownUserId: me, now: now)
        XCTAssertEqual(snapshot.title, "Dentist reminder")
        XCTAssertNil(snapshot.reply)
    }

    func testRouterRelayIsNotTheReply() {
        let answer = event("$answer", 2, inThread(["msgtype": "m.text", "body": "Booked the table."]))
        let relay = event("$relay", 3, sender: "@mindroom_router:x", inThread(["msgtype": "m.text",
            "body": "@Helper could you help with this?", "com.mindroom.original_sender": me]))
        XCTAssertEqual(ThreadSnapshot.build(root: voiceRoot, related: [answer, relay], ownUserId: me, now: now).reply?.eventId, "$answer")
        XCTAssertNil(ThreadSnapshot.build(root: voiceRoot, related: [relay], ownUserId: me, now: now).reply)
    }

    func testOnlyTheSendersOwnEditsCount() {
        let reply = event("$reply", 2, inThread(["msgtype": "m.text", "body": "Booked."]))
        let forged = event("$forged", 3, sender: "@anna:x", ["m.new_content": ["body": "Cancelled everything."] as JSON,
            "m.relates_to": ["rel_type": "m.replace", "event_id": "$reply"] as JSON])
        XCTAssertEqual(ThreadSnapshot.build(root: voiceRoot, related: [reply, forged], ownUserId: me, now: now).reply?.text, "Booked.")
        XCTAssertEqual(ThreadSnapshot.pushedMessageContent(reply, related: [forged])["body"] as? String, "Booked.")
        let approved = event("$cardEdit", 4, sender: "@anna:x", type: "io.mindroom.tool_approval", ["m.new_content": ["status": "approved"] as JSON,
            "m.relates_to": ["rel_type": "m.replace", "event_id": "$c"] as JSON])
        XCTAssertEqual(ThreadSnapshot.build(root: voiceRoot, related: [card("$c", 3), approved], ownUserId: me, now: now).pendingApproval?.eventId, "$c")
    }

    func testOnlyReadableEditsOfTheReplyReplaceItsText() {
        let reply = event("$reply", 4, inThread(["msgtype": "m.text", "body": "Thinking…", "io.mindroom.stream_status": "streaming"]))
        let readable = event("$edit1", 5, ["m.new_content": ["body": "Almost", "io.mindroom.stream_status": "streaming"] as JSON,
            "m.relates_to": ["rel_type": "m.replace", "event_id": "$reply"] as JSON])
        // An encrypted edit keeps its relation in the clear and has no content to read.
        let locked = event("$edit2", 6, type: "m.room.encrypted", ["algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "x",
            "m.relates_to": ["rel_type": "m.replace", "event_id": "$reply"] as JSON])
        let malformed = event("$edit3", 7, ["m.new_content": "Not replacement content",
            "m.relates_to": ["rel_type": "m.replace", "event_id": "$reply"] as JSON])
        let wrongTarget = event("$edit4", 8, ["m.new_content": ["body": "Another message"] as JSON,
            "m.relates_to": ["rel_type": "m.replace", "event_id": "$other"] as JSON])
        let invalid = [locked, malformed, wrongTarget]
        for (edits, expected) in [(invalid + [readable], "Almost"), (invalid, "Thinking…")] {
            let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [reply] + edits, ownUserId: me, now: now)
            XCTAssertEqual(snapshot.reply?.text, expected)
            XCTAssertEqual(ThreadSnapshot.pushedMessageContent(reply, related: edits)["body"] as? String, expected)
        }
    }

    func testAnEditedSummaryRetitlesTheThread() {
        let summary = event("$sum", 6, sender: "@mindroom_router:x", inThread(["msgtype": "m.notice", "body": "Dentist",
            "io.mindroom.thread_summary": ["version": 1, "summary": "Dentist"] as JSON]))
        let edit = event("$sumEdit", 7, sender: "@mindroom_router:x", ["m.new_content": ["msgtype": "m.notice", "body": "Dentist on Friday",
            "io.mindroom.thread_summary": ["version": 1, "summary": "Dentist on Friday"] as JSON] as JSON,
            "m.relates_to": ["rel_type": "m.replace", "event_id": "$sum"] as JSON])
        XCTAssertEqual(ThreadSnapshot.build(root: voiceRoot, related: [summary, edit], ownUserId: me, now: now).title, "Dentist on Friday")
    }

    func testAPushedEventActsOnlyWhereTheThreadDoes() {
        let mine = card("$mine", 3)
        let anna = card("$anna", 4, extra: ["approver_user_id": "@anna:x"])
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [mine, anna], ownUserId: me, now: now)
        XCTAssertEqual(snapshot.pushed(eventId: "$mine"), .approval(snapshot.approvals[0], actionable: true))
        XCTAssertEqual(snapshot.pushed(eventId: "$anna"), .approval(snapshot.approvals[1], actionable: false))
        let asked = ThreadSnapshot.build(root: voiceRoot, related: [question("$q", 3)], ownUserId: me, now: now)
        XCTAssertEqual(asked.pushed(eventId: "$q"), .question(asked.openQuestion!))
        let stale = ThreadSnapshot.build(root: voiceRoot, related: [question("$q", 3)], ownUserId: me, now: Date(timeIntervalSince1970: 8 * 24 * 3600))
        XCTAssertEqual(stale.pushed(eventId: "$q"), .message)
    }

    func testOnlyRosterDependentPushesNeedTheRoomStateRead() {
        let ordinary = event("$plain", 2, sender: "@helper:x", ["msgtype": "m.text", "body": "hello"])
        let prefixApproval = card("$prefix", 3)
        var customApproval = card("$custom", 4)
        customApproval["sender"] = "@helper:x"
        XCTAssertFalse(ThreadSnapshot.pushedRequiresRoomTrust(ordinary, related: [customApproval], viewer: me, now: now))
        XCTAssertFalse(ThreadSnapshot.pushedRequiresRoomTrust(prefixApproval, related: [], viewer: me, now: now))
        XCTAssertTrue(ThreadSnapshot.pushedRequiresRoomTrust(prefixApproval, related: [prefixApproval, customApproval], viewer: me, now: now))
        XCTAssertTrue(ThreadSnapshot.pushedRequiresRoomTrust(customApproval, related: [], viewer: me, now: now))
        XCTAssertTrue(ThreadSnapshot.pushedRequiresRoomTrust(question("$q", 5), related: [], viewer: me, now: now))
    }

    func testNewerCustomApprovalOnlyNeedsRoomStateWhenItCanDisplaceThePushedCard() {
        let prefix = card("$prefix", 3)
        let helper = "@helper:x"
        let forSomeoneElse = card("$other", 4, sender: helper, extra: ["approver_user_id": "@anna:x"])
        let expired = card("$expired", 5, sender: helper, extra: ["expires_at": "1970-01-01T00:01:00Z"])
        let custom = card("$custom", 6, sender: helper, extra: ["approver_user_id": me])
        let edit = event("$decided", 7, sender: helper, type: ApprovalCard.eventType, [
            "m.new_content": ["status": "approved"], "m.relates_to": ["rel_type": "m.replace", "event_id": "$custom"],
        ])
        let pending = [prefix, forSomeoneElse, expired, custom]
        XCTAssertFalse(ThreadSnapshot.pushedRequiresRoomTrust(prefix, related: [prefix, forSomeoneElse], viewer: me, now: now))
        XCTAssertFalse(ThreadSnapshot.pushedRequiresRoomTrust(prefix, related: [prefix, expired], viewer: me, now: now))
        XCTAssertFalse(ThreadSnapshot.pushedRequiresRoomTrust(prefix, related: pending + [edit], viewer: me, now: now))
        XCTAssertTrue(ThreadSnapshot.pushedRequiresRoomTrust(prefix, related: pending, viewer: me, now: now))
        let newerPrefix = card("$newer", 8)
        XCTAssertFalse(ThreadSnapshot.pushedRequiresRoomTrust(prefix, related: pending + [newerPrefix], viewer: me, now: now))
    }

    func testAPushedEditIsAboutTheMessageItFinished() {
        // The homeserver pushes the edit that finished an agent's reply, not the reply.
        let edit = event("$edit", 5, ["body": "* done", "m.new_content": ["msgtype": "m.text", "body": "done"],
                                      "m.relates_to": ["rel_type": "m.replace", "event_id": "$reply"]])
        XCTAssertEqual(ThreadSnapshot.pushedEventId(of: edit), "$reply")
        XCTAssertEqual(ThreadSnapshot.pushedEventId(of: question("$q", 3)), "$q")
    }

    func testThreadRootOfAPushedEvent() {
        XCTAssertEqual(ThreadSnapshot.threadRootId(of: question("$q", 3)), "$root")
        XCTAssertEqual(ThreadSnapshot.threadRootId(of: voiceRoot), "$root")
        XCTAssertEqual(ThreadSnapshot.threadRootId(of: event("$plain", 2, ["msgtype": "m.text", "body": "hi"])), "$plain")
    }

    func testTextRootIsItsOwnTitleWithoutAnswer() {
        let root = event("$root", 1, sender: me, ["msgtype": "m.text", "body": "Book a table for **four**"])
        let snapshot = ThreadSnapshot.build(root: root, related: [], ownUserId: me, now: now)
        XCTAssertFalse(snapshot.isVoiceRoot)
        XCTAssertEqual(snapshot.title, "Book a table for four")
        XCTAssertEqual(snapshot.latestTs, 1)
    }

    func testPendingApprovalUntilItsEdit() {
        for type in ["io.mindroom.tool_approval", "m.room.message"] {
            var content: JSON = ["body": "Approval required", "tool_name": "send_email", "status": "pending",
                                 "arguments": ["to": "sample@example.org"] as JSON, "thread_id": "$root"]
            if type == "m.room.message" {
                content["msgtype"] = "m.notice"
                content["io.mindroom.tool_approval"] = true
            }
            let card = event("$card", 3, type: type, inThread(content))
            let pending = ThreadSnapshot.build(root: voiceRoot, related: [card], ownUserId: me, now: now)
            XCTAssertEqual(pending.pendingApproval?.eventId, "$card")
            XCTAssertNil(pending.reply)
            content["status"] = "approved"
            let approved = event("$cardEdit", 4, type: type, ["m.new_content": content,
                "m.relates_to": ["rel_type": "m.replace", "event_id": "$card"] as JSON])
            let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [card, approved], ownUserId: me, now: now)
            XCTAssertNil(snapshot.pendingApproval)
            XCTAssertEqual(snapshot.approvals.first?.status, .approved)
            XCTAssertNil(snapshot.reply)
        }
    }

    private func card(_ id: String, _ ts: Int, sender: String = "@mindroom_router:x", extra: JSON = [:]) -> JSON {
        var content: JSON = ["msgtype": "io.mindroom.tool_approval", "body": "approval", "tool_name": "send_email", "status": "pending",
                             "arguments": ["to": "a"] as JSON, "thread_id": "$root"]
        extra.forEach { content[$0.key] = $0.value }
        return event(id, ts, sender: sender, type: "io.mindroom.tool_approval", inThread(content))
    }

    func testCardsForSomeoneElseOrFromPeopleDoNotNeedYou() {
        XCTAssertNil(ThreadSnapshot.build(root: voiceRoot, related: [card("$c", 3, extra: ["approver_user_id": "@anna:x"])], ownUserId: me, now: now).pendingApproval)
        XCTAssertNil(ThreadSnapshot.build(root: voiceRoot, related: [card("$c", 3, sender: "@anna:x")], ownUserId: me, now: now).pendingApproval)
        XCTAssertNil(ThreadSnapshot.build(root: voiceRoot, related: [card("$c", 3, sender: "@mindroom_router:other.server")], ownUserId: me, now: now).pendingApproval)
        XCTAssertEqual(ThreadSnapshot.build(root: voiceRoot, related: [card("$c", 3, extra: ["approver_user_id": me])], ownUserId: me, now: now).pendingApproval?.eventId, "$c")
    }

    func testUnreviewableCardIsNotApprovable() throws {
        let parsed = try XCTUnwrap(ApprovalCard.parse(card("$c", 3, extra: ["approvable": false]), viewer: me))
        XCTAssertFalse(parsed.approvable)
        XCTAssertTrue(try XCTUnwrap(ApprovalCard.parse(card("$c", 3), viewer: me)).approvable)
    }

    private func question(_ id: String, _ ts: Int, text: String = "Which flight?", source: String? = nil) -> JSON {
        var interactive: JSON = ["question_text": text, "options": ["✈️": "a", "🌙": "b", "1": "b", "2": "a"] as JSON,
                                 "option_labels": ["✈️": "07:10", "🌙": "21:35"] as JSON]
        if let source { interactive["source_event_id"] = source }
        return event(id, ts, inThread(["msgtype": "m.text", "body": "Which?", "io.mindroom.interactive": interactive]))
    }

    func testOptionsKeepTheAgentsOrder() {
        // The number keys give the order: 1 is 🌙's value, 2 is ✈️'s.
        XCTAssertEqual(ThreadSnapshot.build(root: voiceRoot, related: [question("$q", 3)], ownUserId: me, now: now).openQuestion?.options.map(\.key), ["🌙", "✈️"])
    }

    func testOnlyTheNewestAgentReplyAsks() {
        let later = event("$later", 5, inThread(["msgtype": "m.text", "body": "Booked it anyway."]))
        XCTAssertNil(ThreadSnapshot.build(root: voiceRoot, related: [question("$q", 3), later], ownUserId: me, now: now).openQuestion)
    }

    func testQuestionsForSomeoneElseOrStaleOrEmptyAreNotOpen() {
        let annasMessage = event("$anna", 2, sender: "@anna:x", inThread(["msgtype": "m.text", "body": "book it"]))
        XCTAssertNil(ThreadSnapshot.build(root: voiceRoot, related: [annasMessage, question("$q", 3, source: "$anna")], ownUserId: me, now: now).openQuestion)
        XCTAssertEqual(ThreadSnapshot.build(root: voiceRoot, related: [question("$q", 3, source: "$root")], ownUserId: me, now: now).openQuestion?.eventId, "$q")
        let eightDaysLater = Date(timeIntervalSince1970: 8 * 24 * 3600)
        XCTAssertNil(ThreadSnapshot.build(root: voiceRoot, related: [question("$q", 3)], ownUserId: me, now: eightDaysLater).openQuestion)
        XCTAssertNil(ThreadSnapshot.build(root: voiceRoot, related: [question("$q", 3, text: "")], ownUserId: me, now: now).openQuestion)
    }

    func testQuestionOpenUntilAnswered() {
        let question = event("$q", 3, inThread(["msgtype": "m.text", "body": "Which?", "io.mindroom.interactive": [
            "question_text": "Which flight?", "options": ["✈️": "a", "🌙": "b", "1": "a", "2": "b"] as JSON,
        ] as JSON]))
        XCTAssertEqual(ThreadSnapshot.build(root: voiceRoot, related: [question], ownUserId: me, now: now).openQuestion?.eventId, "$q")
        let reaction = event("$r", 4, sender: me, type: "m.reaction", ["m.relates_to": ["rel_type": "m.annotation", "event_id": "$q", "key": "🌙"] as JSON])
        XCTAssertNil(ThreadSnapshot.build(root: voiceRoot, related: [question, reaction], ownUserId: me, now: now).openQuestion)
        let laterMessage = event("$m", 5, sender: me, inThread(["msgtype": "m.text", "body": "2"]))
        XCTAssertNil(ThreadSnapshot.build(root: voiceRoot, related: [question, laterMessage], ownUserId: me, now: now).openQuestion)
    }

    func testRowLineAndState() {
        let reply = event("$reply", 4, inThread(["msgtype": "m.text", "body": "Done", "io.mindroom.stream_status": "streaming"]))
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [reply], ownUserId: me, now: now)
        XCTAssertEqual(snapshot.rowState, .running)
        let stopped = ThreadSnapshot.build(root: voiceRoot, related: [event("$reply", 4, inThread(["msgtype": "m.text", "body": "Done"]))], ownUserId: me, now: now)
        XCTAssertEqual(stopped.rowState, .idle(Date(timeIntervalSince1970: 0.004)))
    }

    func testAReplyStillStreamingAfterAnApprovalCardIsRunning() {
        // The agent's reply began before the card and goes on once the card is approved.
        let reply = event("$reply", 2, inThread(["msgtype": "m.text", "body": "…", "io.mindroom.stream_status": "streaming"]))
        let approved = event("$cardEdit", 4, sender: "@mindroom_router:x", type: "io.mindroom.tool_approval",
                             ["m.new_content": ["status": "approved"] as JSON,
                              "m.relates_to": ["rel_type": "m.replace", "event_id": "$card"] as JSON])
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [reply, card("$card", 3), approved], ownUserId: me, now: now)
        XCTAssertNil(snapshot.pendingApproval)
        XCTAssertEqual(snapshot.rowState, .running)
    }

    func testTheRowsTimeIsItsNewestEdit() {
        let reply = event("$reply", 2, inThread(["msgtype": "m.text", "body": "…"]))
        let done = event("$done", 9, ["m.new_content": ["body": "Done", "io.mindroom.ai_run": ["version": 1, "status": "completed"]] as JSON,
                                      "m.relates_to": ["rel_type": "m.replace", "event_id": "$reply"] as JSON])
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [reply, done], ownUserId: me, now: now)
        XCTAssertEqual(snapshot.latestTs, 9)
        XCTAssertEqual(snapshot.rowState, .idle(Date(timeIntervalSince1970: 0.009)))
    }

    func testAVoiceRootNamesItsFile() {
        XCTAssertEqual(ThreadSnapshot.build(root: voiceRoot, related: [], ownUserId: me, now: now).voiceFile, "voice-message.m4a")
        let captioned = event("$root", 1, sender: me, ["msgtype": "m.audio", "body": "A caption", "filename": "take.m4a",
                                                        "org.matrix.msc3245.voice": [:] as JSON])
        XCTAssertEqual(ThreadSnapshot.build(root: captioned, related: [], ownUserId: me, now: now).voiceFile, "take.m4a")
        let text = event("$root", 1, sender: me, ["msgtype": "m.text", "body": "voice-message.m4a"])
        XCTAssertNil(ThreadSnapshot.build(root: text, related: [], ownUserId: me, now: now).voiceFile)
    }

    func testUndecryptableRootIsAnEncryptedMessage() {
        let root = event("$root", 1, sender: me, type: "m.room.encrypted", ["algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "x"])
        XCTAssertEqual(ThreadSnapshot.build(root: root, related: [], ownUserId: me, now: now).title, "Encrypted message")
    }

    private func ids(_ snapshot: ThreadSnapshot) -> [String] { snapshot.entries.map(\.id) }

    private func source(_ message: ThreadSnapshot.Message?) -> JSON? {
        (message?.audio).flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? JSON }
    }

    func testTheEntriesAreTheWholeThreadInOrder() {
        let root = event("$root", 1, sender: me, ["msgtype": "m.audio", "body": "voice-message.m4a", "url": "mxc://x/take",
                                                  "org.matrix.msc3245.voice": [:] as JSON])
        let echo = event("$echo", 2, sender: "@mindroom_router:x", ["msgtype": "m.text", "body": "🎤 Book a table",
            "com.mindroom.visible_router_voice_echo": true,
            "m.relates_to": ["rel_type": "m.thread", "event_id": "$root", "m.in_reply_to": ["event_id": "$root"]] as JSON])
        let relay = event("$relay", 3, sender: "@mindroom_router:x", inThread(["msgtype": "m.text", "body": "@Helper could you?",
                                                                               "com.mindroom.original_sender": me]))
        let answer = event("$answer", 4, inThread(["msgtype": "m.text", "body": "🔧 `tables` [1]\nFor **when**?"]))
        let mine = event("$mine", 5, sender: me, inThread(["msgtype": "m.text", "body": "Tonight"]))
        let summary = event("$sum", 6, sender: "@mindroom_router:x", inThread(["msgtype": "m.notice", "body": "Table",
            "io.mindroom.thread_summary": ["version": 1, "summary": "Table"] as JSON]))
        let annas = card("$annas", 7, extra: ["approver_user_id": "@anna:x"])
        let approved = event("$annasEdit", 8, sender: "@mindroom_router:x", type: "io.mindroom.tool_approval",
                             ["m.new_content": ["status": "approved"] as JSON,
                              "m.relates_to": ["rel_type": "m.replace", "event_id": "$annas"] as JSON])
        let snapshot = ThreadSnapshot.build(root: root, related: [mine, card("$card", 9), summary, answer, relay, echo, annas],
                                            ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: ["@mindroom_router:x"]))
        // Without the router's echo, relay and title, and without the card that waits for someone else.
        XCTAssertEqual(ids(snapshot), ["$root", "$answer", "$mine", "$card"])
        guard case let .message(first) = snapshot.entries[0], case let .message(second) = snapshot.entries[1],
              case let .approval(waiting) = snapshot.entries[3] else { return XCTFail("\(snapshot.entries)") }
        // The person's voice message reads as what they said, and still plays.
        XCTAssertEqual(first, ThreadSnapshot.Message(eventId: "$root", sender: me, isOwn: true, text: "🎤 Book a table",
                                                     audio: first.audio, tools: 0, run: .none))
        XCTAssertEqual(source(first)?["url"] as? String, "mxc://x/take")
        XCTAssertEqual(second, ThreadSnapshot.Message(eventId: "$answer", sender: agent, isOwn: false, text: "For when?",
                                                      audio: nil, tools: 1, run: .none))
        XCTAssertEqual(waiting.eventId, snapshot.pendingApproval?.eventId)
        // Once decided, the other person's card is part of what happened.
        let decided = ThreadSnapshot.build(root: root, related: [answer, annas, approved], ownUserId: me, now: now)
        XCTAssertEqual(ids(decided), ["$root", "$answer", "$annas"])
    }

    func testAVoiceAnswerIsAVoiceMessageNotItsFileName() {
        // What the backend's voice tool sends: the body is the file's name, and the words are only in the audio.
        let spoken = event("$spoken", 4, inThread(["msgtype": "m.audio", "body": "voice-message.opus", "url": "mxc://x/answer",
                                                   "org.matrix.msc3245.voice": [:] as JSON]))
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [spoken], ownUserId: me, now: now)
        XCTAssertEqual(snapshot.reply?.text, "")
        XCTAssertEqual(snapshot.reply?.isVoiceOnly, true)
        XCTAssertEqual(source(snapshot.reply)?["url"] as? String, "mxc://x/answer")
        // In an encrypted room the file's keys come with the event.
        let encrypted = event("$spoken", 4, inThread(["msgtype": "m.audio", "body": "voice-message.opus",
                                                      "file": ["url": "mxc://x/secret", "v": "v2"] as JSON]))
        let file = source(ThreadSnapshot.build(root: voiceRoot, related: [encrypted], ownUserId: me, now: now).reply)?["file"] as? JSON
        XCTAssertEqual(file?["url"] as? String, "mxc://x/secret")
        XCTAssertEqual(file?["v"] as? String, "v2")
        // Text is not a voice message.
        let text = ThreadSnapshot.build(root: voiceRoot, related: [event("$t", 4, inThread(["msgtype": "m.text", "body": "Hi"]))],
                                        ownUserId: me, now: now)
        XCTAssertEqual(text.reply?.isVoiceOnly, false)
        XCTAssertNil(text.reply?.audio)
        // Audio the router wrote out has words to show, and still plays.
        let echo = event("$echo", 5, sender: "@mindroom_router:x", ["msgtype": "m.text", "body": "🎤 The table is booked",
            "com.mindroom.visible_router_voice_echo": true,
            "m.relates_to": ["rel_type": "m.thread", "event_id": "$root", "m.in_reply_to": ["event_id": "$spoken"]] as JSON])
        let written = ThreadSnapshot.build(root: voiceRoot, related: [spoken, echo], ownUserId: me, now: now,
                                           trust: TrustedAccounts(foldAccounts: ["@mindroom_router:x"])).reply
        XCTAssertEqual(written?.text, "🎤 The table is booked")
        XCTAssertEqual(written?.isVoiceOnly, false)
        XCTAssertEqual(source(written)?["url"] as? String, "mxc://x/answer")
    }

    func testAnAudioMessagesCaptionIsItsNewestOne() {
        let plain: JSON = ["msgtype": "m.audio", "body": "voice-message.opus", "url": "mxc://x/answer"]
        let captioned: JSON = ["msgtype": "m.audio", "body": "The address", "filename": "voice-message.opus", "url": "mxc://x/answer"]
        let edit = { (content: JSON) in event("$edit", 5, ["m.new_content": content,
                                                           "m.relates_to": ["rel_type": "m.replace", "event_id": "$spoken"] as JSON]) }
        // A caption added later shows, and one taken away leaves no file name behind.
        let cases: [(original: JSON, edits: [JSON], caption: String?)] = [
            (captioned, [], "The address"), (plain, [edit(captioned)], "The address"), (captioned, [edit(plain)], nil),
        ]
        for (original, edits, caption) in cases {
            let spoken = event("$spoken", 4, inThread(original))
            let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [spoken] + edits, ownUserId: me, now: now)
            XCTAssertEqual(snapshot.reply?.text, caption ?? "")
            let pushed = ThreadSnapshot.pushedMessageContent(spoken, related: edits)
            XCTAssertEqual(pushed["msgtype"] as? String, "m.audio")
            XCTAssertEqual(AudioCaption.of(pushed), caption)
        }
    }

    func testAnEditReplacesAnAudioMessageWhole() {
        let spoken = event("$spoken", 4, inThread(["msgtype": "m.audio", "body": "voice-message.opus", "url": "mxc://x/answer"]))
        let edit = { (content: JSON) in event("$edit", 5, ["m.new_content": content,
                                                           "m.relates_to": ["rel_type": "m.replace", "event_id": "$spoken"] as JSON]) }
        // Taken back in words: text, with nothing to play.
        let corrected = ThreadSnapshot.build(root: voiceRoot, related: [spoken, edit(["msgtype": "m.text", "body": "Wrong recording, ignore it"])],
                                             ownUserId: me, now: now).reply
        XCTAssertEqual(corrected?.text, "Wrong recording, ignore it")
        XCTAssertNil(corrected?.audio)
        // Recorded again: the new file plays.
        let again = ThreadSnapshot.build(root: voiceRoot, related: [spoken, edit(["msgtype": "m.audio", "body": "voice-message.opus", "url": "mxc://x/second"])],
                                         ownUserId: me, now: now).reply
        XCTAssertEqual(source(again)?["url"] as? String, "mxc://x/second")
        XCTAssertEqual(again?.isVoiceOnly, true)
        // The same for the message that starts the thread, which names it.
        let root = event("$root", 1, ["msgtype": "m.audio", "body": "voice-message.opus", "url": "mxc://x/answer"])
        let retitled = event("$rootEdit", 2, ["m.new_content": ["msgtype": "m.text", "body": "Call me back"] as JSON,
                                              "m.relates_to": ["rel_type": "m.replace", "event_id": "$root"] as JSON])
        XCTAssertEqual(ThreadSnapshot.build(root: root, related: [retitled], ownUserId: me, now: now).title, "Call me back")
    }

    func testTheHeadingIsATitleTheFirstMessageDoesNotGive() {
        let root = event("$root", 1, sender: me, ["msgtype": "m.text", "body": "Book a table"])
        let summary = event("$sum", 6, sender: "@mindroom_router:x", inThread(["msgtype": "m.notice", "body": "Dinner",
            "io.mindroom.thread_summary": ["version": 1, "summary": "Dinner"] as JSON]))
        // The first message names the thread, in text or as a voice message: no heading repeats it.
        XCTAssertNil(ThreadSnapshot.build(root: root, related: [], ownUserId: me, now: now).heading)
        let spoken = event("$root", 1, sender: me, ["msgtype": "m.audio", "body": "voice-message.m4a", "url": "mxc://x/take",
                                                    "org.matrix.msc3245.voice": [:] as JSON])
        XCTAssertNil(ThreadSnapshot.build(root: spoken, related: [], ownUserId: me, now: now).heading)
        // The router's title is one, and so is what stands for a root that cannot be read and is no entry.
        XCTAssertEqual(ThreadSnapshot.build(root: root, related: [summary], ownUserId: me, now: now).heading, "Dinner")
        let locked = event("$root", 1, sender: me, type: "m.room.encrypted", ["algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "x"])
        XCTAssertEqual(ThreadSnapshot.build(root: locked, related: [], ownUserId: me, now: now).heading, "Encrypted message")
    }

    func testAnAudioRootIsNotNamedByItsFile() {
        // The backend's voice tool leaves the voice mark out when it does not know how long the audio is.
        let root = event("$root", 1, ["msgtype": "m.audio", "body": "voice-message.opus", "url": "mxc://x/answer"])
        XCTAssertEqual(ThreadSnapshot.build(root: root, related: [], ownUserId: me, now: now).title, "Voice message")
    }

    func testAVoiceReplyInTheThreadReadsAsItsTranscript() {
        let again = event("$again", 5, sender: me, inThread(["msgtype": "m.audio", "body": "voice-message-2.m4a", "url": "mxc://x/again",
                                                             "org.matrix.msc3245.voice": [:] as JSON]))
        let echo = event("$echo", 6, sender: "@mindroom_router:x", ["msgtype": "m.text", "body": "🎤 And for two",
            "com.mindroom.visible_router_voice_echo": true,
            "m.relates_to": ["rel_type": "m.thread", "event_id": "$root", "m.in_reply_to": ["event_id": "$again"]] as JSON])
        let first = event("$root", 1, sender: me, ["msgtype": "m.audio", "body": "voice-message.m4a", "url": "mxc://x/take",
                                                   "org.matrix.msc3245.voice": [:] as JSON])
        let snapshot = ThreadSnapshot.build(root: first, related: [again, echo], ownUserId: me, now: now,
                                            trust: TrustedAccounts(foldAccounts: ["@mindroom_router:x"]))
        guard case let .message(root) = snapshot.entries[0], case let .message(reply) = snapshot.entries[1] else {
            return XCTFail("\(snapshot.entries)")
        }
        // Not yet written out: a voice message, to play.
        XCTAssertEqual(root.text, "")
        XCTAssertTrue(root.isVoiceOnly)
        XCTAssertEqual(reply.text, "🎤 And for two")
        XCTAssertFalse(reply.isVoiceOnly)
        XCTAssertEqual(snapshot.title, "Voice message")
    }

    func testTheThreadOpensAtWhatWaitsElseAtTheNewestAnswer() {
        let answer = event("$answer", 4, inThread(["msgtype": "m.text", "body": "Booked."]))
        let mine = event("$mine", 5, sender: me, inThread(["msgtype": "m.text", "body": "Thanks"]))
        XCTAssertEqual(ThreadSnapshot.build(root: voiceRoot, related: [], ownUserId: me, now: now).focusId, "$root")
        XCTAssertEqual(ThreadSnapshot.build(root: voiceRoot, related: [answer, mine], ownUserId: me, now: now).focusId, "$answer")
        XCTAssertEqual(ThreadSnapshot.build(root: voiceRoot, related: [answer, question("$q", 6)], ownUserId: me, now: now).focusId, "$q")
        XCTAssertEqual(ThreadSnapshot.build(root: voiceRoot, related: [answer, question("$q", 6), card("$card", 7)], ownUserId: me, now: now).focusId, "$card")
        // The question still comes before the newest answer when someone else wrote after it.
        let annas = event("$annas", 7, sender: "@anna:x", inThread(["msgtype": "m.text", "body": "Any of them"]))
        let asked = ThreadSnapshot.build(root: voiceRoot, related: [question("$q", 6), annas], ownUserId: me, now: now)
        XCTAssertEqual(asked.reply?.eventId, "$annas")
        XCTAssertEqual(asked.focusId, "$q")
    }

    /// MindRoom sends an agent's reply without the marker line of each tool call, and with the number of
    /// lines before that line on the call instead (`body_line`, tool trace version 3).
    func testAReplyCountsItsToolsWithTheirMarkersInItsTextOrOutOfIt() {
        let calls: [JSON] = [["type": "tool_call_completed", "tool_name": "read_file"],
                             ["type": "tool_call_started", "tool_name": "shell"]]
        let placed = calls.map { $0.merging(["body_line": 2, "at": 1]) { _, new in new } }
        // The same reply as MindRoom builds it and as Matrix holds it.
        let built: JSON = ["msgtype": "m.text", "body": "Let me check.\n\n🔧 `read_file` [1]\n\n🔧 `shell` [2] ⏳\n\nReading done.",
                           "io.mindroom.tool_trace": ["version": 2, "events": calls] as JSON]
        let held: JSON = ["msgtype": "m.text", "body": "Let me check.\n\nReading done.",
                          "io.mindroom.tool_trace": ["version": 3, "events": placed] as JSON]
        let reply = { (sender: String, content: JSON, edit: JSON?) -> ThreadSnapshot.Message? in
            let first = event("$reply", 2, sender: sender, inThread(content))
            let edits = edit.map { [event("$edit", 3, sender: sender, ["m.new_content": $0,
                "m.relates_to": ["rel_type": "m.replace", "event_id": "$reply"] as JSON])] } ?? []
            return ThreadSnapshot.build(root: voiceRoot, related: [first] + edits, ownUserId: me, now: self.now).reply
        }
        let asBuilt = reply(agent, built, nil)
        XCTAssertEqual(asBuilt?.tools, 2)
        XCTAssertEqual(asBuilt?.text, "Let me check.\n\nReading done.")
        for asHeld in [reply(agent, held, nil), reply(agent, ["msgtype": "m.text", "body": "…"], held)] {
            XCTAssertEqual(asHeld?.tools, asBuilt?.tools)
            XCTAssertEqual(asHeld?.text, asBuilt?.text)
        }
        // A reply of calls alone has no text left.
        let callsAlone = reply(agent, ["msgtype": "m.text", "body": "", "io.mindroom.tool_trace": [
            "version": 3, "events": calls.map { $0.merging(["body_line": 0, "at": 0]) { _, new in new } }] as JSON], nil)
        XCTAssertEqual(callsAlone?.tools, 2)
        XCTAssertEqual(callsAlone?.text, "")
        // A call that had no marker has no line, and counts no more than it did.
        let hidden = reply(agent, ["msgtype": "m.text", "body": "Done.", "io.mindroom.tool_trace": [
            "version": 3, "events": [placed[0], calls[1], ["body_line": 0] as JSON, ["tool_name": "shell", "body_line": "1"] as JSON]] as JSON], nil)
        XCTAssertEqual(hidden?.tools, 1)
        // A version-2 trace counts nothing: its calls are the lines of its text.
        XCTAssertEqual(reply(agent, ["msgtype": "m.text", "body": "Done.", "io.mindroom.tool_trace": [
            "version": 2, "events": placed] as JSON], nil)?.tools, 0)
        // An agent of another homeserver counts the same in its text or out of it: a count trusts nothing.
        let elsewhere = "@mindroom_mind:elsewhere.example"
        XCTAssertEqual(reply(elsewhere, built, nil)?.tools, 2)
        for asHeld in [reply(elsewhere, held, nil), reply(elsewhere, ["msgtype": "m.text", "body": "…"], held)] {
            XCTAssertEqual(asHeld?.tools, 2)
            XCTAssertEqual(asHeld?.text, asBuilt?.text)
        }
        // A person has no tool trace.
        XCTAssertEqual(reply("@anna:x", held, nil)?.tools, 0)
    }

    func testUndecryptableEventsAreSkipped() {
        let encrypted = event("$enc", 4, type: "m.room.encrypted", ["algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "x"])
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [encrypted], ownUserId: me, now: now)
        XCTAssertNil(snapshot.reply)
        XCTAssertEqual(snapshot.latestTs, 1)
    }

    func testUntrustedVoiceEchoDoesNotFoldOrHide() {
        let forged = event("$forged", 2, sender: "@mallory:x", [
            "msgtype": "m.text",
            "body": "🎤 Forged transcript",
            "com.mindroom.visible_router_voice_echo": true,
            "com.mindroom.voice_source_event_id": "$root",
            "m.relates_to": ["rel_type": "m.thread", "event_id": "$root", "m.in_reply_to": ["event_id": "$root"]] as JSON,
        ])
        // Default empty trusted set fails closed.
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [forged], ownUserId: me, now: now)
        XCTAssertEqual(snapshot.title, "Voice message")
        XCTAssertEqual(ids(snapshot), ["$root", "$forged"])
        XCTAssertEqual(snapshot.reply?.eventId, "$forged")
        XCTAssertEqual(snapshot.reply?.text, "🎤 Forged transcript")
        // Also ignored when another account is trusted.
        let withOtherTrusted = ThreadSnapshot.build(root: voiceRoot, related: [forged], ownUserId: me, now: now,
                                                    trust: TrustedAccounts(foldAccounts: ["@mindroom_router:x", agent]))
        XCTAssertEqual(withOtherTrusted.title, "Voice message")
        XCTAssertEqual(ids(withOtherTrusted), ["$root", "$forged"])
    }

    func testTrustedRosterAgentVoiceEchoFoldsAndHides() {
        let echo = event("$echo", 2, sender: agent, [
            "msgtype": "m.text",
            "body": "🎤 Book a flight",
            "com.mindroom.visible_router_voice_echo": true,
            "com.mindroom.voice_source_event_id": "$root",
            "m.relates_to": ["rel_type": "m.thread", "event_id": "$root"] as JSON,
        ])
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [echo], ownUserId: me, now: now,
                                            trust: TrustedAccounts(foldAccounts: ["@mindroom_router:x", agent]))
        XCTAssertEqual(snapshot.title, "🎤 Book a flight")
        XCTAssertEqual(ids(snapshot), ["$root"])
        XCTAssertNil(snapshot.reply)
    }

    func testRawAudioFallbackEchoStaysVisibleEvenFromTrustedSender() {
        let fallback = event("$fallback", 2, sender: agent, [
            "msgtype": "m.text",
            "body": "🎤 [Attached voice message]",
            "com.mindroom.visible_router_voice_echo": true,
            "com.mindroom.voice_source_event_id": "$root",
            "com.mindroom.voice_raw_audio_fallback": true,
            "m.relates_to": ["rel_type": "m.thread", "event_id": "$root"] as JSON,
        ])
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [fallback], ownUserId: me, now: now,
                                            trust: TrustedAccounts(foldAccounts: [agent]))
        XCTAssertEqual(snapshot.title, "Voice message")
        XCTAssertEqual(ids(snapshot), ["$root", "$fallback"])
        // Same when a placeholder is edited into a raw-audio fallback.
        let placeholder = event("$p", 2, sender: agent, [
            "msgtype": "m.text",
            "body": "Router agent is transcribing…",
            "com.mindroom.visible_router_voice_echo": true,
            "com.mindroom.voice_source_event_id": "$root",
            "m.relates_to": ["rel_type": "m.thread", "event_id": "$root"] as JSON,
        ])
        let editedFallback = event("$pEdit", 3, sender: agent, [
            "m.new_content": [
                "msgtype": "m.text",
                "body": "🎤 [Attached voice message]",
                "com.mindroom.visible_router_voice_echo": true,
                "com.mindroom.voice_source_event_id": "$root",
                "com.mindroom.voice_raw_audio_fallback": true,
            ] as JSON,
            "m.relates_to": ["rel_type": "m.replace", "event_id": "$p"] as JSON,
        ])
        let editedSnapshot = ThreadSnapshot.build(root: voiceRoot, related: [placeholder, editedFallback], ownUserId: me, now: now,
                                                  trust: TrustedAccounts(foldAccounts: [agent]))
        XCTAssertEqual(editedSnapshot.title, "Voice message")
        XCTAssertEqual(ids(editedSnapshot), ["$root", "$p"])
    }

    func testTrustedEchoStaysVisibleWhenSourceIsNotRenderedAsAudio() {
        let makeEcho = { (id: String, target: String, body: String) in
            event(id, 5, sender: agent, [
                "msgtype": "m.text",
                "body": body,
                "com.mindroom.visible_router_voice_echo": true,
                "com.mindroom.voice_source_event_id": target,
                "m.relates_to": ["rel_type": "m.thread", "event_id": "$root"] as JSON,
            ])
        }
        // Source missing from the thread.
        let missing = ThreadSnapshot.build(root: voiceRoot, related: [makeEcho("$e1", "$missing", "🎤 Orphan")],
                                           ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: [agent]))
        XCTAssertEqual(ids(missing), ["$root", "$e1"])
        XCTAssertEqual(missing.reply?.text, "🎤 Orphan")

        // Source is an undecryptable reply.
        let encryptedReply = event("$locked", 2, type: "m.room.encrypted", ["algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "x"])
        let onEncryptedReply = ThreadSnapshot.build(root: voiceRoot, related: [encryptedReply, makeEcho("$e2", "$locked", "🎤 Locked")],
                                                    ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: [agent]))
        XCTAssertEqual(ids(onEncryptedReply), ["$root", "$e2"])

        // Source is an undecryptable root.
        let encryptedRoot = event("$root", 1, sender: me, type: "m.room.encrypted", ["algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "x"])
        let onEncryptedRoot = ThreadSnapshot.build(root: encryptedRoot, related: [makeEcho("$e3", "$root", "🎤 Root locked")],
                                                   ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: [agent]))
        XCTAssertEqual(onEncryptedRoot.title, "Encrypted message")
        XCTAssertEqual(ids(onEncryptedRoot), ["$e3"])

        // Source was redacted (empty content, no msgtype).
        let redacted = event("$redacted", 2, sender: me, [:])
        let onRedacted = ThreadSnapshot.build(root: voiceRoot, related: [redacted, makeEcho("$e4", "$redacted", "🎤 Redacted")],
                                              ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: [agent]))
        XCTAssertEqual(ids(onRedacted), ["$root", "$redacted", "$e4"])

        // Source is a plain text message, not audio.
        let textMsg = event("$txt", 2, sender: me, inThread(["msgtype": "m.text", "body": "Hello"]))
        let onText = ThreadSnapshot.build(root: voiceRoot, related: [textMsg, makeEcho("$e5", "$txt", "🎤 Not audio")],
                                          ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: [agent]))
        XCTAssertEqual(ids(onText), ["$root", "$txt", "$e5"])
    }

    func testOnlyFirstTrustedEchoForSameVoiceMessageFoldsAndHides() {
        let echo1 = event("$first", 2, sender: agent, [
            "msgtype": "m.text",
            "body": "🎤 First transcript",
            "com.mindroom.visible_router_voice_echo": true,
            "com.mindroom.voice_source_event_id": "$root",
            "m.relates_to": ["rel_type": "m.thread", "event_id": "$root"] as JSON,
        ])
        let echo2 = event("$second", 3, sender: agent, [
            "msgtype": "m.text",
            "body": "🎤 Second transcript",
            "com.mindroom.visible_router_voice_echo": true,
            "com.mindroom.voice_source_event_id": "$root",
            "m.relates_to": ["rel_type": "m.thread", "event_id": "$root"] as JSON,
        ])
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [echo1, echo2], ownUserId: me, now: now,
                                            trust: TrustedAccounts(foldAccounts: [agent]))
        XCTAssertEqual(snapshot.title, "🎤 First transcript")
        XCTAssertEqual(ids(snapshot), ["$root", "$second"])
        XCTAssertEqual(snapshot.reply?.eventId, "$second")

        // A paired legacy placeholder also claims the voice message, so a second echo stays visible.
        let placeholder = event("$p", 2, sender: agent, [
            "msgtype": "m.text",
            "body": "Router agent is transcribing…",
            "com.mindroom.visible_router_voice_echo": true,
            "com.mindroom.voice_source_event_id": "$root",
            "m.relates_to": ["rel_type": "m.thread", "event_id": "$root"] as JSON,
        ])
        let withPlaceholder = ThreadSnapshot.build(root: voiceRoot, related: [placeholder, echo2], ownUserId: me, now: now,
                                                   trust: TrustedAccounts(foldAccounts: [agent]))
        XCTAssertEqual(withPlaceholder.title, "Voice message")
        XCTAssertEqual(ids(withPlaceholder), ["$root", "$second"])
    }

    private func echo(_ id: String, _ ts: Int, of voiceId: String, _ body: String, sender: String = agent, extra: JSON = [:]) -> JSON {
        event(id, ts, sender: sender, inThread(["msgtype": "m.text", "body": body, "com.mindroom.visible_router_voice_echo": true,
                                                "com.mindroom.voice_source_event_id": voiceId].merging(extra) { $1 }))
    }

    func testATrustedEchoOfAnAudioFileThatIsNoVoiceMessageKeepsItsRow() {
        // An audio file (music, a recording somebody attached) has no voice mark: the web client folds nothing under it.
        let song = event("$song", 2, sender: me, inThread(["msgtype": "m.audio", "body": "song.mp3", "url": "mxc://x/song"]))
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [song, echo("$echo", 3, of: "$song", "🎤 Not its words")],
                                            ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: [agent]))
        XCTAssertEqual(ids(snapshot), ["$root", "$song", "$echo"])
        guard case let .message(shown) = snapshot.entries[1] else { return XCTFail("\(snapshot.entries)") }
        XCTAssertEqual(shown.text, "")
        // The stable mark counts as the unstable one does.
        let voice = event("$voice", 2, sender: me, inThread(["msgtype": "m.audio", "body": "voice.m4a", "url": "mxc://x/v", "m.voice": [:] as JSON]))
        XCTAssertEqual(ids(ThreadSnapshot.build(root: voiceRoot, related: [voice, echo("$echo", 3, of: "$voice", "🎤 Its words")],
                                                ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: [agent]))), ["$root", "$voice"])
        // A voice message edited into an audio file is one no more.
        let unmarked = event("$unmark", 3, sender: me, ["m.new_content": ["msgtype": "m.audio", "body": "song.mp3", "url": "mxc://x/song"] as JSON,
                                                         "m.relates_to": ["rel_type": "m.replace", "event_id": "$voice"] as JSON])
        XCTAssertEqual(ids(ThreadSnapshot.build(root: voiceRoot, related: [voice, unmarked, echo("$echo", 4, of: "$voice", "🎤 Its words")],
                                                ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: [agent]))), ["$root", "$voice", "$echo"])
    }

    func testAnEchoThatIsOnlyAPreviewOfALongTextKeepsItsRow() {
        let preview = echo("$preview", 2, of: "$root", "🎤 The first words…", extra: ["io.mindroom.long_text": ["version": 2] as JSON])
        let alone = ThreadSnapshot.build(root: voiceRoot, related: [preview], ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: [agent]))
        XCTAssertEqual(alone.title, "Voice message")
        XCTAssertEqual(ids(alone), ["$root", "$preview"])
        // It does not take the voice message from an echo with all of the text.
        let whole = ThreadSnapshot.build(root: voiceRoot, related: [preview, echo("$whole", 3, of: "$root", "🎤 Every word")],
                                         ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: [agent]))
        XCTAssertEqual(whole.title, "🎤 Every word")
        XCTAssertEqual(ids(whole), ["$root", "$preview"])
    }

    func testAnEchoEditedIntoAnOrdinaryMessageKeepsItsRow() {
        let edited = { (newContent: JSON) in
            event("$edit", 3, ["m.new_content": newContent, "m.relates_to": ["rel_type": "m.replace", "event_id": "$echo"] as JSON])
        }
        let first = echo("$echo", 2, of: "$root", "🎤 Book a flight")
        // The newest version is no echo (the flag left out, or false): its text is the agent's, not the speaker's.
        for flag in [nil, false] as [Bool?] {
            var content: JSON = ["msgtype": "m.text", "body": "I never said that", "com.mindroom.voice_source_event_id": "$root"]
            content["com.mindroom.visible_router_voice_echo"] = flag
            let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [first, edited(content)], ownUserId: me, now: now,
                                                trust: TrustedAccounts(foldAccounts: [agent]))
            XCTAssertEqual(snapshot.title, "Voice message")
            XCTAssertEqual(ids(snapshot), ["$root", "$echo"])
            XCTAssertEqual(snapshot.reply?.text, "I never said that")
        }
        // The newest version names the voice message: an edit can move the echo to another one.
        let again = event("$again", 2, sender: me, inThread(["msgtype": "m.audio", "body": "voice-2.m4a", "url": "mxc://x/again",
                                                             "org.matrix.msc3245.voice": [:] as JSON]))
        let moved = ThreadSnapshot.build(root: voiceRoot, related: [again, first, edited([
            "msgtype": "m.text", "body": "🎤 And for two", "com.mindroom.visible_router_voice_echo": true,
            "com.mindroom.voice_source_event_id": "$again",
        ])], ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: [agent]))
        XCTAssertEqual(moved.title, "Voice message")
        XCTAssertEqual(ids(moved), ["$root", "$again"])
        guard case let .message(shown) = moved.entries[1] else { return XCTFail("\(moved.entries)") }
        XCTAssertEqual(shown.text, "🎤 And for two")
    }

    func testAPushedQuestionKeepsItsButtonsAfterATrustedEchoOfSomeoneElsesRecording() {
        // Anna spoke after the agent asked, and her recording was written out by an agent of the room.
        let annas = event("$annas", 4, sender: "@anna:x", inThread(["msgtype": "m.audio", "body": "voice.m4a", "url": "mxc://x/anna",
                                                                    "org.matrix.msc3245.voice": [:] as JSON]))
        let related = [question("$q", 3), annas, echo("$echo", 5, of: "$annas", "🎤 Take the early one")]
        // A notification reads the thread with the room's trust, as the thread screen does: the same events and
        // trust give the same answer buttons.
        let trusted = ThreadSnapshot.build(root: voiceRoot, related: related, ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: [agent]))
        XCTAssertEqual(ids(trusted), ["$root", "$q", "$annas"])
        XCTAssertEqual(trusted.openQuestion?.eventId, "$q")
        guard case let .question(asked) = trusted.pushed(eventId: "$q") else { return XCTFail("\(trusted.pushed(eventId: "$q"))") }
        XCTAssertEqual(asked.options.map(\.key), ["🌙", "✈️"])
        // With no trust read yet nothing is hidden: the echo is the newest agent reply, and it asks nothing.
        let untrusted = ThreadSnapshot.build(root: voiceRoot, related: related, ownUserId: me, now: now)
        XCTAssertEqual(ids(untrusted), ["$root", "$q", "$annas", "$echo"])
        XCTAssertEqual(untrusted.pushed(eventId: "$q"), .message)
    }

    func testARedactedVoiceMessageTakesNoTranscriptEvenWithAnEditOfItLeft() {
        // An edit sent before the redaction can still be read, with the audio and the voice mark.
        let left = event("$rootEdit", 2, sender: me, [
            "m.new_content": ["msgtype": "m.audio", "body": "voice.m4a", "url": "mxc://x/take", "org.matrix.msc3245.voice": [:] as JSON] as JSON,
            "m.relates_to": ["rel_type": "m.replace", "event_id": "$root"] as JSON,
        ])
        // A redaction leaves a message no content; the server also marks the event.
        var marked = event("$root", 1, sender: me, [:])
        marked["unsigned"] = ["redacted_because": ["type": "m.room.redaction"] as JSON] as JSON
        for redacted in [marked, event("$root", 1, sender: me, [:])] {
            let snapshot = ThreadSnapshot.build(root: redacted, related: [left, echo("$echo", 3, of: "$root", "🎤 Deleted words")],
                                                ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: [agent]))
            XCTAssertEqual(snapshot.title, "Voice message")
            XCTAssertEqual(ids(snapshot), ["$root", "$echo"])
        }
    }

    func testTheEventsKeptForAnotherTrustBuildTheSameThread() throws {
        let replace = { (id: String) in ["rel_type": "m.replace", "event_id": id] as JSON }
        // A reply streams in edits, each with all of the text so far: only the newest is read.
        let reply = event("$reply", 4, inThread(["msgtype": "m.text", "body": "…", "io.mindroom.stream_status": "streaming"]))
        let parts = (1...3).map { part in
            event("$part\(part)", 4 + part, ["m.new_content": ["msgtype": "m.text", "body": "Part \(part)"] as JSON, "m.relates_to": replace("$reply")])
        }
        let foreign = event("$foreign", 9, sender: "@mallory:x", ["m.new_content": ["body": "Not mine to edit"] as JSON, "m.relates_to": replace("$reply")])
        let locked = event("$locked", 10, type: "m.room.encrypted", ["ciphertext": "x", "m.relates_to": replace("$reply")])
        let placeholder = echo("$echo", 2, of: "$root", VoiceEcho.placeholder)
        let written = event("$written", 3, ["m.new_content": ["msgtype": "m.text", "body": "🎤 Book a flight",
            "com.mindroom.visible_router_voice_echo": true, "com.mindroom.voice_source_event_id": "$root"] as JSON, "m.relates_to": replace("$echo")])
        // A card reads every edit of it.
        let cardEdits = ["denied", "approved"].enumerated().map { index, status in
            event("$card\(index)", 12 + index, sender: "@mindroom_router:x", type: "io.mindroom.tool_approval",
                  ["m.new_content": ["status": status] as JSON, "m.relates_to": replace("$card")])
        }
        let reaction = event("$reaction", 14, sender: me, type: "m.reaction", ["m.relates_to": ["rel_type": "m.annotation", "event_id": "$reply", "key": "👍"] as JSON])
        let related = [placeholder, written, reply] + parts + [foreign, locked, card("$card", 11)] + cardEdits + [reaction]
        let kept = try XCTUnwrap(ThreadSnapshot.kept((voiceRoot, related), ownUserId: me))
        XCTAssertEqual(kept.related.compactMap { $0["event_id"] as? String }.sorted(),
                       ["$card", "$card0", "$card1", "$echo", "$part3", "$reaction", "$reply", "$written"])
        for trusted in [[], [agent]] as [Set<String>] {
            let whole = ThreadSnapshot.build(root: voiceRoot, related: related, ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: trusted))
            XCTAssertEqual(ThreadSnapshot.build(root: kept.root, related: kept.related, ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: trusted)), whole)
            XCTAssertEqual(whole.reply?.text, "Part 3")
            XCTAssertEqual(whole.approvals.first?.status, .approved)
        }
        // No trust changes a thread without a message marked as a voice echo: nothing is kept of it.
        XCTAssertNil(ThreadSnapshot.kept((voiceRoot, [reply] + parts + [card("$card", 11)] + cardEdits), ownUserId: me))
    }

    /// The thread from all of its events, and from what is kept of them for another trust.
    private func wholeAndKept(_ related: [JSON], file: StaticString = #filePath, line: UInt = #line) throws -> [ThreadSnapshot] {
        let kept = try XCTUnwrap(ThreadSnapshot.kept((voiceRoot, related), ownUserId: me), file: file, line: line)
        return [(voiceRoot, related), kept].map {
            ThreadSnapshot.build(root: $0.root, related: $0.related, ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: [agent]))
        }
    }

    func testAnEchoTakesWhatItsNewestEditLeavesOutFromTheSendersOlderEdits() throws {
        let fallback = "com.mindroom.voice_raw_audio_fallback", source = "com.mindroom.voice_source_event_id"
        let flagged: JSON = ["msgtype": "m.text", "body": "🎤 [Attached voice message]", "com.mindroom.visible_router_voice_echo": true]
        let edit = { (id: String, ts: Int, extra: JSON) in
            event(id, ts, ["m.new_content": flagged.merging(extra) { $1 }, "m.relates_to": ["rel_type": "m.replace", "event_id": "$echo"] as JSON])
        }
        let first = echo("$echo", 3, of: "$root", VoiceEcho.placeholder)
        // As the web client's `getEditedEvent`: an edit says transcription failed, and the next one repeats the
        // flag and the voice message but not that. It is still the fallback, a row of its own.
        let failed = [first, edit("$failed", 4, [source: "$root", fallback: true]), edit("$later", 5, [source: "$root"])]
        for snapshot in try wholeAndKept(failed) {
            XCTAssertEqual(snapshot.title, "Voice message")
            XCTAssertEqual(ids(snapshot), ["$root", "$echo"])
        }
        // What is kept is the edit shown with what it took from the older ones, not every edit.
        XCTAssertEqual(try XCTUnwrap(ThreadSnapshot.kept((voiceRoot, failed), ownUserId: me)).related.count, 2)
        // What the newest edit says itself wins.
        for snapshot in try wholeAndKept([first, edit("$failed", 4, [source: "$root", fallback: true]), edit("$later", 5, [source: "$root", fallback: false])]) {
            XCTAssertEqual(ids(snapshot), ["$root"])
        }
        // The voice message an older edit names stands when the newest names none.
        let again = event("$again", 2, sender: me, inThread(["msgtype": "m.audio", "body": "voice-2.m4a", "url": "mxc://x/again",
                                                             "org.matrix.msc3245.voice": [:] as JSON]))
        for snapshot in try wholeAndKept([again, first, edit("$moved", 4, [source: "$again"]), edit("$later", 5, [:])]) {
            XCTAssertEqual(ids(snapshot), ["$root", "$again"])
            XCTAssertEqual(snapshot.title, "Voice message")
        }
    }

    func testEditsOfTheSameMillisecondCountByTheGreaterEventId() throws {
        // As the web client's `isEventOrderedAfter`, in whatever order the server gives them.
        let reply = event("$reply", 4, inThread(["msgtype": "m.text", "body": "…"]))
        let edits = ["$a", "$b"].map { id in
            event(id, 5, ["m.new_content": ["msgtype": "m.text", "body": "From \(id)"] as JSON, "m.relates_to": ["rel_type": "m.replace", "event_id": "$reply"] as JSON])
        }
        for edits in [edits, edits.reversed()] {
            XCTAssertEqual(ThreadSnapshot.pushedMessageContent(reply, related: edits)["body"] as? String, "From $b")
            for snapshot in try wholeAndKept([echo("$echo", 2, of: "$root", "🎤 Hi"), reply] + edits) {
                XCTAssertEqual(snapshot.reply?.text, "From $b")
            }
        }
    }

    func testACardPastItsDeadlineIsNotOfferedFromASnapshotReadBefore() {
        let expiring = card("$card", 3, sender: agent, extra: ["expires_at": "1970-01-01T00:20:00Z"])
        let read = ThreadSnapshot.build(root: voiceRoot, related: [expiring], ownUserId: me, now: now)
        XCTAssertEqual(read.pendingApproval?.eventId, "$card")
        XCTAssertEqual(read.at(now.addingTimeInterval(199)), read)
        // The thread opens from the snapshot the list read, after the deadline and with no network: as the
        // thread read at that time would say, the card is expired and nothing waits for the person.
        let late = read.at(now.addingTimeInterval(200))
        XCTAssertNil(late.pendingApproval)
        XCTAssertEqual(late.approvals.map(\.status), [.expired])
        XCTAssertNotEqual(late.rowState, .needsYou)
        XCTAssertEqual(late, ThreadSnapshot.build(root: voiceRoot, related: [expiring], ownUserId: me, now: now.addingTimeInterval(200)))
    }

    func testACardPastItsDeadlineLeavesAnOlderOneThatWaitsToDecide() {
        let related = [card("$older", 3, sender: agent),
                       card("$newer", 4, sender: agent, extra: ["expires_at": "1970-01-01T00:20:00Z"]),
                       card("$annas", 5, sender: agent, extra: ["approver_user_id": "@anna:x"])]
        let read = ThreadSnapshot.build(root: voiceRoot, related: related, ownUserId: me, now: now)
        XCTAssertEqual(read.pendingApproval?.eventId, "$newer")
        XCTAssertEqual(ids(read), ["$root", "$newer"])
        // After the newer card's deadline and with no network, the snapshot read before says what the thread
        // read at that time would: the older card is the one to decide, in its place among the entries.
        let late = read.at(now.addingTimeInterval(200))
        XCTAssertEqual(late.pendingApproval?.eventId, "$older")
        XCTAssertEqual(ids(late), ["$root", "$older", "$newer"])
        XCTAssertEqual(late.rowState, .needsYou)
        XCTAssertEqual(late, ThreadSnapshot.build(root: voiceRoot, related: related, ownUserId: me, now: now.addingTimeInterval(200)))
        // A clock set back: again as the thread read at that time.
        XCTAssertEqual(late.at(now), read)
    }

    func testAnApprovalCardIsNeverAVoiceEcho() {
        // A card with an echo's marks stays a card: what a notification shows of it without the room's trust
        // is what the thread shows with it.
        let marked = card("$card", 3, sender: agent, extra: ["com.mindroom.visible_router_voice_echo": true,
                                                             "com.mindroom.voice_source_event_id": "$root"])
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [marked], ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: [agent]))
        XCTAssertEqual(snapshot.pendingApproval?.eventId, "$card")
        XCTAssertEqual(snapshot.title, "Voice message")
        XCTAssertNil(ThreadSnapshot.kept((voiceRoot, [marked]), ownUserId: me))
    }

    func testAVoiceMessageWhoseShownVersionNamesNoKindTakesNoTranscript() {
        // As the web client: the version shown is audio by its own `msgtype`, not by the first version's.
        let voice = event("$voice", 2, sender: me, inThread(["msgtype": "m.audio", "body": "voice.m4a", "url": "mxc://x/v",
                                                             "org.matrix.msc3245.voice": [:] as JSON]))
        let unnamed = event("$voiceEdit", 3, sender: me, [
            "m.new_content": ["body": "voice.m4a", "url": "mxc://x/v", "org.matrix.msc3245.voice": [:] as JSON] as JSON,
            "m.relates_to": ["rel_type": "m.replace", "event_id": "$voice"] as JSON,
        ])
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [voice, unnamed, echo("$echo", 4, of: "$voice", "🎤 Its words")],
                                            ownUserId: me, now: now, trust: TrustedAccounts(foldAccounts: [agent]))
        XCTAssertEqual(ids(snapshot), ["$root", "$voice", "$echo"])
    }

    func testWorkFoldDetailsForV2MarkdownFinishedVsStreamingAndNoPreProse() {
        let finishedBody = "Looking up flights.\n🔧 `flights_search` [1]\nFound **2 options**."
        let v2Trace: JSON = [
            "version": 2,
            "events": [["type": "tool_call_completed", "tool_name": "flights_search"] as JSON],
        ]
        let finished = event("$r1", 10_000, inThread([
            "msgtype": "m.text",
            "body": finishedBody,
            "io.mindroom.stream_status": "completed",
            "io.mindroom.tool_trace": v2Trace,
        ]))
        let finSnap = ThreadSnapshot.build(root: voiceRoot, related: [finished], ownUserId: me, now: now)
        XCTAssertEqual(finSnap.reply?.toolNames, ["flights_search"])
        XCTAssertEqual(finSnap.reply?.tools, 1)
        XCTAssertEqual(finSnap.reply?.workText, "Looking up flights.")
        XCTAssertEqual(finSnap.reply?.answerText, "Found 2 options.")
        XCTAssertNil(finSnap.reply?.durationSeconds)

        // Streaming reply keeps workText nil and renders full answerText.
        let streaming = event("$r2", 10_000, inThread([
            "msgtype": "m.text",
            "body": finishedBody,
            "io.mindroom.stream_status": "streaming",
            "io.mindroom.tool_trace": v2Trace,
        ]))
        let streamSnap = ThreadSnapshot.build(root: voiceRoot, related: [streaming], ownUserId: me, now: now)
        XCTAssertEqual(streamSnap.reply?.toolNames, ["flights_search"])
        XCTAssertNil(streamSnap.reply?.workText)
        XCTAssertEqual(streamSnap.reply?.answerText, "Looking up flights.\nFound 2 options.")

        // No prose before tool call: workText stays nil even when finished.
        let noPre = event("$r3", 10_000, inThread([
            "msgtype": "m.text",
            "body": "🔧 `flights_search` [1]\nFound 2 options.",
            "io.mindroom.stream_status": "completed",
            "io.mindroom.tool_trace": v2Trace,
        ]))
        let noPreSnap = ThreadSnapshot.build(root: voiceRoot, related: [noPre], ownUserId: me, now: now)
        XCTAssertEqual(noPreSnap.reply?.toolNames, ["flights_search"])
        XCTAssertNil(noPreSnap.reply?.workText)
        XCTAssertEqual(noPreSnap.reply?.answerText, "Found 2 options.")

        // Literal marker line without a matching v2 trace stays count-only and never hides prose.
        let literal = event("$r4", 10_000, inThread([
            "msgtype": "m.text",
            "body": finishedBody,
            "io.mindroom.stream_status": "completed",
        ]))
        let literalSnap = ThreadSnapshot.build(root: voiceRoot, related: [literal], ownUserId: me, now: now)
        XCTAssertEqual(literalSnap.reply?.tools, 1)
        XCTAssertEqual(literalSnap.reply?.toolNames, [String]())
        XCTAssertNil(literalSnap.reply?.workText)
        XCTAssertEqual(literalSnap.reply?.answerText, "Looking up flights.\nFound 2 options.")

        // Hourglass-only tail after a tool call must NOT become the folded answer.
        let hourglass = event("$r5", 10_000, inThread([
            "msgtype": "m.text",
            "body": "Looking up flights.\n🔧 `flights_search` [1]\n⏳",
            "io.mindroom.stream_status": "completed",
            "io.mindroom.tool_trace": v2Trace,
        ]))
        let hourglassSnap = ThreadSnapshot.build(root: voiceRoot, related: [hourglass], ownUserId: me, now: now)
        XCTAssertEqual(hourglassSnap.reply?.toolNames, ["flights_search"])
        XCTAssertNil(hourglassSnap.reply?.workText)
        XCTAssertEqual(hourglassSnap.reply?.answerText, "Looking up flights.\n⏳")
    }

    func testV3ToolTraceExtractsToolNamesBodyLineSplitAndDuration() {
        let initial = event("$reply", 1_700_000_000_000, inThread([
            "msgtype": "m.text",
            "body": "Working…",
            "io.mindroom.stream_status": "streaming",
        ]))
        let finalEdit = event("$replyEdit", 1_700_000_014_500, [
            "m.new_content": [
                "msgtype": "m.text",
                "body": "Inspecting calendar.\n\nBooked your meeting for 3 PM.",
                "io.mindroom.stream_status": "completed",
                "io.mindroom.tool_trace": [
                    "version": 3,
                    "events": [
                        ["type": "tool_call_completed", "tool_name": "calendar_list", "body_line": 1] as JSON,
                        ["type": "tool_call_completed", "tool_name": "calendar_create", "body_line": 2] as JSON,
                    ],
                ] as JSON,
            ] as JSON,
            "m.relates_to": ["rel_type": "m.replace", "event_id": "$reply"] as JSON,
        ])
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [initial, finalEdit], ownUserId: me, now: now)
        XCTAssertEqual(snapshot.reply?.tools, 2)
        XCTAssertEqual(snapshot.reply?.toolNames, ["calendar_list", "calendar_create"])
        XCTAssertEqual(snapshot.reply?.workText, "Inspecting calendar.")
        XCTAssertEqual(snapshot.reply?.answerText, "Booked your meeting for 3 PM.")
        XCTAssertEqual(snapshot.reply?.durationSeconds, 14)

        // Sub-second edit produces nil durationSeconds even when completed.
        let fastEdit = event("$fastEdit", 1_700_000_000_400, [
            "m.new_content": ["msgtype": "m.text", "body": "Done.", "io.mindroom.stream_status": "completed"] as JSON,
            "m.relates_to": ["rel_type": "m.replace", "event_id": "$reply"] as JSON,
        ])
        let fastSnap = ThreadSnapshot.build(root: voiceRoot, related: [initial, fastEdit], ownUserId: me, now: now)
        XCTAssertNil(fastSnap.reply?.durationSeconds)
    }

    func testNonAgentAndRemoteSendersDoNotGetWorkFoldNamesOrDuration() {
        let v2Body = "Pre-work prose.\n🔧 `web_search` [1]\nFinal answer."
        let v3Content: JSON = [
            "msgtype": "m.text",
            "body": "Pre-work prose.\n\nFinal answer.",
            "io.mindroom.tool_trace": [
                "version": 3,
                "events": [["type": "tool_call_completed", "tool_name": "read_file", "body_line": 2] as JSON],
            ] as JSON,
        ]
        let buildEditedReply = { (sender: String, content: JSON) -> ThreadSnapshot.Message? in
            let initial = event("$r", 1_700_000_000_000, sender: sender, inThread(["msgtype": "m.text", "body": "…"]))
            let edit = event("$e", 1_700_000_012_000, sender: sender, [
                "m.new_content": content,
                "m.relates_to": ["rel_type": "m.replace", "event_id": "$r"] as JSON,
            ])
            return ThreadSnapshot.build(root: voiceRoot, related: [initial, edit], ownUserId: me, now: self.now).reply
        }

        // Ordinary local user with v2 markdown tool line: keeps legacy count, no names/fold/duration.
        let userV2 = buildEditedReply("@anna:x", ["msgtype": "m.text", "body": v2Body])
        XCTAssertEqual(userV2?.tools, 1)
        XCTAssertEqual(userV2?.toolNames, [String]())
        XCTAssertNil(userV2?.workText)
        XCTAssertEqual(userV2?.answerText, userV2?.text)
        XCTAssertNil(userV2?.durationSeconds)

        // Ordinary local user with v3 tool trace: zero tools, no names/fold/duration.
        let userV3 = buildEditedReply("@anna:x", v3Content)
        XCTAssertEqual(userV3?.tools, 0)
        XCTAssertEqual(userV3?.toolNames, [String]())
        XCTAssertNil(userV3?.workText)
        XCTAssertEqual(userV3?.answerText, userV3?.text)
        XCTAssertNil(userV3?.durationSeconds)

        // Remote homeserver mindroom_* sender: keeps legacy count, no names/fold/duration.
        let remote = "@mindroom_mind:elsewhere.example"
        let remoteV2 = buildEditedReply(remote, ["msgtype": "m.text", "body": v2Body])
        XCTAssertEqual(remoteV2?.tools, 1)
        XCTAssertEqual(remoteV2?.toolNames, [String]())
        XCTAssertNil(remoteV2?.workText)
        XCTAssertEqual(remoteV2?.answerText, remoteV2?.text)
        XCTAssertNil(remoteV2?.durationSeconds)

        let remoteV3 = buildEditedReply(remote, v3Content)
        XCTAssertEqual(remoteV3?.tools, 1)
        XCTAssertEqual(remoteV3?.toolNames, [String]())
        XCTAssertNil(remoteV3?.workText)
        XCTAssertEqual(remoteV3?.answerText, remoteV3?.text)
        XCTAssertNil(remoteV3?.durationSeconds)
    }

    func testV3BodyLineSplitsStrictlyOnLFNotUnicodeLineSeparator() {
        // \u{2028} inside line 0 must NOT increment the LF line index.
        let body = "Checking\u{2028}calendar.\nBooked for 3 PM."
        let reply = event("$r", 10_000, inThread([
            "msgtype": "m.text",
            "body": body,
            "io.mindroom.stream_status": "completed",
            "io.mindroom.tool_trace": [
                "version": 3,
                "events": [["type": "tool_call_completed", "tool_name": "calendar_create", "body_line": 1] as JSON],
            ] as JSON,
        ]))
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [reply], ownUserId: me, now: now)
        XCTAssertEqual(snapshot.reply?.toolNames, ["calendar_create"])
        XCTAssertEqual(snapshot.reply?.workText, "Checking\ncalendar.")
        XCTAssertEqual(snapshot.reply?.answerText, "Booked for 3 PM.")
    }

    func testV3BodyLineSplitsStrictlyOnLFIncludingCRLF() {
        // Swift treats "\r\n" as one Character, so splitting on LF byte 0x0A is required to match web's split('\n').
        let body = "Step A\r\nStep B\nBooked.\nAt 3 PM."
        let reply = event("$r", 10_000, inThread([
            "msgtype": "m.text",
            "body": body,
            "io.mindroom.stream_status": "completed",
            "io.mindroom.tool_trace": [
                "version": 3,
                "events": [["type": "tool_call_completed", "tool_name": "calendar_create", "body_line": 2] as JSON],
            ] as JSON,
        ]))
        let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [reply], ownUserId: me, now: now)
        XCTAssertEqual(snapshot.reply?.toolNames, ["calendar_create"])
        XCTAssertEqual(snapshot.reply?.workText, "Step A\nStep B")
        XCTAssertEqual(snapshot.reply?.answerText, "Booked.\nAt 3 PM.")
    }

    func testPausedStoppedAndFencedV3RepliesKeepFullTextUnfolded() {
        let body = "Checking staging first.\nWaiting for approval."
        let makeReply = { (status: String) -> ThreadSnapshot.Message? in
            let initial = event("$r", 1_700_000_000_000, inThread(["msgtype": "m.text", "body": "…", "io.mindroom.stream_status": "streaming"]))
            let edit = event("$e", 1_700_000_012_000, [
                "m.new_content": [
                    "msgtype": "m.text",
                    "body": body,
                    "io.mindroom.stream_status": status,
                    "io.mindroom.tool_trace": [
                        "version": 3,
                        "events": [["type": "tool_call_started", "tool_name": "check_health", "body_line": 1] as JSON],
                    ] as JSON,
                ] as JSON,
                "m.relates_to": ["rel_type": "m.replace", "event_id": "$r"] as JSON,
            ])
            return ThreadSnapshot.build(root: voiceRoot, related: [initial, edit], ownUserId: me, now: self.now).reply
        }
        // Approval-pending and cancelled runs must keep full prose visible and audible, and omit elapsed duration.
        for status in ["approval_pending", "cancelled", "error"] {
            let reply = makeReply(status)
            XCTAssertEqual(reply?.toolNames, ["check_health"], "status=\(status)")
            XCTAssertNil(reply?.workText, "status=\(status)")
            XCTAssertEqual(reply?.answerText, reply?.text, "status=\(status)")
            XCTAssertNil(reply?.durationSeconds, "status=\(status)")
        }

        // A body_line inside an open code fence must not split or strip literal fenced lines.
        let fencedBody = "Example:\n```\n🔧 `demo` [1]\n```\nDone."
        let fencedReply = event("$rf", 10_000, inThread([
            "msgtype": "m.text",
            "body": fencedBody,
            "io.mindroom.stream_status": "completed",
            "io.mindroom.tool_trace": [
                "version": 3,
                "events": [["type": "tool_call_completed", "tool_name": "shell", "body_line": 2] as JSON],
            ] as JSON,
        ]))
        let fencedSnap = ThreadSnapshot.build(root: voiceRoot, related: [fencedReply], ownUserId: me, now: now)
        XCTAssertEqual(fencedSnap.reply?.toolNames, ["shell"])
        XCTAssertNil(fencedSnap.reply?.workText)
        XCTAssertEqual(fencedSnap.reply?.answerText, "Example:\n🔧 `demo` [1]\nDone.")
        // Mixed bare-CR inside an LF-indexed body must keep fenced code intact (matching withToolDetails).
        let mixedBody = "Checking.\n\nResult:\n~~~\rreturn 42\r~~~"
        let mixedReply = event("$rm", 10_000, inThread([
            "msgtype": "m.text",
            "body": mixedBody,
            "io.mindroom.stream_status": "completed",
            "io.mindroom.tool_trace": [
                "version": 3,
                "events": [["type": "tool_call_completed", "tool_name": "eval", "body_line": 2] as JSON],
            ] as JSON,
        ]))
        let mixedSnap = ThreadSnapshot.build(root: voiceRoot, related: [mixedReply], ownUserId: me, now: now)
        XCTAssertEqual(mixedSnap.reply?.workText, "Checking.")
        XCTAssertEqual(mixedSnap.reply?.answerText, "Result:\nreturn 42")

        // Out-of-order body_line positions must not split prose.
        let outOfOrder = event("$ro", 10_000, inThread([
            "msgtype": "m.text",
            "body": "Line 0.\nLine 1.\nLine 2.",
            "io.mindroom.stream_status": "completed",
            "io.mindroom.tool_trace": [
                "version": 3,
                "events": [
                    ["type": "tool_call_completed", "tool_name": "first", "body_line": 2] as JSON,
                    ["type": "tool_call_completed", "tool_name": "second", "body_line": 1] as JSON,
                ],
            ] as JSON,
        ]))
        let outOfOrderSnap = ThreadSnapshot.build(root: voiceRoot, related: [outOfOrder], ownUserId: me, now: now)
        XCTAssertEqual(outOfOrderSnap.reply?.toolNames, ["first", "second"])
        XCTAssertNil(outOfOrderSnap.reply?.workText)
        XCTAssertEqual(outOfOrderSnap.reply?.answerText, outOfOrderSnap.reply?.text)

        // ai_run.status=completed combined with string or record-form active/stopped/paused stream_status
        // must keep RunState, Home rowState, and WorkFoldView aligned and never fold or show duration.
        let conflictingCases: [(value: Any, expectedRun: RunState, expectedRunningRow: Bool)] = [
            ("streaming", .streaming, true),
            ("cancelled", .stopped, false),
            ("approval_pending", .none, false),
            (["state": "streaming"] as JSON, .streaming, true),
            (["status": "cancelled"] as JSON, .stopped, false),
        ]
        for testCase in conflictingCases {
            let initial = event("$rc", 1_700_000_000_000, inThread(["msgtype": "m.text", "body": "…"]))
            let edit = event("$rce", 1_700_000_012_000, [
                "m.new_content": [
                    "msgtype": "m.text",
                    "body": body,
                    "io.mindroom.ai_run": ["version": 1, "status": "completed"] as JSON,
                    "io.mindroom.stream_status": testCase.value,
                    "io.mindroom.tool_trace": [
                        "version": 3,
                        "events": [["type": "tool_call_completed", "tool_name": "check_health", "body_line": 1] as JSON],
                    ] as JSON,
                ] as JSON,
                "m.relates_to": ["rel_type": "m.replace", "event_id": "$rc"] as JSON,
            ])
            let snap = ThreadSnapshot.build(root: voiceRoot, related: [initial, edit], ownUserId: me, now: now)
            XCTAssertEqual(snap.reply?.run, testCase.expectedRun, "conflicting=\(testCase.value)")
            XCTAssertEqual(snap.rowState == .running, testCase.expectedRunningRow, "conflicting=\(testCase.value)")
            XCTAssertNil(snap.reply?.workText, "conflicting=\(testCase.value)")
            XCTAssertEqual(snap.reply?.answerText, snap.reply?.text, "conflicting=\(testCase.value)")
            XCTAssertNil(snap.reply?.durationSeconds, "conflicting=\(testCase.value)")
        }

        // Valid success aliases ("complete", "done") and wrapper-level stream_status fold cleanly.
        for alias in ["complete", "done"] {
            let reply = event("$ra", 10_000, inThread([
                "msgtype": "m.text",
                "body": body,
                "io.mindroom.stream_status": alias,
                "io.mindroom.tool_trace": [
                    "version": 3,
                    "events": [["type": "tool_call_completed", "tool_name": "check_health", "body_line": 1] as JSON],
                ] as JSON,
            ]))
            let snap = ThreadSnapshot.build(root: voiceRoot, related: [reply], ownUserId: me, now: now)
            XCTAssertEqual(snap.reply?.workText, "Checking staging first.", "alias=\(alias)")
            XCTAssertEqual(snap.reply?.answerText, "Waiting for approval.", "alias=\(alias)")
        }

        // Wrapper-level live stream_status on the edit keeps RunState streaming and prevents folding even when ai_run says completed.
        let wrapInitial = event("$rw", 1_700_000_000_000, inThread(["msgtype": "m.text", "body": "…"]))
        let wrapEdit = event("$rwe", 1_700_000_012_000, [
            "io.mindroom.stream_status": ["state": "streaming"] as JSON,
            "m.new_content": [
                "msgtype": "m.text",
                "body": body,
                "io.mindroom.ai_run": ["version": 1, "status": "completed"] as JSON,
                "io.mindroom.tool_trace": [
                    "version": 3,
                    "events": [["type": "tool_call_completed", "tool_name": "check_health", "body_line": 1] as JSON],
                ] as JSON,
            ] as JSON,
            "m.relates_to": ["rel_type": "m.replace", "event_id": "$rw"] as JSON,
        ])
        let wrapSnap = ThreadSnapshot.build(root: voiceRoot, related: [wrapInitial, wrapEdit], ownUserId: me, now: now)
        XCTAssertEqual(wrapSnap.reply?.run, .streaming)
        XCTAssertEqual(wrapSnap.rowState, .running)
        XCTAssertNil(wrapSnap.reply?.workText)
        XCTAssertNil(wrapSnap.reply?.durationSeconds)

        // Present-but-invalid body_line (e.g. null) disables v3 prose splitting while keeping valid tool counts.
        let malformedPos = event("$rmp", 10_000, inThread([
            "msgtype": "m.text",
            "body": "Line 0.\nLine 1.",
            "io.mindroom.stream_status": "completed",
            "io.mindroom.tool_trace": [
                "version": 3,
                "events": [
                    ["type": "tool_call_completed", "tool_name": "first", "body_line": 1] as JSON,
                    ["type": "tool_call_completed", "tool_name": "second", "body_line": NSNull()] as JSON,
                ],
            ] as JSON,
        ]))
        let malformedPosSnap = ThreadSnapshot.build(root: voiceRoot, related: [malformedPos], ownUserId: me, now: now)
        XCTAssertEqual(malformedPosSnap.reply?.tools, 1)
        XCTAssertEqual(malformedPosSnap.reply?.toolNames, ["first"])
        XCTAssertNil(malformedPosSnap.reply?.workText)
        XCTAssertEqual(malformedPosSnap.reply?.answerText, malformedPosSnap.reply?.text)

        // v3 hourglass-only tail and long_text previews stay unfolded.
        let v3Hourglass = event("$rh", 10_000, inThread([
            "msgtype": "m.text",
            "body": "Checking staging first.\n⏳",
            "io.mindroom.stream_status": "completed",
            "io.mindroom.tool_trace": [
                "version": 3,
                "events": [["type": "tool_call_completed", "tool_name": "check_health", "body_line": 1] as JSON],
            ] as JSON,
        ]))
        let v3HourglassSnap = ThreadSnapshot.build(root: voiceRoot, related: [v3Hourglass], ownUserId: me, now: now)
        XCTAssertNil(v3HourglassSnap.reply?.workText)

        let longTextPreview = event("$rlt", 10_000, inThread([
            "msgtype": "m.text",
            "body": body,
            "io.mindroom.stream_status": "completed",
            "io.mindroom.long_text": ["version": 1] as JSON,
            "io.mindroom.tool_trace": [
                "version": 3,
                "events": [["type": "tool_call_completed", "tool_name": "check_health", "body_line": 1] as JSON],
            ] as JSON,
        ]))
        let longTextSnap = ThreadSnapshot.build(root: voiceRoot, related: [longTextPreview], ownUserId: me, now: now)
        XCTAssertNil(longTextSnap.reply?.workText)

        // Redacted agent reply with a surviving same-sender edit must NOT expose tool names or work fold.
        var redacted = event("$red", 1_700_000_000_000, inThread([:]))
        redacted["unsigned"] = ["redacted_because": ["event_id": "$redaction"] as JSON] as JSON
        let survivingEdit = event("$rede", 1_700_000_012_000, [
            "m.new_content": [
                "msgtype": "m.text",
                "body": body,
                "io.mindroom.stream_status": "completed",
                "io.mindroom.tool_trace": [
                    "version": 3,
                    "events": [["type": "tool_call_completed", "tool_name": "secret_tool", "body_line": 1] as JSON],
                ] as JSON,
            ] as JSON,
            "m.relates_to": ["rel_type": "m.replace", "event_id": "$red"] as JSON,
        ])
        let redactedSnap = ThreadSnapshot.build(root: voiceRoot, related: [redacted, survivingEdit], ownUserId: me, now: now)
        XCTAssertEqual(redactedSnap.reply?.toolNames, [String]())
        XCTAssertNil(redactedSnap.reply?.workText)
        XCTAssertNil(redactedSnap.reply?.durationSeconds)
    }

    func testDurationSecondsHandlesExtremeAndNonPositiveTimestampsWithoutOverflow() {
        let cases: [(Int, Int)] = [
            (Int.min, Int.max),
            (Int.max, Int.min),
            (0, 10_000),
            (-5_000, 10_000),
            (10_000, 0),
            (10_000, -1),
        ]
        for (startTs, editTs) in cases {
            let initial = event("$r", startTs, inThread(["msgtype": "m.text", "body": "…"]))
            let edit = event("$e", editTs, [
                "m.new_content": ["msgtype": "m.text", "body": "Done.", "io.mindroom.stream_status": "completed"] as JSON,
                "m.relates_to": ["rel_type": "m.replace", "event_id": "$r"] as JSON,
            ])
            let snapshot = ThreadSnapshot.build(root: voiceRoot, related: [initial, edit], ownUserId: me, now: now)
            XCTAssertNil(snapshot.reply?.durationSeconds, "Expected nil for (\(startTs), \(editTs))")
        }
    }

    func testV2RejectsDuplicateAndOutOfOrderMarkerIndices() {
        let trace: JSON = [
            "version": 2,
            "events": [
                ["type": "tool_call_completed", "tool_name": "flights_search"] as JSON,
                ["type": "tool_call_completed", "tool_name": "calendar_list"] as JSON,
            ],
        ]
        // Answer prose sits between a real [1] marker and a quoted/repeated [1] marker: must not double-list or hide the answer.
        let duplicate = event("$dup", 10_000, inThread([
            "msgtype": "m.text",
            "body": "Looking up flights.\n🔧 `flights_search` [1]\nFound 2 flights for Tuesday.\n🔧 `flights_search` [1]\nNote above.",
            "io.mindroom.stream_status": "completed",
            "io.mindroom.tool_trace": trace,
        ]))
        let dupSnap = ThreadSnapshot.build(root: voiceRoot, related: [duplicate], ownUserId: me, now: now)
        XCTAssertEqual(dupSnap.reply?.toolNames, [String]())
        XCTAssertNil(dupSnap.reply?.workText)
        XCTAssertEqual(dupSnap.reply?.answerText, "Looking up flights.\nFound 2 flights for Tuesday.\nNote above.")

        // Out-of-order [2] then [1] must also be rejected.
        let reversed = event("$rev", 10_000, inThread([
            "msgtype": "m.text",
            "body": "Step 1.\n🔧 `calendar_list` [2]\nReal answer.\n🔧 `flights_search` [1]\nFooter.",
            "io.mindroom.stream_status": "completed",
            "io.mindroom.tool_trace": trace,
        ]))
        let revSnap = ThreadSnapshot.build(root: voiceRoot, related: [reversed], ownUserId: me, now: now)
        XCTAssertEqual(revSnap.reply?.toolNames, [String]())
        XCTAssertNil(revSnap.reply?.workText)
        XCTAssertEqual(revSnap.reply?.answerText, "Step 1.\nReal answer.\nFooter.")
    }

    func testFractionalToolTraceVersionsAndBodyLinesAreRejected() throws {
        func decode(_ raw: String) throws -> JSON {
            try XCTUnwrap(JSONSerialization.jsonObject(with: Data(raw.utf8)) as? JSON)
        }
        let v2Fractional = try decode(#"""
        {"type":"m.room.message","event_id":"$v2f","origin_server_ts":10000,"sender":"@mindroom_mind:x",
         "content":{"msgtype":"m.text","body":"Checking.\n🔧 `search` [1]\nDone.",
                    "m.relates_to":{"rel_type":"m.thread","event_id":"$root"},
                    "io.mindroom.stream_status":"completed",
                    "io.mindroom.tool_trace":{"version":2.5,"events":[{"type":"tool_call_completed","tool_name":"search"}]}}}
        """#)
        let v2Snap = ThreadSnapshot.build(root: voiceRoot, related: [v2Fractional], ownUserId: me, now: now)
        XCTAssertEqual(v2Snap.reply?.toolNames, [String]())
        XCTAssertNil(v2Snap.reply?.workText)

        let v3Fractional = try decode(#"""
        {"type":"m.room.message","event_id":"$v3f","origin_server_ts":10000,"sender":"@mindroom_mind:x",
         "content":{"msgtype":"m.text","body":"Checking.\nDone.",
                    "m.relates_to":{"rel_type":"m.thread","event_id":"$root"},
                    "io.mindroom.stream_status":"completed",
                    "io.mindroom.tool_trace":{"version":3.5,"events":[{"type":"tool_call_completed","tool_name":"search","body_line":1}]}}}
        """#)
        let v3Snap = ThreadSnapshot.build(root: voiceRoot, related: [v3Fractional], ownUserId: me, now: now)
        XCTAssertEqual(v3Snap.reply?.tools, 0)
        XCTAssertEqual(v3Snap.reply?.toolNames, [String]())
        XCTAssertNil(v3Snap.reply?.workText)

        let fractionalBodyLine = try decode(#"""
        {"type":"m.room.message","event_id":"$blf","origin_server_ts":10000,"sender":"@mindroom_mind:x",
         "content":{"msgtype":"m.text","body":"Checking.\nDone.",
                    "m.relates_to":{"rel_type":"m.thread","event_id":"$root"},
                    "io.mindroom.stream_status":"completed",
                    "io.mindroom.tool_trace":{"version":3,"events":[{"type":"tool_call_completed","tool_name":"search","body_line":1.5}]}}}
        """#)
        let blSnap = ThreadSnapshot.build(root: voiceRoot, related: [fractionalBodyLine], ownUserId: me, now: now)
        XCTAssertEqual(blSnap.reply?.tools, 0)
        XCTAssertNil(blSnap.reply?.workText)
    }

    func testThematicBreakOnlyTailDoesNotFoldWork() {
        let v2Trace: JSON = [
            "version": 2,
            "events": [["type": "tool_call_completed", "tool_name": "flights_search"] as JSON],
        ]
        for divider in ["---", "***", "___", "- - -", "> ---", "> - - -", "> * * *", "> _ _ _", ">- - -", "> > * * *"] {
            let v2Reply = event("$d2", 10_000, inThread([
                "msgtype": "m.text",
                "body": "Looking up flights.\n🔧 `flights_search` [1]\n\(divider)",
                "io.mindroom.stream_status": "completed",
                "io.mindroom.tool_trace": v2Trace,
            ]))
            let v2Snap = ThreadSnapshot.build(root: voiceRoot, related: [v2Reply], ownUserId: me, now: now)
            XCTAssertNil(v2Snap.reply?.workText, "v2 divider=\(divider)")
            XCTAssertEqual(v2Snap.reply?.answerText, v2Snap.reply?.text, "v2 divider=\(divider)")

            let v3Reply = event("$d3", 10_000, inThread([
                "msgtype": "m.text",
                "body": "Looking up flights.\n\(divider)",
                "io.mindroom.stream_status": "completed",
                "io.mindroom.tool_trace": [
                    "version": 3,
                    "events": [["type": "tool_call_completed", "tool_name": "flights_search", "body_line": 1] as JSON],
                ] as JSON,
            ]))
            let v3Snap = ThreadSnapshot.build(root: voiceRoot, related: [v3Reply], ownUserId: me, now: now)
            XCTAssertNil(v3Snap.reply?.workText, "v3 divider=\(divider)")
            XCTAssertEqual(v3Snap.reply?.answerText, v3Snap.reply?.text, "v3 divider=\(divider)")
        }

        // A divider followed by real prose still splits cleanly.
        let withAnswer = event("$da", 10_000, inThread([
            "msgtype": "m.text",
            "body": "Looking up flights.\n🔧 `flights_search` [1]\n---\nFound 2 flights.",
            "io.mindroom.stream_status": "completed",
            "io.mindroom.tool_trace": v2Trace,
        ]))
        let withAnswerSnap = ThreadSnapshot.build(root: voiceRoot, related: [withAnswer], ownUserId: me, now: now)
        XCTAssertEqual(withAnswerSnap.reply?.workText, "Looking up flights.")
        XCTAssertEqual(withAnswerSnap.reply?.answerText, "---\nFound 2 flights.")

        // A quoted, spaced divider shows as the divider it is, not as a list item.
        let quoted = event("$dq", 10_000, inThread([
            "msgtype": "m.text",
            "body": "Looking up flights.\n🔧 `flights_search` [1]\n> - - -\nFound 2 flights.",
            "io.mindroom.stream_status": "completed",
            "io.mindroom.tool_trace": v2Trace,
        ]))
        let quotedSnap = ThreadSnapshot.build(root: voiceRoot, related: [quoted], ownUserId: me, now: now)
        XCTAssertEqual(quotedSnap.reply?.workText, "Looking up flights.")
        XCTAssertEqual(quotedSnap.reply?.answerText, "- - -\nFound 2 flights.")
    }

    /// A finished reply of the local agent, with a version-2 trace of one `shell` call for a body that has its
    /// marker line, else a version-3 trace of that call at `bodyLine`.
    private func finishedReply(_ body: String, bodyLine: Int? = nil) -> ThreadSnapshot.Message? {
        var call: JSON = ["type": "tool_call_completed", "tool_name": "shell"]
        if let bodyLine { call["body_line"] = bodyLine }
        let reply = event("$fr", 10_000, inThread([
            "msgtype": "m.text",
            "body": body,
            "io.mindroom.stream_status": "completed",
            "io.mindroom.tool_trace": ["version": bodyLine == nil ? 2 : 3, "events": [call]] as JSON,
        ]))
        return ThreadSnapshot.build(root: voiceRoot, related: [reply], ownUserId: me, now: now).reply
    }

    func testALinkReferenceDefinitionAloneIsNoSideOfASplit() {
        // The first is the body of "a link reference that links the index stays version 2" in MindRoom's
        // shared fixture `tool-positions-v1.json`.
        let definitions = [
            ("See [1].", "[1]: https://example.org"),
            ("Reading the guide.", "[docs]: https://example.com/guide"),
            ("Reading the guide.", "   [docs]: <https://example.com/the guide> \"The guide\""),
            ("Reading the guide.", "> [docs]: https://example.com/guide 'The guide'"),
            ("Reading the guide.", "[a]: https://example.com/a\n[b]: https://example.com/b (B)"),
        ]
        for (prose, definition) in definitions {
            // As it is in the text, without the quote marks: it stays, and shows as the web client's source does.
            let shown = definition.hasPrefix("> ") ? String(definition.dropFirst(2)) : definition

            // After the last call: there is no answer to fold the work before.
            let v2After = finishedReply("\(prose)\n\n🔧 `shell` [1]\n\n\(definition)")
            XCTAssertEqual(v2After?.toolNames, ["shell"], definition)
            XCTAssertNil(v2After?.workText, definition)
            XCTAssertEqual(v2After?.text, "\(prose)\n\n\(shown)", definition)
            XCTAssertEqual(v2After?.answerText, v2After?.text, definition)
            let v3After = finishedReply("\(prose)\n\n\(definition)", bodyLine: 2)
            XCTAssertEqual(v3After?.toolNames, ["shell"], definition)
            XCTAssertNil(v3After?.workText, definition)
            XCTAssertEqual(v3After?.text, "\(prose)\n\n\(shown)", definition)
            XCTAssertEqual(v3After?.answerText, v3After?.text, definition)

            // Before it: there is no work to fold.
            let trimmedShown = shown.trimmingCharacters(in: .whitespaces)
            let v2Before = finishedReply("\(definition)\n\n🔧 `shell` [1]\n\n\(prose)")
            XCTAssertNil(v2Before?.workText, definition)
            XCTAssertEqual(v2Before?.answerText, "\(trimmedShown)\n\n\(prose)", definition)
            let lines = definition.components(separatedBy: "\n").count
            let v3Before = finishedReply("\(definition)\n\n\(prose)", bodyLine: lines + 1)
            XCTAssertNil(v3Before?.workText, definition)
            XCTAssertEqual(v3Before?.answerText, "\(trimmedShown)\n\n\(prose)", definition)
        }

        // With an answer beside it the reply folds, and the definition stays in its half.
        let v2Answer = finishedReply("See [docs].\n\n🔧 `shell` [1]\n\nRead [docs] first.\n\n[docs]: https://example.com/guide")
        XCTAssertEqual(v2Answer?.workText, "See [docs].")
        XCTAssertEqual(v2Answer?.answerText, "Read [docs] first.\n\n[docs]: https://example.com/guide")
        let v3Answer = finishedReply("See [docs].\n\nRead [docs] first.\n\n[docs]: https://example.com/guide", bodyLine: 2)
        XCTAssertEqual(v3Answer?.workText, "See [docs].")
        XCTAssertEqual(v3Answer?.answerText, "Read [docs] first.\n\n[docs]: https://example.com/guide")

        // A line with more after the destination than a title is a paragraph, and one in a code block is code.
        for answer in ["[note]: this stays an answer", "[]: https://example.org", "```\n[1]: https://example.org\n```"] {
            let shown = answer.replacingOccurrences(of: "```", with: "").trimmingCharacters(in: .newlines)
            let v2 = finishedReply("Checking.\n\n🔧 `shell` [1]\n\n\(answer)")
            XCTAssertEqual(v2?.workText, "Checking.", answer)
            XCTAssertEqual(v2?.answerText, shown, answer)
            let v3 = finishedReply("Checking.\n\n\(answer)", bodyLine: 2)
            XCTAssertEqual(v3?.workText, "Checking.", answer)
            XCTAssertEqual(v3?.answerText, shown, answer)
        }
    }

    func testAnAnswerOfCodeKeepsItsFirstLinesIndentation() {
        let code = "    x = 1\n    y = 2"
        let v2 = finishedReply("Writing it.\n\n🔧 `shell` [1]\n\n```python\n\(code)\n```\n")
        XCTAssertEqual(v2?.workText, "Writing it.")
        XCTAssertEqual(v2?.answerText, code)
        XCTAssertEqual(v2?.text, "Writing it.\n\n\(code)")
        let v3 = finishedReply("Writing it.\n\n```python\n\(code)\n```\n", bodyLine: 2)
        XCTAssertEqual(v3?.workText, "Writing it.")
        XCTAssertEqual(v3?.answerText, code)
        XCTAssertEqual(v3?.text, "Writing it.\n\n\(code)")

        // The work's first line keeps it too, and the blank lines around a half and the spaces that end it go.
        let v2Work = finishedReply("\n```\n\(code)\n```\n  \n🔧 `shell` [1]\n \t\nDone.  \n\n")
        XCTAssertEqual(v2Work?.workText, code)
        XCTAssertEqual(v2Work?.answerText, "Done.")
        let v3Work = finishedReply("\n```\n\(code)\n```\n  \n \t\nDone.  \n\n", bodyLine: 6)
        XCTAssertEqual(v3Work?.workText, code)
        XCTAssertEqual(v3Work?.answerText, "Done.")
        // An empty nested quote tail must not hide the real answer.
        let v2Quote = finishedReply("Done: changed two files.\n\n🔧 `shell` [1]\n\n> >")
        XCTAssertNil(v2Quote?.workText)
        XCTAssertEqual(v2Quote?.answerText, v2Quote?.text)
        let v3Quote = finishedReply("Done: changed two files.\n\n> >", bodyLine: 2)
        XCTAssertNil(v3Quote?.workText)
        XCTAssertEqual(v3Quote?.answerText, v3Quote?.text)
    }

    func testOnlyAnAgentOfThisHomeserverRuns() {
        let statuses: [Any] = ["streaming", ["state": "streaming"] as JSON]
        for status in statuses {
            // In the message itself, and in the edit that goes on with it.
            let related = { (sender: String) -> [[JSON]] in
                let live: JSON = ["msgtype": "m.text", "body": "Working on it", "io.mindroom.stream_status": status]
                let edit = event("$e", 5, sender: sender, [
                    "m.new_content": live, "m.relates_to": ["rel_type": "m.replace", "event_id": "$r"] as JSON,
                ])
                return [[event("$r", 4, sender: sender, inThread(live))],
                        [event("$r", 4, sender: sender, inThread(["msgtype": "m.text", "body": "…"])), edit]]
            }
            for sender in ["@anna:x", "@mindroom_mind:elsewhere.example"] {
                for events in related(sender) {
                    let snapshot = ThreadSnapshot.build(root: voiceRoot, related: events, ownUserId: me, now: now)
                    XCTAssertEqual(snapshot.reply?.sender, sender)
                    XCTAssertEqual(snapshot.reply?.run, RunState.none, "\(sender) \(status)")
                    XCTAssertNotEqual(snapshot.rowState, .running, "\(sender) \(status)")
                    XCTAssertEqual(WidgetSnapshot(roomName: "Notes", states: [snapshot.rowState], at: now).running, 0)
                }
            }
            for events in related(agent) {
                let snapshot = ThreadSnapshot.build(root: voiceRoot, related: events, ownUserId: me, now: now)
                XCTAssertEqual(snapshot.reply?.run, .streaming, "\(status)")
                XCTAssertEqual(snapshot.rowState, .running, "\(status)")
            }
        }

        // The person's own message says nothing of a run either.
        let own = event("$own", 4, sender: me, inThread(["msgtype": "m.text", "body": "Hi", "io.mindroom.stream_status": "streaming"]))
        let ownSnapshot = ThreadSnapshot.build(root: voiceRoot, related: [own], ownUserId: me, now: now)
        guard case let .message(message)? = ownSnapshot.entries.last else { return XCTFail("no message") }
        XCTAssertEqual(message.eventId, "$own")
        XCTAssertEqual(message.run, RunState.none)
        XCTAssertNotEqual(ownSnapshot.rowState, .running)
    }

    func testFoldedSecretRequestSkipsReplyPreviewAndQuestion() {
        let answer = event("$reply", 2, inThread(["msgtype": "m.text", "body": "Release deployed."]))
        let secretPayload = { (status: String, anchored: Bool) -> JSON in
            var payload: JSON = ["request_id": "req-1", "status": status]
            if anchored {
                payload["response_event_id"] = "$reply"
                payload["tool_call_id"] = "call_1"
            }
            return payload
        }
        let secretContent = { (status: String, anchored: Bool) -> JSON in [
            "msgtype": "m.notice",
            "body": status == "pending" ? "API token needed" : "🔑 Secret received.",
            "io.mindroom.secret_request": secretPayload(status, anchored),
        ] }
        let makeSecret = { (id: String, status: String, anchored: Bool, sender: String) -> JSON in
            event(id, 3, sender: sender, inThread(secretContent(status, anchored)))
        }
        let makeEdit = { (targetId: String, status: String) -> JSON in
            event("\(targetId)-edit", 4, sender: agent, [
                "m.new_content": secretContent(status, true),
                "m.relates_to": ["rel_type": "m.replace", "event_id": targetId] as JSON,
            ])
        }
        let build = { (related: [JSON]) in ThreadSnapshot.build(root: voiceRoot, related: related, ownUserId: me, now: self.now) }

        // Terminal edited statuses skip preview/question selection while keeping the receipt and its edit time.
        for status in ["saved", "declined", "expired"] {
            let snapshot = build([answer, makeSecret("$secret", "pending", true, agent), makeEdit("$secret", status)])
            XCTAssertEqual(snapshot.reply?.eventId, "$reply", status)
            XCTAssertEqual(snapshot.reply?.text, "Release deployed.", status)
            XCTAssertEqual(snapshot.latestTs, 4, status)
            XCTAssertTrue(snapshot.entries.contains { $0.id == "$secret" }, status)
        }

        // A folded secret request does not mask an interactive question on the anchored reply.
        let asked = build([question("$reply", 2), makeSecret("$secret", "pending", true, agent), makeEdit("$secret", "saved")])
        XCTAssertEqual(asked.openQuestion?.eventId, "$reply")

        // Pending anchored, unanchored saved, foreign-homeserver spoof, and edit-only spoof all stay visible.
        let plain = event("$plain", 3, sender: agent, inThread(["msgtype": "m.text", "body": "Ordinary message"]))
        let visible: [(String, [JSON])] = [
            ("$pending", [answer, makeSecret("$pending", "pending", true, agent)]),
            ("$unanchored", [answer, makeSecret("$unanchored", "saved", false, agent)]),
            ("$foreign", [answer, makeSecret("$foreign", "saved", true, "@mindroom_mind:elsewhere.example")]),
            ("$plain", [answer, plain, makeEdit("$plain", "saved")]),
        ]
        for (expectedId, related) in visible {
            XCTAssertEqual(build(related).reply?.eventId, expectedId, expectedId)
        }
    }
}
