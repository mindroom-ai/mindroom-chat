# Thread Peek Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with the skill named in **Execution**. Steps use checkbox (`- [ ]`) syntax.

**Execution:** baspowers:subagent-driven-development. One integrated feature with one end-to-end review boundary.

**Goal:** Read the latest reply behind an inline thread link without leaving the source message.

**Architecture:** Reuse the delegated `MessageLinkCards` lifetime. Mount one target-scoped `ThreadPeek` using SDK thread data and the same reply renderer as the timeline.

**Tech Stack:** React, matrix-js-sdk, vanilla-extract, Vitest, Playwright.

**Spec:** [Thread Peek](../specs/2026-12-13-thread-peek-design.md)

## Global Constraints

Chat only. No new dependencies, message protocol, stream state, timeline or per-link listeners. Preserve existing plugin, navigation, agent trust and tool visibility behavior. Use localized copy and Quiet Glass primitives.

## Review Focus

- Two identical labels must select different targets and drop stale subscriptions.
- A summary-only reply must survive a later title notice.
- Edits and completion must update an open card even without another ephemeral frame.
- A different room must supply its own trust, renderers and visibility settings.
- Hovering must not acknowledge a message or expose response controls.

---

### Task 1: Preview a linked thread's latest reply

**Files:** `src/app/room/MessageLinkCards.tsx`, `src/app/room/ThreadPeek.{tsx,css.ts}` and adjacent tests. Use `src/app/messages/html/react-custom-html-parser.tsx` for link ownership if needed. Share rendering through `src/app/timeline/message-rendering/LiveReplyMessageContent.tsx` and existing message content helpers.

- [ ] Add regression tests for named and automatic links, moving between targets, keyboard entry and dismissal, ordinary clicks and plugin isolation. Cover a summary-only thread, title notice, replacement, live frame, completion and cross-room visibility. Assert passive behavior, including no response controls.
- [ ] Run `just test src/app/room/MessageLinkCards src/app/room/ThreadPeek` and confirm the new expectations fail before wiring.
- [ ] Extend the host's target resolution and reuse its portal, dismissal and focus handling. Resolve the target room and thread only while visible. Read the latest meaningful reply through the existing thread refresh and summary helpers.
- [ ] Mount the shared reply renderer with target room context and passive options. Keep local tool disclosures usable. Style the bounded card and link to the destination without changing the source click path.
- [ ] Rerun the focused tests plus `just test src/app/messages/live/useLiveReplyContent src/app/timeline/message-rendering/LiveReplyMessageContent`. Verify the original link cards, live and final replies, and cleanup all pass. Commit the feature with its tests.
- [ ] Compare base and head in Playwright with a table of same-label links. Check light, dark, narrow, hover to card, ordinary navigation, live updates and finished work. Run type, lint, test and production build gates before delivery.
