# Show a private live agent the iOS camera, MindRoom or the whole screen

## User journey

During a private GPT-Live call, the caller can explicitly show the front or rear camera, just MindRoom, or the entire device.
Only one source can be active, and no source gives the agent control.
Camera and app sharing end when MindRoom backgrounds.
Whole-screen sharing needs Apple's broadcast confirmation and can continue while the caller talks in other apps.
Warn that OpenAI can see other apps and notifications and disclose plain call media before starting.
Keep Stop available in expanded and minimized calls, and honor the system broadcast stop even without a visible web view.
A new share always needs a new decision.

## Ownership

Keep the current two MatrixRTC memberships, verified agent device, audio call and camera publication.
Do not move voice into Swift or rely on a hidden WebKit canvas to encode the phone screen.
Reuse the native publish-only LiveKit approach for both screen choices, but not the human call's additional Matrix membership or audience-wide key delivery.
Use foreground app-only capture for MindRoom and the existing ReplayKit broadcast extension for the device, with no app audio or broadcast microphone.
The extra SFU connection is a video sender for this one grant, never a caller, subscriber, recipient of call keys or source of speech.

## Authenticated binding

Require the agent's `io.mindroom.native_video` and `io.mindroom.native_ios_screen` hints, then verify the current signed device and the existing private room and media binding.
Extend the authenticated v2 live-video tuple with `source: ios_app` or `source: ios_screen` on Start, Stop, Ready and Ack.
Use a fresh canonical UUIDv4 share ID and derive the only additional SFU identity as `<caller user ID>:<caller device ID>-ios-<share ID>`.
Bind the exact LiveKit video SID, screen-share source and name `mindroom.screen.v1:<share ID>` to that consent.
Only encrypted iOS Start includes `parent_key_index`, the current caller MatrixRTC key index as an integer from 0 through 255.
Do not send any key in consent, replies or Stop, since sync can retain decrypted events.
Derive a 32-byte sender key with standard HKDF-SHA256 using the current raw caller frame key, the canonical share ID as UTF-8 salt and `io.mindroom.ios-screen.v1` as UTF-8 info.
Install it only for the exact ephemeral publisher at LiveKit GCM index zero.
Require the caller key to stay exclusive to the verified agent, retain the existing resend restrictions after Stop and revoke on key change even if the index is reused.
Keep key material out of logs, persisted state and replay records.
Plain calls still require authenticated Olm consent and explicit `media_e2ee: false`.
Reject unrelated participants, memberships, tracks, media modes or device changes and keep existing camera, desktop and human sharing contracts unchanged.

## Lifetime

The native sender may announce a publication but must withhold real pixels until the verified Ready for its grant.
Only a matching first-sample Ack makes the UI live.
Limit track subscription to the pinned agent and allow no fallback to another source or audience.
Scope stop, pending work, system callbacks and fresh authorization heartbeats to the grant.
When authorization expires, capture stops, the audience changes, the call ends or connectivity is lost, stop sending locally and revoke the grant without waiting for a network round trip.
Never resume automatically after a reconnect or restart.

## Verification

Exercise consent ordering, wrong peers, extra media, stale grants, media encryption, camera flip, app background, whole-device continuation and system Stop.
Use generated inputs on disposable calls and check that voice continues after visual sharing ends.
Separate simulator and synthetic evidence from physical camera, ReplayKit approval, real background delivery and physical device resource limits.
