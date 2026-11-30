import Capacitor
import os
import UIKit
import WebKit

final class MindRoomDiagnosticsRecorder {
    static let shared = MindRoomDiagnosticsRecorder(store: .shared)

    typealias ProbeEvaluator = (WKWebView, @escaping (Error?) -> Void) -> Void

    private final class WebViewProbe {
        weak var webView: WKWebView?
        let startedAt: TimeInterval
        var timeout: DispatchWorkItem?
        var invalidated = false
        var reported = false

        init(webView: WKWebView, startedAt: TimeInterval) {
            self.webView = webView
            self.startedAt = startedAt
        }
    }

    private let store: MindRoomDiagnosticsStore
    private let uptime: () -> TimeInterval
    private let isForegroundActive: (WKWebView) -> Bool
    private let evaluateProbe: ProbeEvaluator
    private weak var watchdogWebView: WKWebView?
    private var watchdogTimer: Timer?
    private var probe: WebViewProbe?
    private static let probeInterval: TimeInterval = 5
    private static let probeTimeout: TimeInterval = 3
    private var notificationTokens: [NSObjectProtocol] = []
    private var didStart = false
    private var lastMemoryWarningUptime: TimeInterval?

    init(
        store: MindRoomDiagnosticsStore,
        uptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
        isForegroundActive: @escaping (WKWebView) -> Bool = {
            $0.window?.windowScene?.activationState == .foregroundActive
        },
        evaluateProbe: @escaping ProbeEvaluator = { webView, completion in
            webView.evaluateJavaScript("1") { _, error in completion(error) }
        }
    ) {
        self.store = store
        self.uptime = uptime
        self.isForegroundActive = isForegroundActive
        self.evaluateProbe = evaluateProbe
    }

    deinit {
        watchdogTimer?.invalidate()
        probe?.timeout?.cancel()
    }

    func start(application: UIApplication) {
        guard Thread.isMainThread else {
            DispatchQueue.main.sync { self.start(application: application) }
            return
        }
        guard !didStart else { return }
        didStart = true

        observe(.capacitorWebViewNavigationStarted, as: .navigationStarted)
        observe(.capacitorWebViewNavigationFinished, as: .navigationFinished)
        observe(.capacitorWebViewNavigationFailed, as: .navigationFailed)
        observe(.capacitorWebViewNavigationProvisionalFailed, as: .navigationProvisionalFailed)
        observe(.capacitorWebViewTerminated, as: .webViewTerminated)
        store.record(
            name: .appLaunch,
            data: MindRoomDiagnosticState(applicationState: application.applicationState.rawValue)
        )
    }

    func recordMemoryWarning(application: UIApplication) {
        onMain { [self] in
            lastMemoryWarningUptime = uptime()
            store.record(
                name: .memoryWarning,
                data: MindRoomDiagnosticState(applicationState: application.applicationState.rawValue)
            )
        }
    }

    func recordScene(_ name: MindRoomDiagnosticEventName, scene: UIScene) {
        onMain { [self] in
            let webView = bridgeWebView(in: scene)
            store.record(name: name, data: webViewState(webView, scene: scene))
            switch name {
            case .sceneActive:
                if let webView { armWatchdog(for: webView) }
            case .sceneInactive, .sceneBackground, .sceneDisconnected:
                pauseWatchdog()
            default:
                break
            }
        }
    }

    // WebKit invokes _webView:webContentProcessDidTerminateWithReason: on the main thread,
    // matching recordMemoryWarning's access to lastMemoryWarningUptime.
    func recordTerminationReason(_ reason: Int, webView: WKWebView) {
        let names = ["memory", "cpu", "client", "crash", "shared_process_crash_limit"]
        var data = webViewState(webView)
        data.terminationReason = names.indices.contains(reason) ? names[reason] : "unknown(\(reason))"
        addMemoryState(to: &data)
        if let probe, probe.webView === webView, !probe.invalidated {
            data.unresponsiveMs = millisecondsSince(probe.startedAt)
        }
        stopTerminatedWatchdog(for: webView)
        store.record(name: .webViewTerminationReason, data: data)
    }

    // All watchdog transitions run on main, alongside scene and navigation callbacks.
    func armWatchdog(for webView: WKWebView) {
        guard watchdogWebView !== webView else { return }
        pauseWatchdog()
        watchdogWebView = webView
        let timer = Timer(timeInterval: Self.probeInterval, repeats: true) { [weak self] _ in
            self?.watchdogTick()
        }
        watchdogTimer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    func pauseWatchdog() {
        watchdogTimer?.invalidate()
        watchdogTimer = nil
        watchdogWebView = nil
        // WebKit has no cancellation API. Keep the transport slot occupied until it replies.
        probe?.invalidated = true
        probe?.timeout?.cancel()
    }

    private func stopTerminatedWatchdog(for webView: WKWebView) {
        if watchdogWebView === webView { pauseWatchdog() }
        if probe?.webView === webView { probe = nil }
    }

    func watchdogTick() {
        guard let webView = watchdogWebView, isForegroundActive(webView), !webView.isLoading,
              probe?.webView == nil else { return }
        let next = WebViewProbe(webView: webView, startedAt: uptime())
        probe = next
        let timeout = DispatchWorkItem { [weak self, weak next] in
            guard let self, let next, self.probe === next else { return }
            self.watchdogTimedOut()
        }
        next.timeout = timeout
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.probeTimeout, execute: timeout)
        evaluateProbe(webView) { [weak self, weak next] error in
            guard let self, let next else { return }
            self.onMain {
                guard self.probe === next else { return }
                next.timeout?.cancel()
                // Process death may reject the evaluation before the delegate reports why.
                let failure = error as NSError?
                if failure?.domain == WKError.errorDomain,
                   failure?.code == WKError.Code.webContentProcessTerminated.rawValue { return }
                self.probe = nil
                guard !next.invalidated, next.reported, let webView = next.webView,
                      self.isForegroundActive(webView) else { return }
                var data = self.webViewState(webView)
                data.unresponsiveMs = self.millisecondsSince(next.startedAt)
                self.store.record(name: .webViewResponsive, data: data)
            }
        }
    }

    func watchdogTimedOut() {
        guard let probe, !probe.invalidated, !probe.reported, let webView = probe.webView,
              isForegroundActive(webView), uptime() - probe.startedAt >= Self.probeTimeout else { return }
        probe.reported = true
        var data = webViewState(webView)
        data.unresponsiveMs = millisecondsSince(probe.startedAt)
        addMemoryState(to: &data)
        store.record(name: .webViewUnresponsive, data: data)
    }

    private func millisecondsSince(_ startedAt: TimeInterval) -> Int {
        Int(min(max(0, (uptime() - startedAt) * 1_000), Double(MindRoomDiagnosticsStore.maximumSafeInteger)))
    }

    private func addMemoryState(to data: inout MindRoomDiagnosticState) {
        data.availableMemoryBytes = min(
            Int(clamping: os_proc_available_memory()),
            MindRoomDiagnosticsStore.maximumSafeInteger
        )
        data.msSinceMemoryWarning = lastMemoryWarningUptime.map(millisecondsSince)
    }

    func read(completion: @escaping (MindRoomDiagnosticsSnapshot) -> Void) {
        store.read(completion: completion)
    }

    private func observe(_ notificationName: Notification.Name, as eventName: MindRoomDiagnosticEventName) {
        notificationTokens.append(
            NotificationCenter.default.addObserver(
                forName: notificationName,
                object: nil,
                queue: .main
            ) { [weak self] notification in
                self?.recordNavigation(eventName, notification: notification)
            }
        )
    }

    func recordNavigation(_ name: MindRoomDiagnosticEventName, notification: Notification) {
        onMain { [self] in
            let webView = notification.object as? WKWebView
            var data = webViewState(webView)
            if let error = notification.userInfo?["error"] as? Error {
                let safeError = MindRoomDiagnosticState(error: error)
                data.errorDomain = safeError.errorDomain
                data.errorCode = safeError.errorCode
            }
            store.record(name: name, data: data)
            guard let webView else { return }
            switch name {
            case .navigationFailed, .navigationProvisionalFailed:
                guard !webView.isLoading else { return }
                fallthrough
            case .navigationFinished:
                if isForegroundActive(webView) { armWatchdog(for: webView) }
            case .navigationStarted:
                if watchdogWebView === webView { pauseWatchdog() }
            case .webViewTerminated:
                stopTerminatedWatchdog(for: webView)
            default:
                break
            }
        }
    }

    private func bridgeWebView(in scene: UIScene) -> WKWebView? {
        guard let windowScene = scene as? UIWindowScene else { return nil }
        return windowScene.windows
            .compactMap { $0.rootViewController as? MindRoomBridgeViewController }
            .compactMap(\.webView)
            .first
    }

    private func webViewState(_ webView: WKWebView?, scene: UIScene? = nil) -> MindRoomDiagnosticState {
        guard let webView else {
            return MindRoomDiagnosticState(
                applicationState: UIApplication.shared.applicationState.rawValue,
                sceneState: scene?.activationState.rawValue
            )
        }
        let backgroundAlpha = webView.backgroundColor?.cgColor.alpha ?? 0
        return MindRoomDiagnosticState(
            applicationState: UIApplication.shared.applicationState.rawValue,
            sceneState: scene?.activationState.rawValue ?? webView.window?.windowScene?.activationState.rawValue,
            loading: webView.isLoading,
            progress: webView.estimatedProgress,
            attached: webView.window != nil,
            hidden: webView.isHidden,
            opaque: webView.isOpaque,
            transparent: !webView.isOpaque || webView.alpha < 1 || backgroundAlpha < 1,
            emptyBounds: webView.bounds.isEmpty
        )
    }

    private func onMain(_ action: @escaping () -> Void) {
        if Thread.isMainThread {
            action()
        } else {
            DispatchQueue.main.async(execute: action)
        }
    }
}

// WebKit's WKNavigationDelegatePrivate callback, added to Capacitor's delegate class so we capture
// _WKProcessTerminationReason before reload. When a delegate implements this selector, WebKit invokes
// it instead of webViewWebContentProcessDidTerminate: (NavigationState::processDidTerminate), so
// forward to Capacitor's handler to preserve its bridge reset, reload, and webview.terminated event.
// Re-check when upgrading Capacitor in case WebViewDelegationHandler implements this selector itself.
extension WebViewDelegationHandler {
    @objc(_webView:webContentProcessDidTerminateWithReason:)
    func mindRoomWebView(_ webView: WKWebView, webContentProcessDidTerminateWithReason reason: Int) {
        MindRoomDiagnosticsRecorder.shared.recordTerminationReason(reason, webView: webView)
        webViewWebContentProcessDidTerminate(webView)
    }
}
