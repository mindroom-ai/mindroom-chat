import Foundation
import MindRoomWatchKit

/// One writer, never a Task per microphone frame. Control frames stay in order; stale microphone
/// audio is the only thing we drop if the link falls behind. A stuck control queue ends the call.
@MainActor
final class CallSocket {
    private let task: URLSessionWebSocketTask
    private var writer: Task<Void, Never>?
    private var controls: [URLSessionWebSocketTask.Message] = []
    private var microphone: [Data] = []
    private let queuedFrames = 100 / CallAudioFormat.frameMs
    private let onFailure: (Error) -> Void

    init(request: URLRequest, onFailure: @escaping (Error) -> Void) {
        task = CallNetwork.session.webSocketTask(with: request)
        task.maximumMessageSize = 16_384 // v1 control-frame limit (also above the 6,400-byte media limit).
        self.onFailure = onFailure
        task.resume()
    }

    var authorizationRejected: Bool {
        task.closeCode.rawValue == 4401 || (task.response as? HTTPURLResponse)?.statusCode == 401
    }

    func receive() async throws -> URLSessionWebSocketTask.Message { try await task.receive() }

    func send(_ message: CallClientMessage) {
        guard controls.count < 16 else { onFailure(CallConnectionError.disconnected); return }
        do { controls.append(.string(try message.encodedText())) }
        catch { onFailure(error); return }
        write()
    }

    func sendAudio(_ frame: Data) {
        if microphone.count == queuedFrames { microphone.removeFirst() }
        microphone.append(frame)
        write()
    }

    func dropMicrophone() { microphone.removeAll(keepingCapacity: true) }

    func close() {
        writer?.cancel()
        controls.removeAll()
        dropMicrophone()
        task.cancel(with: .normalClosure, reason: nil)
    }

    private func write() {
        guard writer == nil else { return }
        writer = Task { [weak self] in
            guard let self else { return }
            defer { writer = nil }
            do {
                while !Task.isCancelled {
                    if !controls.isEmpty { try await task.send(controls.removeFirst()) }
                    else if !microphone.isEmpty { try await task.send(.data(microphone.removeFirst())) }
                    else { return }
                }
            } catch {
                if !Task.isCancelled { onFailure(error) }
            }
        }
    }
}
