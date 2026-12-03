import Foundation
import MatrixRustSDK
import MindRoomWatchKit

enum CallConnectionError: LocalizedError {
    case invalidAddress, unboundHomeserver, response(Int), timeout, disconnected, invalidAudio

    var errorDescription: String? {
        switch self {
        case .invalidAddress: return String(localized: "Invalid call server address.")
        case .unboundHomeserver: return String(localized: "Your homeserver cannot bind sign-in tokens to this call server.")
        case .response(401), .response(403): return String(localized: "You aren’t authorized to call in this room.")
        case .response(404): return String(localized: "Voice calls aren’t available on this server.")
        case .response: return String(localized: "The call server could not complete the request.")
        case .timeout: return String(localized: "The call did not connect in time.")
        case .disconnected: return String(localized: "The call connection was lost.")
        case .invalidAudio: return String(localized: "The call received unsupported audio.")
        }
    }
}

/// Reject redirects, including same-origin ones: neither the Matrix credential nor the audience-bound
/// OpenID token should be replayed to a different endpoint. Keep HTTP and WebSocket cookie-free.
final class CallNetwork: NSObject, URLSessionTaskDelegate, Sendable {
    static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        return URLSession(configuration: configuration, delegate: CallNetwork(), delegateQueue: nil)
    }()

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

actor MindRoomAPISession {
    private struct Key: Hashable {
        let userId: String
        let origin: String
    }

    private struct Token: Decodable {
        let session_token: String
        let expires_at: TimeInterval
    }

    private struct Versions: Decodable {
        let unstable_features: [String: Bool]?
    }

    private struct OpenID: Codable {
        let access_token: String
        let token_type: String
        let matrix_server_name: String
        let expires_in: Int
    }

    private struct Exchange: Encodable { let openid_token: OpenID }
    private var cache: [Key: (token: Token, bound: Bool)] = [:]
    private var revoked = false

    func fetchCallAgents(server: ResolvedCallServer, roomId: String, matrix: Session) async throws -> CallAgentsResponse {
        for attempt in 0...1 {
            let token = try await token(for: server, matrix: matrix)
            let request = try Self.request(CallURLs.agentsURL(origin: server.origin, roomId: roomId), bearer: token)
            do {
                return try await read(request)
            } catch CallConnectionError.response(401) where attempt == 0 {
                invalidate(server: server, userId: matrix.userId, token: token)
            }
        }
        throw CallConnectionError.response(401)
    }

    func authorizedWebSocketRequest(server: ResolvedCallServer, roomId: String, agentUserId: String,
                                    matrix: Session) async throws -> URLRequest {
        let token = try await token(for: server, matrix: matrix)
        return try Self.request(CallURLs.webSocketURL(origin: server.origin, roomId: roomId, agentUserId: agentUserId),
                                bearer: token)
    }

    func invalidate(server: ResolvedCallServer, userId: String, token: String) {
        let key = Key(userId: userId, origin: server.origin)
        if cache[key]?.token.session_token == token { cache[key] = nil }
    }

    func revoke() async {
        revoked = true
        let tokens = cache
        cache.removeAll()
        await withTaskGroup(of: Void.self) { group in
            for (key, entry) in tokens {
                group.addTask { await Self.revoke(origin: key.origin, token: entry.token.session_token) }
            }
        }
    }

    private func token(for server: ResolvedCallServer, matrix: Session) async throws -> String {
        try Task.checkCancellation()
        guard !revoked else { throw CancellationError() }
        let key = Key(userId: matrix.userId, origin: server.origin)
        if let entry = cache[key], entry.bound || !server.requiresAudienceBinding,
           entry.token.expires_at > Date().timeIntervalSince1970 + 60 {
            return entry.token.session_token
        }
        if server.requiresAudienceBinding { try await checkBinding(homeserver: matrix.homeserverUrl) }
        try Task.checkCancellation()
        guard !revoked else { throw CancellationError() }
        let openID: OpenID = try await read(Self.request(
            CallURLs.openIdTokenURL(homeserver: matrix.homeserverUrl, userId: matrix.userId), method: "POST",
            bearer: matrix.accessToken, body: JSONEncoder().encode(["io.mindroom.audience": server.origin])))
        if server.requiresAudienceBinding { try await checkBinding(homeserver: matrix.homeserverUrl) }
        try Task.checkCancellation()
        guard !revoked else { throw CancellationError() }
        let token: Token = try await read(Self.request(CallURLs.clientSessionsURL(origin: server.origin), method: "POST",
                                                       body: JSONEncoder().encode(Exchange(openid_token: openID))))
        guard !revoked else {
            await Self.revoke(origin: server.origin, token: token.session_token)
            throw CancellationError()
        }
        cache[key] = (token, server.requiresAudienceBinding)
        try Task.checkCancellation()
        return token.session_token
    }

    private func checkBinding(homeserver: String) async throws {
        var request = try Self.request(CallURLs.versionsURL(homeserver: homeserver))
        request.setValue("no-cache, no-store", forHTTPHeaderField: "Cache-Control")
        let versions: Versions = try await read(request)
        guard versions.unstable_features?["io.mindroom.openid_audience"] == true else {
            throw CallConnectionError.unboundHomeserver
        }
    }

    private func read<T: Decodable>(_ request: URLRequest) async throws -> T {
        let (data, response) = try await CallNetwork.session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else { throw CallConnectionError.response(status) }
        return try JSONDecoder().decode(T.self, from: data)
    }

    private static func revoke(origin: String, token: String) async {
        guard let request = try? request(CallURLs.clientSessionsURL(origin: origin), method: "DELETE", bearer: token)
        else { return }
        _ = try? await CallNetwork.session.data(for: request)
    }

    private static func request(_ url: URL?, method: String = "GET", bearer: String? = nil, body: Data? = nil) throws -> URLRequest {
        guard let url else { throw CallConnectionError.invalidAddress }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        request.httpMethod = method
        request.httpShouldHandleCookies = false
        request.httpBody = body
        if let bearer { request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization") }
        if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        return request
    }
}
