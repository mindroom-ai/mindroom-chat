import Accelerate
import CoreVideo
import Foundation

/// The capture queue enforces the lease even when JavaScript or the main actor cannot run.
final class AgentScreenFrameGate<Frame>: @unchecked Sendable {
    private enum Phase { case waitingForReady, acceptingSource, claimed }

    private let lock = NSLock()
    private let now: () -> TimeInterval
    private let lease: TimeInterval
    private var expires: TimeInterval
    private var phase = Phase.waitingForReady
    private var latest: (frame: Frame, at: TimeInterval)?

    init(lease: TimeInterval, now: @escaping () -> TimeInterval) {
        self.now = now
        self.lease = lease
        expires = now() + lease
    }

    var valid: Bool { lock.withLock { now() < expires } }

    func renew() -> Bool {
        lock.withLock {
            let time = now()
            guard time < expires else { return false }
            expires = time + lease
            return true
        }
    }

    func ready() -> Bool {
        lock.withLock {
            guard now() < expires, phase == .waitingForReady else { return false }
            phase = .acceptingSource
            return true
        }
    }

    func accept(_ frame: Frame, bootstrap: Bool = false, fit: (Frame) -> Frame? = { $0 }) -> Frame? {
        guard lock.withLock({ now() < expires && bootstrap == (phase == .waitingForReady) }) else { return nil }
        if bootstrap { return frame }
        guard let fitted = fit(frame) else { return nil }
        return lock.withLock {
            let time = now()
            guard time < expires else { return nil }
            latest = (fitted, time)
            return fitted
        }
    }

    /// The watchdog claims this once, then checks authorization and updates LiveKit outside the lock.
    func claimFirstSource() -> Bool {
        lock.withLock {
            guard now() < expires, phase == .acceptingSource, latest != nil else { return false }
            phase = .claimed
            return true
        }
    }

    func stationaryFrame() -> Frame? {
        lock.withLock {
            let time = now()
            guard time < expires, let latest, time >= latest.at + 1 else { return nil }
            return latest.frame
        }
    }

    func close() {
        lock.withLock {
            expires = -.infinity
            latest = nil
        }
    }
}

/// Keep actual input pixels below the provider's decode cap, including in the background.
enum AgentScreenFrameFitter {
    static func fit(_ source: CVPixelBuffer) -> CVPixelBuffer? {
        let width = CVPixelBufferGetWidth(source), height = CVPixelBufferGetHeight(source)
        let long = max(width, height), short = min(width, height)
        guard long > 1280 || short > 720 else { return source }
        let (limit, edge) = long * 720 >= short * 1280 ? (1280, long) : (720, short)
        let w = (width * limit / edge) & ~1, h = (height * limit / edge) & ~1
        let format = CVPixelBufferGetPixelFormatType(source)
        let packed = format == kCVPixelFormatType_32BGRA
        guard w > 0, h > 0, packed || format == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange ||
            format == kCVPixelFormatType_420YpCbCr8BiPlanarFullRange else { return nil }
        var output: CVPixelBuffer?
        guard CVPixelBufferCreate(nil, w, h, format, nil, &output) == kCVReturnSuccess,
              let output, CVPixelBufferLockBaseAddress(source, .readOnly) == kCVReturnSuccess else { return nil }
        defer { CVPixelBufferUnlockBaseAddress(source, .readOnly) }
        guard CVPixelBufferLockBaseAddress(output, []) == kCVReturnSuccess else { return nil }
        defer { CVPixelBufferUnlockBaseAddress(output, []) }

        func view(_ pixels: CVPixelBuffer, plane: Int) -> vImage_Buffer {
            if packed {
                return vImage_Buffer(data: CVPixelBufferGetBaseAddress(pixels),
                    height: UInt(CVPixelBufferGetHeight(pixels)), width: UInt(CVPixelBufferGetWidth(pixels)),
                    rowBytes: CVPixelBufferGetBytesPerRow(pixels))
            }
            return vImage_Buffer(data: CVPixelBufferGetBaseAddressOfPlane(pixels, plane),
                height: UInt(CVPixelBufferGetHeightOfPlane(pixels, plane)),
                width: UInt(CVPixelBufferGetWidthOfPlane(pixels, plane)),
                rowBytes: CVPixelBufferGetBytesPerRowOfPlane(pixels, plane))
        }

        // Scale the original channels on the CPU, without converting between RGB and YCbCr.
        for plane in 0..<(packed ? 1 : 2) {
            var input = view(source, plane: plane), resized = view(output, plane: plane)
            guard input.data != nil, resized.data != nil else { return nil }
            let scale = packed ? vImageScale_ARGB8888 : (plane == 0 ? vImageScale_Planar8 : vImageScale_CbCr8)
            guard scale(&input, &resized, nil, vImage_Flags(kvImageNoFlags)) == kvImageNoError else { return nil }
        }
        CVBufferPropagateAttachments(source, output)
        return output
    }
}
