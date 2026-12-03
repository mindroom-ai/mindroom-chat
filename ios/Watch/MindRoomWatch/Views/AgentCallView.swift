import MindRoomWatchKit
import SwiftUI

struct AgentCallView: View {
    let target: AgentCallTarget
    let agent: CallAgent
    @EnvironmentObject private var session: MatrixSession
    @Environment(\.dismiss) private var dismiss
    @ObservedObject private var controller = AgentCallController.shared
    @State private var owner = UUID()
    @State private var busy = false

    var body: some View {
        AgentCallContent(name: controller.state.agentDisplayName.isEmpty || busy ? agent.displayName : controller.state.agentDisplayName,
                         phase: busy ? .failed(String(localized: "Another call is already in progress.")) : controller.state.phase,
                         connectedAt: controller.connectedAt, level: controller.level, muted: controller.state.muted,
                         micDenied: !busy && controller.micDenied, transcript: busy ? nil : controller.state.lastTranscript?.text,
                         mute: controller.toggleMute, end: controller.hangUp, redial: dial, close: { dismiss() })
            .task { dial() }
            .onDisappear { controller.stop(owner: owner) }
    }

    private func dial() { busy = !controller.start(owner: owner, target: target, agent: agent, session: session) }
}

struct AgentCallContent: View {
    let name: String
    let phase: AgentCallPhase
    let connectedAt: Date?
    let level: Double
    let muted: Bool
    let micDenied: Bool
    let transcript: String?
    let mute: () -> Void
    let end: () -> Void
    let redial: () -> Void
    let close: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            switch phase {
            case .failed, .ended:
                ScrollView {
                    VStack(spacing: 6) {
                        header(compact: false)
                        outcome
                    }
                    .frame(maxWidth: .infinity)
                }
                .defaultScrollAnchor(.center, for: .alignment)
            default:
                ViewThatFits(in: .vertical) {
                    VStack(spacing: 5) {
                        header(compact: false)
                        orb
                        footer
                    }
                    VStack(spacing: 5) {
                        header(compact: true)
                        footer
                    }
                    // Large accessibility text can still scroll without hiding either button.
                    VStack(spacing: 5) {
                        ScrollView { header(compact: true).frame(maxWidth: .infinity) }
                        footer.layoutPriority(1)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .multilineTextAlignment(.center)
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background {
            RadialGradient(colors: [tint.opacity(0.27), WatchTheme.tealDeep.opacity(0.36), .black],
                           center: .init(x: 0.5, y: 0.36), startRadius: 1, endRadius: 124)
                .ignoresSafeArea()
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.25), value: tint)
    }

    private func header(compact: Bool) -> some View {
        VStack(spacing: 4) {
            HStack(spacing: 6) {
                AgentMonogram(name: name)
                    .scaleEffect(1.35)
                    .padding(.horizontal, 3)
                Text(name).font(.headline).lineLimit(1).minimumScaleFactor(0.7)
                if compact { orb }
            }
            .accessibilityAddTraits(.isHeader)
            HStack(spacing: 7) {
                StatusPill(text: status, foreground: tint, background: tint.opacity(0.14), showSpinner: phase == .starting)
                if let connectedAt, case .active = phase {
                    Text(connectedAt, style: .timer).font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                        .fixedSize()
                }
            }
        }
    }

    private var footer: some View {
        VStack(spacing: 5) {
            if let transcript, !transcript.isEmpty {
                Text(transcript)
                    .font(.caption2).foregroundStyle(.white.opacity(0.8)).lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 6).padding(.vertical, 3)
                    .frame(maxWidth: .infinity)
                    .background(GlassCardBackground(cornerRadius: 8))
            }
            controls
        }
    }

    @ViewBuilder private var outcome: some View {
        switch phase {
        case let .failed(message):
            Text(message).font(.footnote).foregroundStyle(WatchTheme.coral).padding(.vertical, 4)
            if !micDenied { Button("Redial", action: redial) }
            Button("Close", action: close).buttonStyle(.plain)
        case let .ended(reason, willWriteback):
            if willWriteback {
                Text("The transcript will appear in the conversation.").font(.footnote).foregroundStyle(.secondary)
            } else if reason == "revoked" {
                Text("You no longer have access to this call.").font(.footnote).foregroundStyle(.secondary)
            } else if reason != "hangup" {
                Button("Redial", action: redial)
            }
            Button("Done", action: close)
        default: EmptyView()
        }
    }

    private var orb: some View {
        let amplitude = reduceMotion ? 0.18 : min(1, level * 6)
        return ZStack {
            Circle().fill(tint.opacity(0.22)).frame(width: 45, height: 45).blur(radius: 7)
            Circle().strokeBorder(tint.opacity(0.44), lineWidth: 1).frame(width: 43, height: 43)
            HStack(spacing: 3) {
                ForEach(Array([0.45, 0.72, 1.0, 0.72, 0.45].enumerated()), id: \.offset) { _, weight in
                    Capsule().fill(tint).frame(width: 2.5, height: 4 + weight * (4 + 18 * amplitude))
                }
            }
        }
        .frame(height: 45)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: amplitude)
        .accessibilityHidden(true)
    }

    private var controls: some View {
        HStack(spacing: 20) {
            control(muted ? "Unmute" : "Mute", symbol: muted ? "mic.slash.fill" : "mic.fill", color: tint, action: mute)
                .disabled(!canMute)
            control("End call", symbol: "phone.down.fill", color: WatchTheme.coral, action: end)
                .disabled(phase == .ending)
        }
    }

    private func control(_ title: LocalizedStringKey, symbol: String, color: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: symbol)
                .labelStyle(.iconOnly)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(WatchTheme.tealInk)
                .frame(width: 44, height: 44)
                .background(color, in: Circle())
        }
        .buttonStyle(.plain)
    }

    private var canMute: Bool { if case .active = phase { true } else { false } }

    private var status: LocalizedStringKey {
        switch phase {
        case .starting, .idle, .active(.connecting): "Connecting"
        case .active(.listening): "Listening"
        case .active(.thinking): "Thinking"
        case .active(.speaking): "Speaking"
        case .ending: "Ending call"
        case .ended: "Call ended"
        case .failed: micDenied ? "Microphone off" : "Call failed"
        }
    }

    private var tint: Color {
        switch phase {
        case .active(.thinking): WatchTheme.amberWarm
        case .active(.speaking): .mint
        case .failed: WatchTheme.coral
        case .ended, .ending: .secondary
        default: WatchTheme.tealBright
        }
    }
}
