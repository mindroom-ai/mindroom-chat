# Thread opening boundary implementation plan

> **For agentic workers:** Implement this plan task by task with the skill named in **Execution**.
> Steps use checkbox syntax.

**Execution:** `baspowers:subagent-driven-development` for the single change spanning history, receipts and the viewport.

**Goal:** Open a thread at its first unread message even if the first live sync is still waiting for activity.

**Architecture:** The thread session reports a usable opening window, and only thread opening and send deduplication consult successful local acknowledgements that saved sync may not contain yet.
The viewport consumes one decision without waiting for a global network signal.

**Tech stack:** React, TypeScript, matrix-js-sdk, Vitest and Playwright with Tuwunel.

**Spec:** [Thread opening boundary](../specs/2026-12-17-thread-opening-boundary-design.md)

## Global constraints

Keep the 1,500 ms terminal reveal, the existing scroll owner and unchanged thread list and navigation policies.
Do not add polling, another timeout, unbounded storage, a new network request or a second scroll controller.

## Review focus

- Idle sync cannot hold an otherwise usable opening at Latest.
- A successful Jump must survive stale saved sync, but a failed send must not count after reload.
- A receipt must stay in its account, room and scope, even across logout or a late response.
- Cached previews and unresolved receipt targets cannot establish an unread boundary by themselves.
- An empty viewport at the cutoff must retain normal Latest placement for the first page, not resume unread selection.

## Task 1: Make opening independent of the next sync response

**Files:** `src/app/threads/open/{useThreadSession,threadSessionTypes}.ts`, `src/app/timeline/{ThreadTimeline.tsx,threadOpeningUnread.ts}`, `src/app/matrix/receiptReadTs.ts`, `src/app/notifications/readReceipts.ts` and the account cleanup path in `src/app/account/lifecycle/sessionCleanup.ts`.
Keep bounded acknowledgement persistence beside the other Matrix receipt helpers, separate from unacknowledged event facts.

**Interfaces:** Expose opening readiness in `ThreadSessionSnapshot.open` independently of `settled` and leave existing callers of `settled` alone.
Use the existing `exactThreadReceiptState` and `getMainTimelineReadTs` entry points without changing their default read state.

- [ ] In `e2e/threads/unread-thread-open-landing.spec.ts`, hold the next live sync across an opening with real history and check `firstShown: true`, `newestShown: false` and a visible divider before releasing sync.
- [ ] Cover immediate reload after Jump with stale replay, checking `newestShown: true`, `dividerTop: null` and no duplicate receipt.
- [ ] In the receipt and session tests beside their subjects, distinguish success from rejection, stale responses after cleanup, scope isolation, a delayed page and a preview that is not yet connected.
- [ ] Run the new tests against the old implementation and confirm that the failures demonstrate missing evidence rather than a broken fixture.
- [ ] Record exact accepted receipt positions only after successful sends and combine them monotonically with existing receipt evidence, preserving finishing-edit ties and account cleanup.
- [ ] Derive the opening window from the current session generation, connected tail and available history evidence, without treating the root-ready notification as completion.
- [ ] Replace the global sync gate with this contract and preserve Latest placement if the terminal reveal precedes the first page.
- [ ] Run `npx vitest run src/app/threads/open src/app/notifications src/app/matrix/receiptReadTs.test.ts src/app/timeline/useThreadOpeningReveal.test.tsx` and the relevant account cleanup and receipt helper tests.
- [ ] Run `npx playwright test e2e/threads/unread-thread-open-landing.spec.ts e2e/threads/long-thread-first-paint.spec.ts e2e/threads/thread-staged-history-and-follow.spec.ts e2e/threads/thread-unread-pane-handoff.spec.ts --workers=1 --retries=0` and require no failed journeys.
- [ ] Verify strict types, application types, lint and formatting before handing the committed change to independent review.
