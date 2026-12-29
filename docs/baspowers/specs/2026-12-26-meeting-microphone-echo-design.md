# Keep loudspeaker playback out of the local meeting track

Use the Chromium audio processor already bundled with the desktop app for the microphone on acoustically coupled routes.
Keep the Swift process tap as the only source of remote meeting audio.
This is a design decision, not a claim that the current app uses Chromium for external meetings.

## Why change the microphone path?

At `b436e0c788`, the native gate could discard a frame only when a single delayed copy of the remote track explained almost all of it.
It could not remove just the remote speaker from a mixture.
At `d0e024bca5`, the microphone uses a direct HAL callback instead of an audio engine, but the gate still requires the built-in speaker data source and the same 4,000-sample lag bound at 16 kHz.
Filtering for speech after capture cannot distinguish speech in the room from speech played through the speakers.

- In a room with a USB microphone, the earlier helper emitted 2.36 seconds of local stretches during 2.44 seconds of remote-only laptop playback and 2.44 seconds during 2.42 seconds of display playback.
  These durations include framing and preroll, not counts of recognized words.
  The built-in path never locked and the display path was ineligible.
  Median drain time was 0.94 ms and 0.34 ms respectively, so faster draining alone does not explain or fix either case.
  These measurements predate the HAL input change and do not establish current input timing.
- In a synthetic input test, a clean delayed copy was suppressed at 250 ms but produced 4.10 seconds of voiced local output one sample later.
  Multiple reflections produced 4.22 seconds, and a double-talk test retained the exact mixture but recovered only one of four local keywords.
  Widening the lag search would not separate the voices.
- An offline standalone canceller removed synthetic echo but reduced a near-only control from four recognized keywords to two.
  In a separate physical display-speaker test, Chromium with exact `all` reduced remote keywords on the microphone from four to zero.
  The independent local source was undetectable even with cancellation off, so this is evidence for remote suppression only.

## Ownership

The native session owns consent, the pinned microphone, playback-route evidence and the lifetime of each `MeetingAudio.id`.
Never acquire a default or probe stream to reveal device labels.
A display name alone is not device identity, and a truncated or numbered menu label is not a capture key.
Only open an exact, unambiguous non-Bluetooth input after validating the current native selection against the browser inventory.
If binding cannot be proved, use the existing native path for that approved input or return to the existing repair flow if it disappeared.
Keep Bluetooth microphone approval in Swift and never switch a headset into duplex mode to test a route.

Use a dedicated sandboxed capture document owned by Electron main, not the chat renderer.
Request `deviceId: { exact: id }`, `echoCancellation: { ideal: 'all' }` and `autoGainControl: false`.
Check the effective settings before accepting samples because `true` is not confirmation of `all`.
Chromium may use other playback locally as an echo reference, but no reference stream is exported, stored or sent to transcription.
Describe that distinction in capture permission copy.

For confirmed laptop or display speakers, start cancellation with capture.
For ambiguous display, USB, analog and wireless outputs, distinguish real acoustic coupling from isolation rather than treating a connector as a speaker or a headphone.
Observe the existing native microphone and selected-app samples in memory for coupling evidence without changing the microphone samples.
Use the selected app's actual output, not just the system default, and invalidate old evidence on route changes including a jack change on the same device.
An isolated route must preserve the original local samples.
A fallback that bypasses a real speaker route is a coverage gap, not a successful test.

## Audio and lifecycle

Keep the existing remote signal and permission checks independent of the microphone processor.
Feed one microphone producer at a time into the native conversion and speech pipeline.
Keep HAL capture while Chromium verifies the approved input and delivers its first usable frame.
Carry the native speech gate across a successful cutover and trim Chromium frames against the last native capture time to avoid duplicate samples.
Keep control commands independent of bounded, generation-tagged PCM delivery so a slow consumer cannot delay Stop or overflow command stdin.
A gap is a discontinuity, not permission to join unrelated samples or retain a stale reference.

Chromium 156 exposes page-relative `AudioData.timestamp` by default, not raw Mach ticks.
Calibrate page time against the continuous monotonic clock, then project onto the awake native audio clock.
Detect gaps using adjacent capture timestamps and correct projected sample time gradually so device clock drift does not cut speech.
Use that continuity decision for browser microphone speech while keeping its capture timestamps aligned with the remote track.
After an output-only change, wait for browser release before reopening the same approved input in HAL, and carry pending speech only across contiguous capture timestamps.
Do not stamp microphone audio with IPC arrival time.

Revoke the producer on pause, repair, sleep, owner loss and shutdown, rejecting both late opens and late frames.
On a flushing Stop, seal the remote input and show stopping feedback immediately.
Accept only already-captured microphone samples through the cutoff, accounting for clock uncertainty and bounding the wait using observed delivery latency.
Drain the remote converter including its tail before finishing the microphone.
On a preserving route rebuild or an output change, keep queued microphone samples through the cutoff only if the old binding is still valid, without waiting for more samples.
An unsolicited browser failure does not prove the old binding, so discard queued microphone samples that have not already been admitted.
Preserve the valid remote tail during microphone-only repair.
Discarding closes must not flush speech.

## Evidence required

Implement the production path and run device-free automated checks first.
Before merge, measure a current native baseline with an independent, detectable local source in the room, including overlap and isolated headphones.
Use invented speech and count local and remote keywords separately in near-only, far-only and simultaneous speech windows.
A failed near-only control or absent simultaneous signal invalidates the overlap comparison.
Compare matched routes before and after, including laptop, external speakers, headphones and mid-call changes, and record duplicate duration, lost words, timestamp validity, CPU and drain time.
Verify the packaged app's permissions, route stability with both taps active, Stop tail, microphone release and unchanged remote track separately from offline tests.
