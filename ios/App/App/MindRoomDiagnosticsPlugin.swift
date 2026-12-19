import Capacitor

@objc(MindRoomDiagnosticsPlugin)
public final class MindRoomDiagnosticsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "MindRoomDiagnosticsPlugin"
    public let jsName = "MindRoomDiagnostics"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "read", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "recordResourceSample", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "recordThreadMilestone", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearResourceSamples", returnType: CAPPluginReturnPromise)
    ]
    private let recorder: MindRoomDiagnosticsRecorder

    public override init() {
        recorder = .shared
        super.init()
    }

    init(recorder: MindRoomDiagnosticsRecorder) {
        self.recorder = recorder
        super.init()
    }

    @objc func read(_ call: CAPPluginCall) {
        recorder.read { snapshot in
            call.resolve(snapshot.capacitorValue)
        }
    }

    @objc func recordResourceSample(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [self] in
            guard let webView = bridge?.webView,
                  recorder.resourceHistory.recordSample(call.jsObjectRepresentation, from: webView) else {
                call.reject("Invalid resource sample")
                return
            }
            call.resolve()
        }
    }

    @objc func recordThreadMilestone(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [self] in
            guard let webView = bridge?.webView,
                  recorder.resourceHistory.recordMilestone(call.jsObjectRepresentation, from: webView) else {
                call.reject("Invalid thread milestone")
                return
            }
            call.resolve()
        }
    }

    @objc func clearResourceSamples(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [self] in
            if call.getBool("includeArchived") == true {
                recorder.clearDeepTraceResourceSamples { cleared in
                    if cleared { call.resolve(["archivedCleared": true]) }
                    else { call.reject("Could not clear archived resource samples") }
                }
            } else {
                recorder.resourceHistory.clearSamples(for: bridge?.webView)
                call.resolve()
            }
        }
    }
}

private extension MindRoomDiagnosticsSnapshot {
    var capacitorValue: [String: Any] {
        [
            "schemaVersion": schemaVersion,
            "status": status.rawValue,
            "currentSessionId": currentSessionId.uuidString,
            "droppedEventCount": droppedEventCount,
            "events": events.map(\.capacitorValue)
        ]
    }
}

private extension MindRoomDiagnosticEvent {
    var capacitorValue: [String: Any] {
        var value: [String: Any] = [
            "at": at,
            "monotonicMs": monotonicMs,
            "sequence": sequence,
            "sessionId": sessionId.uuidString,
            "name": name.rawValue
        ]
        if let data, !data.isEmpty {
            value["data"] = data.capacitorValue
        }
        return value
    }
}

private extension MindRoomDiagnosticState {
    var capacitorValue: [String: Any] {
        var value: [String: Any] = [:]
        if let applicationState { value["applicationState"] = applicationState }
        if let sceneState { value["sceneState"] = sceneState }
        if let loading { value["loading"] = loading }
        if let progress { value["progress"] = progress }
        if let attached { value["attached"] = attached }
        if let hidden { value["hidden"] = hidden }
        if let opaque { value["opaque"] = opaque }
        if let transparent { value["transparent"] = transparent }
        if let emptyBounds { value["emptyBounds"] = emptyBounds }
        if let errorDomain { value["errorDomain"] = errorDomain.rawValue }
        if let errorCode { value["errorCode"] = errorCode }
        if let terminationReason { value["terminationReason"] = terminationReason }
        if let availableMemoryBytes { value["availableMemoryBytes"] = availableMemoryBytes }
        if let msSinceMemoryWarning { value["msSinceMemoryWarning"] = msSinceMemoryWarning }
        if let osLogStatus { value["osLogStatus"] = osLogStatus.rawValue }
        if let webkitTerminationReason { value["webkitTerminationReason"] = webkitTerminationReason.rawValue }
        if gpuProcessExited == true { value["gpuProcessExited"] = true }
        if let gpuProcessExitReason { value["gpuProcessExitReason"] = gpuProcessExitReason.rawValue }
        if let gpuProcessExitDeltaMs { value["gpuProcessExitDeltaMs"] = gpuProcessExitDeltaMs }
        if networkProcessExited == true { value["networkProcessExited"] = true }
        if invalidMessage == true { value["invalidMessage"] = true }
        if let rbsInvalidationReason { value["rbsInvalidationReason"] = rbsInvalidationReason }
        if let webContentExitDomain { value["webContentExitDomain"] = webContentExitDomain }
        if let webContentExitCode { value["webContentExitCode"] = webContentExitCode }
        if let webContentFootprintMb { value["webContentFootprintMb"] = webContentFootprintMb }
        if let webContentJsHeapMb { value["webContentJsHeapMb"] = webContentJsHeapMb }
        if let webContentFootprintAgeMs { value["webContentFootprintAgeMs"] = webContentFootprintAgeMs }
        if let webContentMemory {
            value["webContentMemory"] = [
                "omittedCount": webContentMemory.omittedCount,
                "readings": webContentMemory.readings.map { ["ageMs": $0.ageMs, "source": $0.source.rawValue, "metrics": $0.metrics] }
            ]
        }
        if let preExitResources {
            func samples(_ rows: [MindRoomPreExitResources.Sample]) -> [[String: Any]] {
                rows.map { ["ageMs": $0.ageMs, "reason": $0.reason.rawValue, "gauges": $0.gauges] }
            }
            var resources: [String: Any] = [
                "samples": samples(preExitResources.samples),
                "hostPressure": preExitResources.hostPressure.map { ["ageMs": $0.ageMs, "level": $0.level.rawValue] }
            ]
            if let checkpoints = preExitResources.checkpoints { resources["checkpoints"] = samples(checkpoints) }
            if let milestones = preExitResources.milestones {
                resources["milestones"] = milestones.map { step -> [String: Any] in
                    var row: [String: Any] = ["ageMs": step.ageMs, "phase": step.phase.rawValue, "open": step.open]
                    if let count = step.count { row["count"] = count }
                    return row
                }
            }
            value["preExitResources"] = resources
        }
        return value
    }
}
