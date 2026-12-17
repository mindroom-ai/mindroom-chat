import CoreAudio
import Foundation

enum MeetingSpeakerRoute {
    static func isLoudspeaker(transport: UInt32?, sources: [UInt32]?, streamCount: Int?) -> Bool {
        // Require exactly one selected output data source: 'ispk', not 'hdpn'.
        transport == kAudioDeviceTransportTypeBuiltIn && sources == [0x6973706b] && streamCount == 1
    }
}

// Main-loop only. The remote PCM is read-only; gain and residuals are evidence, never audio output.
final class MeetingBleedGate {
    private static let rate = Double(MeetingStretcher.rate)
    private static let capacity = 38_400 // 2.4 s: inbox horizon + causal lag + frame context
    private static let maxLag = 4_000
    private static let step = 4
    private static let size = MeetingStretcher.frameSize
    private static let bins = size / step
    private static let lobe = 16
    private static let lockFrames = 4
    private static let refEnergy = MeetingStretcher.voiceRMS * MeetingStretcher.voiceRMS
    private static let quietEnergy = 64 * 64
    private static let maxQuietSec = 0.5
    private var ring = [Int16](repeating: 0, count: capacity)
    private var remoteEnd: Double?
    private var written = 0
    private var micEnd: Double?
    private var route: (output: AudioObjectID, activatedAt: Double)?
    private var lag = 0, gain = 0.0, hits = 0, retry = 0
    private var lastMatch = 0.0
    private var lowMic = [Double](repeating: 0, count: bins)
    private var lowRef = [Double](repeating: 0, count: bins + maxLag / step)
    private var scores = [Double](repeating: 0, count: 1 + maxLag / step)

    func setRoute(_ next: AudioObjectID?, confirmedAt hostTime: Double) {
        guard route?.output != next else { return }
        route = next.map { ($0, hostTime) }
        resetReference()
    }

    private func resetReference() {
        remoteEnd = nil
        written = 0
        micEnd = nil
        hits = 0
        retry = 0
    }

    func reference(_ pcm: [Int16], at hostTime: Double?) {
        guard let route else { return }
        guard let hostTime, hostTime.isFinite, hostTime > 0 else { resetReference(); return }
        if let remoteEnd, abs(remoteEnd - hostTime) >= 0.5 / Self.rate { resetReference() }
        // The inbox may span a route change. Admit only reference samples captured since confirmation.
        let skip = Int(min(Double(pcm.count), max(0, ((route.activatedAt - hostTime) * Self.rate).rounded(.up))))
        guard skip < pcm.count else { return }
        for value in pcm.dropFirst(skip) {
            ring[written % Self.capacity] = value
            written += 1
        }
        remoteEnd = hostTime + Double(pcm.count) / Self.rate
    }

    private struct Moments {
        var m = 0.0, r = 0.0, mm = 0.0, rr = 0.0, mr = 0.0
        mutating func add(_ x: Double, _ y: Double) {
            m += x; r += y; mm += x * x; rr += y * y; mr += x * y
        }
        mutating func demean(_ count: Int) {
            let n = Double(count)
            mm -= m * m / n; rr -= r * r / n; mr -= m * r / n
        }
        var correlation: Double { mm > 0 && rr > 0 ? abs(mr) / sqrt(mm * rr) : 0 }
    }

    private func sample(_ index: Int) -> Double { Double(ring[index % Self.capacity]) }

    // Four-sample box filter before the coarse search. During tracking, probe for an
    // ambiguous secondary peak only; never move the lock to a wide-search candidate.
    private func coarsePeak(at index: Int, lags: ClosedRange<Int>, tracking delay: Int? = nil) -> Int? {
        let shallowest = lags.lowerBound + ((delay ?? lags.lowerBound) - lags.lowerBound) % Self.step
        let last = (lags.upperBound - shallowest) / Self.step
        let start = index - shallowest - last * Self.step
        for i in 0..<(last + Self.bins) {
            let j = start + i * Self.step
            lowRef[i] = (sample(j) + sample(j + 1) + sample(j + 2) + sample(j + 3)) / 4
        }
        let tracked = delay.map { last - ($0 - shallowest) / Self.step }
        var best = 0
        for offset in 0...last {
            if let tracked, abs(offset - tracked) * Self.step <= Self.lobe { continue }
            var stats = Moments()
            for j in 0..<Self.bins { stats.add(lowMic[j], lowRef[offset + j]) }
            stats.demean(Self.bins)
            let score = stats.rr >= Double(Self.bins * Self.refEnergy) ? stats.correlation : 0
            if delay != nil {
                if score >= 0.94 { return nil } // The full-rate matched frame already passed the residual veto.
            } else {
                scores[offset] = score
                if score > scores[best] { best = offset }
            }
        }
        if let delay { return delay }
        guard scores[best] > 0 else { return nil }
        for i in 0...last where abs(i - best) * Self.step > Self.lobe {
            if scores[i] >= 0.94 * scores[best] { return nil }
        }
        return shallowest + (last - best) * Self.step
    }

    private func match(_ mic: [Int16], at index: Int, near center: Int, lags: ClosedRange<Int>)
        -> (delay: Int, gain: Double, elevatedResidual: Bool)? {
        var best = Moments(), delay = center
        for candidate in max(lags.lowerBound, center - Self.step)...min(lags.upperBound, center + Self.step) {
            var stats = Moments()
            for i in 0..<Self.size { stats.add(Double(mic[i]), sample(index - candidate + i)) }
            stats.demean(Self.size)
            if stats.correlation > best.correlation { best = stats; delay = candidate }
        }
        let correlation = best.correlation
        // A residual is evidence of double-talk only if there is still a recognizable echo component.
        guard correlation >= 0.5, best.rr >= Double(Self.size * Self.refEnergy) else { return nil }
        let gain = best.mr / best.rr
        guard (0.015...2).contains(gain) else { return nil }
        // Absolute veto below the speech floor, also over short windows to catch a quiet onset.
        var error = 0.0, elevatedResidual = false
        for i in 0..<Self.size {
            let ref = sample(index - delay + i)
            guard abs(ref) < 32_000 else { return nil }
            let residual = Double(mic[i]) - gain * ref
            if abs(residual) >= 192 { elevatedResidual = true }
            error += residual * residual
            if i % 80 == 79 {
                if error > Double(80 * Self.quietEnergy) { elevatedResidual = true }
                error = 0
            }
        }
        guard elevatedResidual || (correlation >= 0.90 && best.mm - gain * best.mr <= 0.05 * best.mm) else { return nil }
        return (delay, gain, elevatedResidual)
    }

    private func jointlyQuiet(_ mic: [Int16], at index: Int) -> Bool {
        var micEnergy = 0.0, refEnergy = 0.0
        for i in 0..<Self.size {
            let m = Double(mic[i]), r = sample(index - lag + i)
            micEnergy += m * m; refEnergy += r * r
        }
        let limit = Double(Self.size * Self.quietEnergy)
        return micEnergy < limit && refEnergy < limit
    }

    func classify(_ mic: [Int16], at hostTime: Double?) -> MeetingStretcher.FrameDisposition {
        guard let route else { return .pass }
        guard let hostTime, hostTime.isFinite, hostTime > 0, hostTime >= route.activatedAt else {
            micEnd = nil; hits = 0; retry = 0
            return .pass
        }
        if let micEnd, abs(micEnd - hostTime) >= 0.5 / Self.rate { hits = 0; retry = 0 }
        micEnd = hostTime + Double(Self.size) / Self.rate
        guard let remoteEnd else { return .pass }
        let offset = ((hostTime - remoteEnd) * Self.rate).rounded()
        guard offset >= -Double(Self.capacity), offset <= Double(Self.maxLag - Self.size) else { hits = 0; return .pass }
        let index = written + Int(offset)
        // Only windows that are already in the ring are eligible. In particular, do not
        // wait for the zero-delay reference if the *delayed* window is already complete.
        let first = max(0, index + Self.size - written)
        let last = min(Self.maxLag, index - max(0, written - Self.capacity))
        let locked = hits >= Self.lockFrames
        guard first <= last, !locked || (first...last).contains(lag) else { hits = 0; return .pass }
        let lags = first...last
        if retry > 0 { retry -= 1; return .pass }
        guard mic.count == Self.size, !mic.contains(where: { abs(Int($0)) >= 32_000 }) else { hits = 0; return .pass }
        var energy = 0.0
        for i in 0..<Self.bins {
            let j = i * Self.step
            let level = Double(Int(mic[j]) + Int(mic[j + 1]) + Int(mic[j + 2]) + Int(mic[j + 3])) / 4
            lowMic[i] = level
            energy += level * level
        }
        guard energy >= Double(Self.bins * Self.quietEnergy) else {
            // Preserve the lag through a brief, verified pause, not through missing or mismatched audio.
            if !locked || hostTime - lastMatch > Self.maxQuietSec || !jointlyQuiet(mic, at: index) { hits = 0 }
            return .pass
        }
        var result: MeetingStretcher.FrameDisposition = .pass
        if let center = locked ? lag : coarsePeak(at: index, lags: lags),
           let match = match(mic, at: index, near: center, lags: lags),
           (hits == 0 || (abs(match.delay - lag) <= Self.step && abs(match.gain - gain) <= 0.15 * gain)),
           (!match.elevatedResidual || locked),
           !periodic(),
           (!locked || coarsePeak(at: index, lags: lags, tracking: match.delay) != nil) {
            if !match.elevatedResidual {
                if hits == 0 { gain = match.gain; lag = match.delay }
                if locked { lag = match.delay } else { hits += 1 }
                lastMatch = hostTime
                return hits >= Self.lockFrames ? .suppress : .pass
            }
            // The established echo path is still present, but it cannot explain all of the mic PCM.
            result = .protectSpeech
        }
        hits = 0
        retry = 3 // No hangover; pass this frame and avoid a wide search on every miss.
        return result
    }

    // A tone can start after lock. Veto repetition inside the current window without searching all delays again.
    private func periodic() -> Bool {
        for period in (Self.lobe / Self.step)...(Self.bins / 2) {
            var stats = Moments()
            for i in period..<Self.bins { stats.add(lowMic[i], lowMic[i - period]) }
            stats.demean(Self.bins - period)
            if stats.mm <= 0 || stats.rr <= 0 || stats.correlation >= 0.96 { return true }
        }
        return false
    }
}
