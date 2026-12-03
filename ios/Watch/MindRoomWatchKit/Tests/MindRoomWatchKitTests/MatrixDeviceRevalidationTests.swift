import Foundation
import XCTest
@testable import MindRoomWatchKit

final class MatrixDeviceRevalidationTests: XCTestCase {
    func testUnauthorizedWhoAmIRevokesTheDevice() async {
        let revoked = await MatrixDeviceRevalidation.isRevoked(homeserver: "https://matrix.example/proxy/",
                                                               accessToken: "watch-token") { request in
            XCTAssertEqual(request.url?.absoluteString, "https://matrix.example/proxy/_matrix/client/v3/account/whoami")
            XCTAssertEqual(request.httpMethod, "GET")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer watch-token")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cache-Control"), "no-cache, no-store")
            XCTAssertFalse(request.httpShouldHandleCookies)
            return try Self.response(to: request, status: 401, body: "")
        }
        XCTAssertTrue(revoked)
    }

    func testExplicitUnknownTokenRevokesOnAnAuthError() async {
        let revoked = await MatrixDeviceRevalidation.isRevoked(homeserver: "https://matrix.example",
                                                               accessToken: "watch-token") { request in
            try Self.response(to: request, status: 403, body: #"{"errcode":"M_UNKNOWN_TOKEN","soft_logout":true}"#)
        }
        XCTAssertTrue(revoked)
    }

    func testSuccessRedirectAndNonAuthErrorsDoNotRevoke() async {
        for (status, body) in [
            (200, #"{"user_id":"@me:matrix.example","device_id":"WATCH"}"#),
            (302, ""),
            (403, #"{"errcode":"M_FORBIDDEN"}"#),
            (429, #"{"errcode":"M_LIMIT_EXCEEDED"}"#),
            (503, #"{"errcode":"M_UNKNOWN_TOKEN"}"#),
        ] {
            let revoked = await MatrixDeviceRevalidation.isRevoked(homeserver: "https://matrix.example",
                                                                   accessToken: "watch-token") { request in
                try Self.response(to: request, status: status, body: body)
            }
            XCTAssertFalse(revoked, "HTTP \(status)")
        }
    }

    func testTransientTransportFailuresDoNotRevoke() async {
        let failures: [URLError.Code] = [.timedOut, .notConnectedToInternet, .cancelled]
        for code in failures {
            let revoked = await MatrixDeviceRevalidation.isRevoked(homeserver: "https://matrix.example",
                                                                   accessToken: "watch-token") { _ in
                throw URLError(code)
            }
            XCTAssertFalse(revoked, "\(code)")
        }
    }

    func testWatcherWaitsThroughOutagesThenNotifiesTheSessionOnceOnUnauthorized() async {
        let probe = ScriptedProbe()
        var handled = 0
        await MatrixDeviceRevalidation.watch(homeserver: "https://matrix.example", accessToken: "watch-token",
                                             interval: .zero) { request in
            try await probe.load(request)
        } onRevoked: {
            handled += 1
        }
        let checks = await probe.checks
        XCTAssertEqual(checks, 3)
        XCTAssertEqual(handled, 1)
    }

    private actor ScriptedProbe {
        private(set) var checks = 0

        func load(_ request: URLRequest) throws -> (Data, URLResponse) {
            checks += 1
            switch checks {
            case 1: throw URLError(.notConnectedToInternet)
            case 2: return try response(to: request, status: 503, body: "")
            default: return try response(to: request, status: 401, body: "")
            }
        }
    }

    private static func response(to request: URLRequest, status: Int, body: String) throws -> (Data, URLResponse) {
        let url = try XCTUnwrap(request.url)
        let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil))
        return (Data(body.utf8), response)
    }
}
