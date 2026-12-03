import Foundation

/// Checks the watch's own Matrix token, not the API session that authorized its call.
public enum MatrixDeviceRevalidation {
    private struct MatrixError: Decodable {
        let errcode: String
    }

    /// Poll only for the lifetime of the caller's task. A definitive auth error fires the handler once.
    public static func watch(homeserver: String, accessToken: String, interval: Duration = .seconds(25),
                             load: @Sendable (URLRequest) async throws -> (Data, URLResponse),
                             onRevoked: () async -> Void) async {
        while !Task.isCancelled {
            do { try await Task.sleep(for: interval) } catch { return }
            if await isRevoked(homeserver: homeserver, accessToken: accessToken, load: load) {
                await onRevoked()
                return
            }
        }
    }

    /// Failure to reach the homeserver is not evidence that it revoked the device.
    public static func isRevoked(homeserver: String, accessToken: String,
                                 load: @Sendable (URLRequest) async throws -> (Data, URLResponse)) async -> Bool {
        guard let url = CallURLs.whoAmIURL(homeserver: homeserver), !Task.isCancelled else { return false }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
        request.httpMethod = "GET"
        request.httpShouldHandleCookies = false
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("no-cache, no-store", forHTTPHeaderField: "Cache-Control")

        guard let (data, response) = try? await load(request), !Task.isCancelled,
              let status = (response as? HTTPURLResponse)?.statusCode else { return false }
        switch status {
        case 401:
            return true
        case 400, 403:
            return (try? JSONDecoder().decode(MatrixError.self, from: data))?.errcode == "M_UNKNOWN_TOKEN"
        default:
            return false
        }
    }
}
