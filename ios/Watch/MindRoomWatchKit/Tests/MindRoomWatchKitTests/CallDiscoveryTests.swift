import XCTest
@testable import MindRoomWatchKit

final class CallDiscoveryTests: XCTestCase {
    private let server = ResolvedCallServer(origin: "https://calls.example.org", requiresAudienceBinding: false)
    private let disabled = CallAgentsResponse(callsEnabled: false, agents: [])

    func testRoomAvailabilityIncludesBusyVoiceAgentsButNotDisabledOrVoicelessRooms() {
        let busy = CallAgent(agentName: "busy", userId: "@busy:example.org", displayName: "Busy", voiceAvailable: true, busy: true)
        let offline = CallAgent(agentName: "offline", userId: "@offline:example.org", displayName: "Offline", voiceAvailable: false, busy: false)
        let ready = CallAgent(agentName: "ready", userId: "@ready:example.org", displayName: "Ready", voiceAvailable: true, busy: false)

        XCTAssertTrue(CallAgentsResponse(callsEnabled: true, agents: [busy, offline]).hasVoiceAgents)
        XCTAssertFalse(CallAgentsResponse(callsEnabled: true, agents: [offline]).hasVoiceAgents)
        XCTAssertFalse(CallAgentsResponse(callsEnabled: true, agents: []).hasVoiceAgents)
        XCTAssertFalse(CallAgentsResponse(callsEnabled: false, agents: [ready]).hasVoiceAgents)
        XCTAssertEqual([busy, offline, ready].filter(\.canCall), [ready])
    }

    @MainActor
    func testRoomAndThreadSharePendingRefreshAndKeepThePreviousResponseWhileLoading() async throws {
        let disabled = self.disabled
        let discovery = CallDiscovery()
        XCTAssertNil(discovery.refresh { _ in XCTFail("No trusted server"); return disabled })
        discovery.useServer(server)
        let initial = try XCTUnwrap(discovery.refresh { _ in disabled })
        await initial.value
        XCTAssertEqual(discovery.state.response, disabled)

        let updated = CallAgentsResponse(callsEnabled: true, agents: [])
        let refresh = try XCTUnwrap(discovery.refresh { _ in updated })
        let shared = try XCTUnwrap(discovery.refresh { _ in XCTFail("Duplicate lookup"); return disabled })
        XCTAssertEqual(discovery.state.response, disabled)
        await refresh.value
        await shared.value
        XCTAssertEqual(discovery.state.response, updated)
    }

    @MainActor
    func testOriginAndAudiencePolicyChangesClearCacheAndRejectLateReplies() async throws {
        let disabled = self.disabled
        let discovery = CallDiscovery()
        discovery.useServer(server)
        let initial = try XCTUnwrap(discovery.refresh { _ in disabled })
        await initial.value

        var pending: Task<Void, Never>?
        var finishOldFetch: CheckedContinuation<CallAgentsResponse, Never>?
        await withCheckedContinuation { (started: CheckedContinuation<Void, Never>) in
            pending = discovery.refresh { _ in
                await withCheckedContinuation {
                    finishOldFetch = $0
                    started.resume()
                }
            }
        }
        discovery.useServer(ResolvedCallServer(origin: server.origin, requiresAudienceBinding: true))
        XCTAssertNil(discovery.state.response)
        let newServer = ResolvedCallServer(origin: "https://other.example.org", requiresAudienceBinding: true)
        discovery.useServer(newServer)
        let newResponse = CallAgentsResponse(callsEnabled: true, agents: [])
        let fresh = try XCTUnwrap(discovery.refresh { server in
            XCTAssertEqual(server, newServer)
            return newResponse
        })
        await fresh.value
        finishOldFetch?.resume(returning: disabled)
        await pending?.value
        XCTAssertEqual(discovery.state.server, newServer)
        XCTAssertEqual(discovery.state.response, newResponse)
    }

    @MainActor
    func testConfigAndStateRefreshRestartARequestEvenWhenTheOriginIsUnchanged() async throws {
        let discovery = CallDiscovery()
        discovery.useServer(server)
        let old = try XCTUnwrap(discovery.refresh { _ in throw CancellationError() })
        let updated = CallAgentsResponse(callsEnabled: true, agents: [])
        let fresh = try XCTUnwrap(discovery.refresh(restart: true) { _ in updated })
        XCTAssertTrue(old.isCancelled)
        await old.value
        await fresh.value
        XCTAssertEqual(discovery.state.response, updated)
    }

    @MainActor
    func testFailedRefreshClearsAvailabilityAndCanBeRetried() async throws {
        struct Failed: Error {}
        let ready = CallAgent(agentName: "ready", userId: "@ready:example.org", displayName: "Ready", voiceAvailable: true, busy: false)
        let enabled = CallAgentsResponse(callsEnabled: true, agents: [ready])
        let discovery = CallDiscovery()
        discovery.useServer(server)
        let initial = try XCTUnwrap(discovery.refresh { _ in enabled })
        await initial.value
        XCTAssertEqual(discovery.state.response?.hasVoiceAgents, true)
        let failure = try XCTUnwrap(discovery.refresh { _ in throw Failed() })
        await failure.value
        XCTAssertNil(discovery.state.response)
        XCTAssertNotNil(discovery.state.error)
        let retry = try XCTUnwrap(discovery.refresh { _ in enabled })
        XCTAssertNil(discovery.state.error)
        await retry.value
        XCTAssertEqual(discovery.state.response, enabled)
    }
}
