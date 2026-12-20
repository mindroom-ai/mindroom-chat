# iOS private call visuals implementation plan

> **For agentic workers:** Implement the tasks in the assigned repository with the skill in **Execution**.

**Execution:** baspowers:subagent-driven-development, with separate client and backend verification because both enforce admission.

**Goal:** Show GPT-Live a selected camera, just MindRoom or the whole iOS screen during a private call.

**Architecture:** Keep the original MatrixRTC pair and microphone.
Only a per-grant screen sender can join them on the SFU.

**Tech stack:** Capacitor, Swift, ReplayKit, LiveKit, React, MatrixRTC and Python.

**Spec:** [iOS agent visuals](../specs/2026-12-19-ios-agent-visuals-design.md)

## Global constraints

Use the exact v2 fields, key derivation, identity and publication name from the spec.
Do not add a Matrix member, control capability, dependency, persistent grant or automatic restart.

## Review focus

- A same-user device is not an approved publisher.
- A stale picker result or late Ready must not enable another session.
- A stationary screen must not silently become a stale view.
- App-only capture must not follow the caller into another app.
- Revoking video must not admit or interrupt another microphone.

## Task 1: Backend acceptance and revocation

- [ ] In `tests/test_matrix_rtc_screen_share.py` and `tests/test_matrix_rtc_screen_call.py`, pin both sources, the exact Ack tuple, Stop-before-Start, encrypted and plain key shapes and rejected non-v2 input.
- [ ] In `tests/test_matrix_rtc_screen_track.py` and `tests/test_matrix_rtc_live_voice_agent.py`, require the exact parent and derived publisher with only the approved screen track, continued parent speech and revocation on drift.
- [ ] Run `uv run pytest tests/test_matrix_rtc_screen*.py tests/test_matrix_rtc_live_voice_agent.py` and confirm the missing capability and binding fail.
- [ ] Implement strict parsing in `src/mindroom/matrix_rtc/screen_share.py`, advertise support in `events.py` and derive the ephemeral sender key from the active caller frame key only for the bound media session.
- [ ] Keep `call_manager.py` and `audio_process.py` bound to the parent while `audio_child.py`, `live_voice_agent.py` and `screen_track.py` enforce the additional media identity, key and SID.
- [ ] Run the MatrixRTC tests and commit passing backend changes.

## Task 2: Native capture and consent

- [ ] Exercise pending cancellation, delayed approval, loss of authorization and source-specific visibility before implementing the native session.
- [ ] Extend `ios/App/App/MindRoomScreenSharePlugin.swift` and `src/app/calls/nativeScreenShare.ts` with grant-scoped start, Ready, heartbeat, stop and lifecycle events separate from human publication.
- [ ] Use LiveKit's existing broadcast receiver for the device and only in-app frames for MindRoom.
- [ ] Verify the gate with generated frames, including a stationary scene and rotation, then build the iOS target and commit.

## Task 3: Call lifecycle and controls

- [ ] Replace the exclusion test in `src/app/calls/CallPanel.window.test.tsx` with tests for the gated choices, explicit disclosure, cancellation and Stop.
- [ ] Exercise `RoomCall` with an approved native sender, a second unapproved participant, wrong Ready, hidden app, system Stop, camera flip and a subsequent fresh grant.
- [ ] Run `just test src/app/calls` and confirm the missing paths fail.
- [ ] In `callMemberships.ts`, `callKeyProvider.ts`, `agentShareBinding.ts`, `CopilotShare.ts` and `RoomCall.ts`, extend the existing verified live grant without routing through the human companion.
- [ ] Reuse the call controls, notice and minimized status in `CallPanel.tsx`, `AgentVisualShare.tsx` and `useVisualShareStatus.ts`, with all locale overlays.
- [ ] Run `just check`, verify narrow and wide layouts in light and dark, then commit the client.

## Task 4: Combined proof

- [ ] With fresh test users and generated input, check a private call through Ready, live video, Stop, then a new source.
- [ ] Verify the exact receiver sees no unauthorized media and the original microphone continues after Stop.
- [ ] Record which steps used real iOS hardware, a simulator or an injected source.
