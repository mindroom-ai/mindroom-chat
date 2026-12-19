# OpenAI live screen viewing in Chat

This is the Mac client half of the [agreed native screen video design](https://github.com/mindroom-ai/mindroom/blob/4f57241c29ddd2b2e8864707187f5247bc37ae77/docs/dev/2026-12-18-live-screen-video-design.md).

- Keep still assistance as the existing share path and offer a distinct physical confirmation for OpenAI live viewing of a window, with no setting or automatic resumption.
- Carry the native choice through the helper pipe and desktop bridge, leaving the capture source and paired control identity unchanged.
- Keep the live publication blank until the pinned agent device sends an Olm readiness reply for that share, then show sharing only after a fresh sample and the separate acknowledgement.
- Bind startup to one deadline and revoke on Stop, protection, or loss of the current call or publication, without stopping the conversation or implying that Stop erases its prior visual context.
- Verify synthetic native and bridge fixtures, exact Olm fields, and call flows for stale or untrusted replies, a missing acknowledgement, and a new share after revocation.
