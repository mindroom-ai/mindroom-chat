# Keep the current thread on the side

## What should feel different

Someone reading a thread in Full wants to keep it in view while working through other conversations. They should not have to go back, find its card again or change how threads open. There is one main destination, the one in the address bar, and at most one kept thread. Which one has keyboard focus does not determine which one the next card replaces.

- On desktop, drag the open thread's header to the existing end-edge target, use its split button, or choose **Keep on the side** from its menu. The same conversation moves to the side and the overview returns to its previous place, search and filters. Direct entry without an overview goes back to the room as usual.
- In a room, All Threads or a Space's All Threads, use the existing card menu, mouse drag, modifier-click or focused-card shortcut to open a second column without leaving the list. Opening a different card normally changes only the main conversation. Back returns to the overview, even after a reply on the side.
- **Swap sides** exchanges two open threads. **Expand** promotes the side thread to the main reading area and releases the side. **Close** releases it without navigating. Opening the kept card normally also promotes it, never duplicates it. Opening another card explicitly in the second column replaces that column. Do not offer Keep over a second thread when Swap is the meaningful action.
- Full remains Full even when a large display could show three columns. Only an explicit Beside preference and enough remaining space can show room messages and both threads. Moving between slots does not change the preference. Two threads is the limit, not a configurable grid.
- On a narrow desktop, keep a named way to reach the side thread and a way to close it instead of crushing either conversation. Activating it swaps with an open thread or promotes it from a list. Restore the two panes when space returns. Phones have one conversation, no side actions, drag target or tab.

## Ownership and lifetime

Use the existing `SecondThreadContext` capability and the same `SecondThreadPanel` and `SecondThreadDropZone` in eligible surfaces. `Room` still owns arbitration with other room panels. Compose a small overview host at the shell boundary around the two existing list pages, inside their navigation, not around the whole app. A single shell-wide panel would also wrap page navigation, fight other room panels and need to know when a parked phone layer is active. A separate implementation in each list would make basic behavior diverge again. No page rewrite or new navigation stack.

One selection is visible in the current browsing context. A normal room retains its existing per-account, per-room memory. A thread opened from an overview inherits that overview's selection, not an unrelated preference for its source room. Global and Space overviews have distinct identities; use a canonical Space ID, not an alias or a search string. Scope selection to the signed-in account and its live session. Preserve the existing stored room records. Store only validated identities for reload, never focus, drafts, room objects or a handoff in progress. Include any new storage key in sign-out cleanup. An unavailable storage backend must not break a live move.

Reuse the existing exit target, session check, history index and navigation helpers for Keep and for replacing the main route on Swap. Do not synthesize a new Back entry for an exchange. Respect existing overview eligibility including Space boundaries and special outside-Space views. During a move, never mount a second copy of the same conversation or let a transient equality erase the new selection. A normal open of the same thread clears the side. Panel requests still go through the existing one-panel rule. Opening another room panel retains its existing semantics; a hidden or exiting thread cannot read, announce, take keystrokes or accept files.

## Conversations, not columns

Identify a thread by its actual room and confirmed root. Validate at the action boundary as well as when showing controls. Do not trust drag payloads, offer local echoes or fork drafts, or enable side actions in a passive preview. Only a valid main header may initiate Keep. Starting on an action, link, editable title or selected text must not turn into a thread drag. Use existing mouse-only drag behavior, cancellation and target arming.

Resolve the joined source room reactively. A temporary missing room during initial sync is not a leave. A confirmed leave, invalidated source or load failure cannot leave an active composer behind. Scope the side's providers, direct-room state, commands, timeline, sends, read receipts and announcements to that room. Show its name when the list covers several rooms or the two room identities differ. The cross-room fork `sourceRoom` prop is not a way to render an ordinary thread. Escape in the side reads only that visible conversation. Only explicit opens move focus into it; closing hands focus back if it owned focus.

Keep independent text, reply targets, staged files and reading positions through Keep, Swap, Expand, overview navigation and desktop resizing. Prefer reusing an existing draft owner. Where a view must remount, use a bounded handoff for the active conversations, not a new permanent message cache. Keep per-mount visibility and plugin draft isolation. A thread being read above the bottom resumes at its event and relative offset, not at the same absolute pixel in a different width. A reader following latest stays at latest. Explicit links and new user input take precedence. Do not mark unseen replies read during restoration. Do not retain files or preview URLs past their intended lifetime or across accounts. Browser reload restores the selection, not binary uploads.

## Presentation and checks

Use the existing banner, Quiet Glass actions, focus treatment, translated accessible labels and menu groups. Reuse the stored panel width, conversation minima and real row gap for sizing, with logical edges and reduced motion. Do not change the All Threads composer, unrelated card commands, general return-focus behavior or phone page staging.

Exercise a real room and two rooms in both kinds of overview, including a scrolled thread with a pending reply and file. Check sends and Escape in the actual destination, Back, reload, the narrow return control, denial on phones, cancellation and competing room panels. Compare before and after in light and dark using fabricated content.
