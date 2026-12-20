import LiveKit

#if os(iOS)
@available(macCatalyst 13.1, *)
public final class SampleHandler: LKSampleHandler, @unchecked Sendable {
    #if DEBUG
    override public var enableLogging: Bool { true }
    #else
    override public var enableLogging: Bool { false }
    #endif
}
#endif
