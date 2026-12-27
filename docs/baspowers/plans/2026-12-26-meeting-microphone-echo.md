# Meeting microphone echo implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with the skill named in **Execution**.
> Steps use checkbox (`- [ ]`) syntax.

**Execution:** `baspowers:subagent-driven-development`, because consent crosses native and browser lifecycles.

**Goal:** Keep remote words out of the local track while retaining local speech during overlap.

**Architecture:** Swift owns microphone selection, app-only remote capture and segmentation.
A dedicated Electron capture document supplies processed microphone frames when the route needs cancellation.

**Tech Stack:** Electron 45.6.0, Chromium 156, TypeScript, CoreAudio, Swift and AVFoundation.

**Spec:** [Measured design](../specs/2026-12-26-meeting-microphone-echo-design.md)

## Global constraints

- No new DSP dependency, Apple voice-processing unit, device probe, user setting or change to the transcription payload.
- Preserve the macOS 14.2 floor, both architectures, strict signing and warnings-as-errors on SDKs 15.4 and 27.3.
- Implement now with device-free automated checks, then check the native baseline and calibrated room controls in the spec before merge.
- Do not count a silent near source, a second player on the same Mac or a synthetic mix as proof of physical double-talk.

## Review focus

- A Bluetooth device appears with the same display label while the selected USB input disappears.
- A headphone plug changes the data source without changing the output ID.
- Chromium accepts the constraints but returns `true` rather than `all`.
- A capture page reloads or a helper restarts while old frames are in transit.
- Stop occurs during the last spoken word or while the processor is stalled.

## Task 1: Pin microphone and output decisions

- [ ] In `electron/native/meeting_bleed_test.swift` and `meeting_helper_test.swift`, test that changing a jack invalidates evidence, a process override defeats the default, and isolated output preserves exact PCM.
- [ ] In `electron/main/meetingCapture.test.ts`, reject empty labels, aliases, duplicate and stale inventories, changed transport and any implicit Bluetooth open before acquisition.
- [ ] Run `bash scripts/build-meeting-helper.sh --test-headless` and `npx vitest run electron/main/meetingCapture.test.ts` and confirm the new cases fail for missing route decisions.
- [ ] In `meeting_audio.swift` and `meeting_session.swift`, derive the producer decision from the approved pin, scoped output and measured coupling, not the transport alone.
- [ ] Pass `MeetingAudio.id` and current binding evidence privately through `meeting_wire.swift` and `meetingCaptureWire.ts`, never through chat IPC.
- [ ] Verify both suites pass and commit the route contract.

## Task 2: Capture the selected microphone privately

- [ ] Add negative cases to `electron/main/security.test.ts` and `meetingCapture.test.ts` for foreign frames, stale requests, downgraded settings, a late open after cancellation and renderer loss.
- [ ] Run `npx vitest run electron/main/{security,meetingCapture}.test.ts` and confirm the missing host fails these cases.
- [ ] Make `meetingOwner.ts` own a lazy `meetingChromiumMic.ts` host with a sandboxed document, dedicated preload and a media-only permission check for that exact document in `security.ts`.
- [ ] Register the document in `bundleProtocol.ts` and `electron/build.mjs`, with no navigation, other capture grants or access from the chat renderer.
- [ ] Acquire only the verified exact browser ID using the spec constraints, inspect settings, and close the track before returning to native capture on failure.
- [ ] Use `MediaStreamTrackProcessor` to read and close `AudioData` frames, pairing page-relative capture time with a monotonic clock calibration rather than delivery time.
- [ ] Confirm the focused tests pass, check temporary playback-reference disclosure in `electron/builder.config.cjs` and `meeting_panel.swift`, and commit the private capture path.

## Task 3: Deliver audio and close the route

- [ ] Extend the helper and manager tests with fragmented records, invalid lengths, backpressure, a stale route ID, a missing timestamp, a final partial frame, a stalled producer and discard on sleep or pause.
- [ ] Confirm the transport and close tests fail before adding the new producer.
- [ ] In `meetingCapture.ts`, reserve a separate bounded PCM pipe on helper fd 3 and keep the existing 65,536-byte command protocol for control only.
- [ ] In `electron/native/meeting_mic_pipe.swift`, validate generation, capture timestamp, rate, frame count and mono Float32 samples before enqueueing in `MeetingAudioInbox`.
- [ ] Register the Swift input in both `scripts/build-meeting-helper.sh` and `electron/build.mjs`.
- [ ] In `meeting_helper.swift` and `meeting_audio.swift`, revoke stale generations, keep the native-only standalone path, and preserve remote-first draining, converter tails, meter order and immediate Stop feedback.
- [ ] Bound the Stop wait using measured delivery latency and reject samples after the native cutoff, including a packet crossing it.
- [ ] Verify the helper and manager suites pass with and without the external producer and commit the integration.

## Task 4: Verify from the packaged app

- [ ] Exercise the actual consent, selection, Stop, recovery and route-switch flows on macOS and compare the same acoustic controls against the baseline.
- [ ] Check unrelated playback stays out of the remote track and neither Bluetooth quality nor isolated local PCM changes.
- [ ] Run both SDK test builds, `bash scripts/build-meeting-helper.sh`, universal signing verification and a stale-input rebuild after touching the new Swift file in a disposable copy.
- [ ] Run Vitest, `just strict`, `just lint` and `just e2e-desktop` where device-free, and review the complete branch.
- [ ] Run desktop browser and packaged acoustic checks separately before merge.
