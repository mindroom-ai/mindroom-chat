# Sidebar Navigation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: implement this plan task-by-task with the skill named in **Execution**. Steps use checkbox (`- [ ]`) syntax.

**Execution:** baspowers:subagent-driven-development, with one integrated branch and whole-diff review because every slice touches navigation.

**Goal:** Separate browsing from monitoring without losing room management.

**Architecture:** Keep Home and Space as composition owners. Reuse the real room sections, palette, existing thread selector and resize shell. Separate shortcut visibility from the complete ordered space set.

**Tech Stack:** React, TypeScript, Jotai, matrix-js-sdk, vanilla-extract, Vitest and Playwright.

**Spec:** `docs/baspowers/specs/2026-12-11-sidebar-navigation-design.md`

## Global Constraints

- No new external dependencies, routes for tabs, duplicate thread index or destructive preference migrations.
- Use shared theme, logical sides, account-scoped storage, keyboard controls and translated labels in all locale overlays.
- Run each new assertion red before implementing it. Run affected Vitest files green and commit each slice. Keep one PR.

## Review Focus

- Unpinned or nested rooms remain discoverable and counted without double-counting multi-parent rooms.
- A drag across sections in a scrolled tree cannot be mistaken for a click or hit the dock.
- A palette jump reveals a contact outside an active query, including custom-named agents.
- A thread outside the current space is counted before display limits, including after status changes.
- Phone, reload, zoom and keyboard users can recover list space and switch scopes.

### Task 1: Space shortcuts and focus

- [ ] In `src/app/navigation/sidebarSpaces.test.ts` and `src/app/sidebar/space/SpaceRoomSection.test.tsx` cover removing a rail shortcut without removing the space from Home, folder persistence, label navigation versus folding. Run `just test src/app/navigation/sidebarSpaces src/app/sidebar/space`.
- [ ] Separate ordered discovery from the pinned projection in `src/app/navigation/sidebarSpaces.ts`. Route `src/app/sidebar/rail/SpaceTabs.tsx` and pin actions through that projection; keep Home, switcher, unread aggregation and scope groups complete. Retain saved entries, including folders, and make unsaved shortcuts opt-in.
- [ ] Use the same space-opening behavior from `src/app/sidebar/space/SpaceSectionHeader.tsx` as the rail. Keep disclosure, menu and add controls separate; in `Space.tsx` expose parent/Home and scoped All threads. Verify phone drawer navigation and desktop last destination. Rerun tests and commit.

### Task 2: Home browsing and moves

- [ ] Extend `src/app/sidebar/home/Home.test.ts` and `HomeDirectAndAgentSections.test.tsx` for independent queries over full lists, hidden selection recovery, inactive tabs and scoped shortcuts. Run `just test src/app/sidebar/home`.
- [ ] Compose Home tabs in `src/app/sidebar/home/Home.tsx` around existing sections. Share a filter across people lists in `HomeDirectAndAgentSections.tsx`. Keep `useHomeRoomSections.ts` as owner of membership and ordering. Group roots for persisted folds without splitting `SortableRoomGroup`; retain empty targets, sort, create/join, mark-read and room actions. Align focused space sections with the same controls.
- [ ] Update `e2e/sidebar/home-direct-agents.spec.ts`, `e2e/sidebar/home-space-sections.spec.ts` and `e2e/spaces/subspace-sections.spec.ts`. Drag an unspaced room into an empty space, between spaces and out, reject read-only drops, verify after reload, test keyboard and phone. Keep existing behavioral assertions. Run affected Vitest and Playwright specs and commit.

### Task 3: Shared monitor and recents

- [ ] In `src/app/sidebar/threads/threadNavCategoryUtils.test.ts` and `ThreadNavCategory.test.ts` exercise nested scope, outside counts beyond the cap, involvement, group parity and changing status. Cover resizing, collapse and account isolation. Run `just test src/app/sidebar/threads`.
- [ ] In `ThreadNavCategory.tsx` and `threadNavCategoryUtils.ts` derive one visible global set with existing overlays, partition by space before limiting, and expose outside matches. Reuse `RecentlyOpenedNavCategory.tsx` panel mechanics in a shared bottom dock for Home and Space. Retain flat and grouped controls, thread actions and independent scroll. Do not create a second All threads controller.
- [ ] Keep `src/app/command-palette/CommandPaletteSearchField.tsx` as the only global search opener. Test and preserve previous recent-room/thread access in `src/app/command-palette/commandPaletteItems.ts` and its existing tests, including encrypted and unindexed cases. Verify other consumers of the existing footer. Run `just test src/app/sidebar src/app/command-palette` and commit.

### Task 4: Integration

- [ ] Update dependent navigation, shortcut, tour, preference and end-to-end fixtures for the new interaction paths without weakening coverage. Run focused smoke flows on real disposable accounts with desktop, short-height, RTL and phone layouts. Verify drag targets while dock is resized.
- [ ] Run `just strict`, `just typecheck`, `just lint`, `just test`, Vite build and relevant Playwright specs. Review the whole diff for duplicate owners. Record before and after evidence at the tested revision.
