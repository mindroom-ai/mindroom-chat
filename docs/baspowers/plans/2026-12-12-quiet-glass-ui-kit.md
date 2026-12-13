# Quiet Glass UI Pattern Kit & Native Consistency Implementation Plan

**Goal:** Deliver Phase 1 of the shared Quiet Glass UI kit in `mindroom-chat`: hardened nested-popover dialog/sheet layering, compact kit primitives in `src/app/ui/kit/`, Client SDK v81 exports, native + plugin ESLint guardrails, 3 native dialog migrations + example-plugin migration, `docs/design/components.md`, and an interactive fixture gallery with persistent Playwright interaction tests and PR screenshots.

**Architecture:** Compose every primitive on MindRoom Chat's existing Quiet Glass stack (`folds` + Vanilla Extract + `GlassPrimitives` + `DialogChrome` + `ModalLayer` + `BottomSheet` + `PopOut` + `ScrollableMenu` + `useLiveAnchor`). Keep `src/app/ui/kit/` strictly in Layer 2 (no imports from `matrix`/`avatars`/`members`), avoid barrel files, and keep kit modules lazily loaded so initial JS/CSS bundle budgets stay green.

**Soft size target:** ~900-1,300 prod LOC across `src/app/ui/kit/` + overlay hardening + ESLint + migrations, with focused ~1:1 real-behavior unit tests (plus `docs/design/components.md` and `e2e/fixtures/quiet-glass-kit.*`).

---

### Task 1: Harden `ModalLayer` & `BottomSheet` for Nested Popovers and `FormSheet`

**Files:**
- Modify: `src/app/ui/ModalLayer.tsx`
- Create: `src/app/ui/ModalLayer.css.ts` (if needed for the tight wrapper)
- Modify: `src/app/ui/BottomSheet.tsx`
- Create/Modify: `src/app/ui/ModalLayer.test.tsx` (or extend existing tests)

**Steps:**
1. Update `ModalLayer.tsx`:
   - Import `PopOutContainerProvider` from `folds`, `stopPropagation` from `../lib/keyboard`, and `observeLayerHost` from `../lib/overlayFocus`.
   - Create a menu host `<div ref={setMenus} />` sibling to `{children}` inside a tight wrapper `div` (`display: 'inline-flex', maxWidth: '100%', maxHeight: '100%'`) inside `<FocusTrap>`, call `observeLayerHost(menus)` in `useEffect`, and wrap `{children}` with `<PopOutContainerProvider value={menus ?? undefined}>`.
   - Track `hadMenuOnPress` via capture-phase `pointerdown` / `mousedown` when `menusRef.current?.hasChildNodes()` is true (reset on `click` / microtask or short timer) so an outside click while a nested popover is open closes ONLY the popover and never dismisses `ModalLayer`.
   - Update `escapeDeactivates` to `(event) => !menusRef.current?.hasChildNodes() && stopPropagation(event) && dismiss()`.
   - Update `clickOutsideDeactivates` to `() => !menusRef.current?.hasChildNodes() && !hadMenuOnPressRef.current && dismiss()`.
2. Update `BottomSheet.tsx`:
   - Add optional `headerContent?: ReactNode`, `footer?: ReactNode`, and `busy?: boolean` props (preserving 100% backward compatibility).
   - Add the same `hadMenuOnPress` guard (plus `!busy`) around `useModalOverlay`'s `close` and `onKeyDown` Escape handling so clicking/tapping the backdrop while an inner picker is open closes ONLY the picker and never dismisses `BottomSheet`.
   - Render `headerContent` in place of `<Text size="H4">{title}</Text>` when provided (still setting `aria-label={title}` on `useDialog`), and render `footer` below `PageScroll` inside `Modal` (`flexShrink: 0`) when provided.
3. Add focused unit tests covering IME Escape, nested popover Escape, and nested popover backdrop-click protection on both `ModalLayer` and `BottomSheet`.

---

### Task 2: Build Core Kit Primitives (`src/app/ui/kit/`)

**Files:**
- Create: `src/app/ui/kit/PickerPopover.tsx`
- Create: `src/app/ui/kit/Picker.css.ts`
- Create: `src/app/ui/kit/Button.tsx`
- Create: `src/app/ui/kit/Fields.css.ts`
- Create: `src/app/ui/kit/TextField.tsx`
- Create: `src/app/ui/kit/TextAreaField.tsx`
- Create: `src/app/ui/kit/NativeSelect.tsx`
- Create: `src/app/ui/kit/Select.tsx`
- Create: `src/app/ui/kit/MultiSelect.tsx`
- Create: `src/app/ui/kit/MemberPicker.tsx`
- Create: `src/app/ui/kit/DateField.tsx`
- Create: `src/app/ui/kit/DateField.css.ts`
- Create: `src/app/ui/kit/InlineEditableText.tsx`
- Create: `src/app/ui/kit/InlineEditableText.css.ts`
- Create: `src/app/ui/kit/PropertyList.tsx`
- Create: `src/app/ui/kit/PropertyList.css.ts`
- Create: `src/app/ui/kit/FormSheet.tsx`
- Create: `src/app/ui/kit/FormSheet.css.ts`
- Create: co-located unit tests (`Fields.test.tsx`, `Select.test.tsx`, `MultiSelect.test.tsx`, `MemberPicker.test.tsx`, `DateField.test.tsx`, `InlineEditableText.test.tsx`, `FormSheet.test.tsx`)

**Key implementation requirements:**
1. **`PickerPopover.tsx`**:
   - Uses `useLiveAnchor` (`../useAnchoredCard`) with `contentRef` and closes via `onClose` if the trigger unmounts/hides.
   - Uses `PopOut` (`../directional`) + `FocusTrap` (`escapeDeactivates: stopPropagation`, `clickOutsideDeactivates: true`, `initialFocus: false`, `fallbackFocus: () => contentRef.current ?? document.body`).
   - Renders `Menu` (`ScrollableMenu`) when `role="menu"` or `Surface` (`role="dialog"`) when `role="dialog"`, both with `tabIndex={-1}`.
   - Stops `Tab` event propagation on the popover element (`onKeyDown` when `event.key === 'Tab'`) so `react-aria` `FocusScope` inside `BottomSheet` never double-handles `Tab`.
2. **`Fields.css.ts`, `TextField.tsx`, `TextAreaField.tsx`, `NativeSelect.tsx`**:
   - Inset Quiet Glass control look matching `DialogChrome.css`'s `InsetField` (translucent `Background.Container`, subtle `Surface.ContainerLine` inset hairline, smooth focus ring in `Primary.Main`, `Critical.Main` on error, `forced-colors` outline).
   - `TextAreaField` uses `minBlockSize` (never fixed `height` on coarse pointers!), accepts `error?: ReactNode` and `count?: { text: string; overLimit?: boolean }`.
   - `NativeSelect` renders a themed Quiet Glass `<select>` with `DARK_THEMES`-bound `color-scheme: dark` (using `DARK_THEMES` from `../../preferences/themeNames`) and logical padding + inset chevron/hairline.
3. **`Select.tsx`, `MultiSelect.tsx`, `MemberPicker.tsx`**:
   - `Select` supports `variant="field" | "ghost"`, `size="sm" | "md"`, `searchable`, `clearable`/`onClear`, `option.icon`, `option.detail`, `option.badge`, `option.critical`, `option.disabled`.
   - `MultiSelect` renders removable pill tokens as `<span>` + sibling `<button>` (NO `<button>` inside `<button>` / `Chip`!) and an inline `+ Add` trigger button opening `PickerPopover` with `role="menuitemcheckbox"` items.
   - `MemberPicker` is a thin, Layer-2 data-agnostic wrapper over searchable `Select` rendering `member.avatar` or a deterministic Quiet Glass initials circle.
4. **`DateField.tsx`**:
   - `DARK_THEMES`-bound `color-scheme` so browser calendar/clock icons look crisp on every dark theme.
   - `variant="field"` renders the inset Quiet Glass `<input type="date" | "datetime-local">`.
   - `variant="popover"` renders a property-row trigger button + `PickerPopover` (`role="dialog"`) with optional presets, date input (`Enter` commits & closes, `Escape` closes without closing parent sheet), and optional `Clear` action.
5. **`InlineEditableText.tsx`**:
   - Controlled `value` + local `draft` while focused; IME-safe `Enter` (commits & blurs) and `Escape` (`preventDefault` + `stopPropagation`, reverts & blurs without calling `onCommit`); `allowEmpty` default `false`; pixel-matched `readOnly` display.
6. **`PropertyList.tsx` & `FormSheet.tsx`**:
   - `PropertyList` 2-column CSS grid (`minmax(5.5rem, 7.5rem) minmax(0, 1fr)`), collapsing gracefully below `320px`.
   - `FormSheet`: `Mobile` -> `BottomSheet`; Desktop `modal` -> `ModalLayer` + `Dialog` (`glassDenseOverBackdrop`) + header + `SheetScrollArea` + optional sticky `footer`; Desktop `side` -> end-docked `Surface` (`role="dialog"`, `data-owns-focus=""`) + observed `PopOutContainerProvider` host + Escape handler respecting `defaultPrevented`, `isComposing`, `busy`, and open child menus.
7. **Unit tests**:
   - Every interaction test uses `vi.unmock('../glass/GlassPrimitives')` and tests real focus traps / `BottomSheet` `FocusScope` + `Tab` (proving Tab does not skip items!) + Escape + backdrop click layering + IME + empty menu fallback.

---

### Task 3: Expose Kit via Client SDK v81

**Files:**
- Modify: `src/client-sdk/ui.ts`
- Modify: `scripts/client-plugins.mjs` (`CLIENT_PLUGIN_API_VERSION = 81`)
- Modify: `src/client-sdk/ui.test.tsx`
- Modify: `docs/client-plugins.md`

**Steps:**
1. Export existing Quiet Glass primitives (`Chip`, `MenuItem`, `Modal`, `Surface`, `MenuSwitchEntry`, `ChoiceMenu`, `DialogCloseButton`, `SheetScrollArea`, `ActionDialog`, `BottomSheet`, `ModalLayer`) and all new kit primitives + types (`FormSheet`, `PropertyList`, `PropertyRow`, `SectionLabel`, `SheetActions`, `InlineEditableText`, `TextField`, `TextAreaField`, `NativeSelect`, `Select`, `MultiSelect`, `MemberPicker`, `DateField`, `Button`) from `src/client-sdk/ui.ts`.
2. Bump `CLIENT_PLUGIN_API_VERSION` to `81` in `scripts/client-plugins.mjs`.
3. Update `src/client-sdk/ui.test.tsx` exact export list and identity checks.
4. Document API version 81 and the new `ui` exports in `docs/client-plugins.md`.

---

### Task 4: Migrate Native Dialogs & Example Plugin Fixture

**Files:**
- Modify: `src/app/threads/ThreadActionsMenu.tsx`
- Modify: `src/app/threads/ThreadActionsMenu.test.tsx`
- Modify: `e2e/threads/compact-thread-menu.live.spec.ts`
- Modify: `src/app/threads/tags/SnoozePicker.tsx`
- Modify: `src/app/timeline/jump-to-time/JumpToTime.tsx`
- Modify: `src/app/timeline/jump-to-time/JumpToTime.css.ts`
- Modify: `src/app/plugins/__fixtures__/example-plugin/index.tsx`
- Modify: `src/app/plugins/__fixtures__/example-plugin/package.json` (if `apiVersion` needs bumping to 81; check plugin fixture tests!)

**Steps:**
1. `ThreadActionsMenu.tsx`:
   - Edit summary dialog: use `TextAreaField` (`ariaLabel`, `hint`, `count={{ text: ..., overLimit: length > SUMMARY_MAX_LENGTH }}`, `error={requestError ? <>...</> : undefined}`) + `SheetActions`.
   - Regenerate summary dialog: use `Select` (`variant="field"`, `ariaLabel={t('threadActions.agent')}`, options from `agents`) + `SheetActions`.
   - Remove `fieldStyle`.
   - Update `ThreadActionsMenu.test.tsx` (agent selection test) and `e2e/threads/compact-thread-menu.live.spec.ts` (line 174) for Quiet Glass `Select`.
2. `SnoozePicker.tsx`:
   - Custom time form: use `DateField` (`mode="datetime"`, `variant="field"`, `ariaLabel`, `min`) + `SheetActions`; remove `fieldStyle`.
3. `JumpToTime.tsx` & `JumpToTime.css.ts`:
   - Replace raw `folds` `Overlay`/`OverlayBackdrop`/`OverlayCenter` + `FocusTrap` with `ModalLayer` (`busy={looking}`, `onClose={requestClose}`). Disable pickers/presets/close button while `looking`.
   - Replace raw `<select>` in `Picker` with `NativeSelect`. Remove `Picker` styles from `JumpToTime.css.ts` (keeping only `TimePicker`).
4. `example-plugin/index.tsx`:
   - Replace the two non-file `<input>`s with `TextField` and `RoomDialog`'s `Overlay`/`OverlayBackdrop`/`OverlayCenter` with `ModalLayer` from `@mindroom/client-sdk/ui`. Verify all plugin tests pass (check `src/app/plugins/` tests for any `apiVersion` assertions!).

---

### Task 5: Native & Plugin ESLint Guardrails + Tests

**Files:**
- Modify: `scripts/eslint-shared.mjs`
- Create: `scripts/eslint-legacy-ui.mjs`
- Modify: `eslint.config.mjs`
- Modify: `eslint.config.plugin.mjs`
- Modify: `src/app/ui/glass/surfaceImports.test.ts`
- Modify: `src/build/pluginConfigs.test.ts`

**Steps:**
1. In `scripts/eslint-shared.mjs`:
   - Export `RAW_FOLDS_SURFACES`, `RAW_FOLDS_OVERLAYS`, `RAW_FORM_CONTROL_SYNTAX` (using direct-child `:not(:has(> JSXAttribute[name.name='type'][value.value='file']))` for `<input>`).
   - Keep `logicalSidesOverrides` clean and composable with extra `no-restricted-syntax` selectors so no rule clobbers another across `.ts`, `.tsx`, `.css.ts`, `.js`, `.jsx`, `.mjs`.
2. In `scripts/eslint-legacy-ui.mjs`:
   - List the exact remaining untouched native files for `LEGACY_RAW_CONTROL_FILES` and `LEGACY_FOLDS_OVERLAY_FILES` (excluding migrated `ThreadActionsMenu.tsx`, `SnoozePicker.tsx`, `JumpToTime.tsx`, and `example-plugin/index.tsx`).
3. Wire native restrictions into `eslint.config.mjs` (exempting `src/app/ui/**`, `TESTS`, and legacy allowlists) and plugin restrictions into `eslint.config.plugin.mjs` (raw `folds` surfaces + overlays + raw form controls in non-test TSX/JSX).
4. Add comprehensive ESLint tests:
   - In `surfaceImports.test.ts`: test raw `<input>`, `<select>`, `<textarea>`, `<dialog>`, allowed `<input type="file" />`, allowed inside `src/app/ui/kit/`, banned `Overlay`/`OverlayBackdrop`/`OverlayCenter` outside `src/app/ui/`, allowed inside `src/app/ui/`, AND verify every entry in `LEGACY_RAW_CONTROL_FILES` and `LEGACY_FOLDS_OVERLAY_FILES` exists on disk AND actually triggers the lint rule (preventing stale entries!).
   - In `pluginConfigs.test.ts`: verify `eslint.config.plugin.mjs` rejects raw `folds` `Menu`/`Dialog`/`Overlay` and raw `<input>`/`<select>`/`<textarea>`/`<dialog>` while allowing `<input type="file" />` and `@mindroom/client-sdk/ui`.

---

### Task 6: Documentation, Interactive Fixture Gallery & Persistent Playwright Spec

**Files:**
- Create: `docs/design/components.md`
- Create: `e2e/fixtures/quiet-glass-kit.html`
- Create: `e2e/fixtures/quiet-glass-kit.tsx`
- Create: `e2e/ui/quiet-glass-kit.spec.ts`

**Steps:**
1. Write `docs/design/components.md`:
   - Quiet Glass principles, canonical surface/control matrix, concise copy-paste TSX recipes (action/choice menu, `ActionDialog`, `FormSheet` property inspector, plugin `@mindroom/client-sdk/ui` usage), and the audited native legacy backlog table.
2. Create `e2e/fixtures/quiet-glass-kit.{html,tsx}` (check sibling fixture HTML/TSX files under `e2e/fixtures/` first to match theme bootstrapping, `ScreenSizeProvider`, `#portalContainer`, and Vite fixture discovery!):
   - Showcases every new kit primitive (fields, errors, counters, `Select`, `NativeSelect`, `MultiSelect`, `MemberPicker`, `DateField` field + popover, `InlineEditableText`, `Button` tones) plus interactive triggers for a desktop modal `FormSheet`, a Kanban-style docked `side` `FormSheet`, and a phone `BottomSheet` `FormSheet` — all using invented placeholder data and supporting `?theme=<name>`.
3. Create `e2e/ui/quiet-glass-kit.spec.ts`:
   - Tests keyboard navigation, `InlineEditableText` commit/Escape-revert without closing sheet, nested `Select` / `MemberPicker` / `DateField` Escape and backdrop-click layering (popover closes first, sheet stays open; second Escape/backdrop click closes sheet), `Tab` inside `BottomSheet` nested popover (no skipped item!), and `MultiSelect` chip add/remove on both desktop and phone (`390x844`) viewports.

---

### Task 7: Remote Verification, Visual Screenshots, Review Ladder & PR

1. Run full checks on an AC-powered MacBook via `remote-test.sh` (`m2` or `m5`):
   - `just typecheck`, `just strict`, `just lint`, `just test`, `just script-tests`, `just license-check`, `just build`, `just bundle-report` (confirming initial JS/CSS within budget).
   - Run `e2e/ui/quiet-glass-kit.spec.ts` + `e2e/timeline/jump-to-time-thread.spec.ts` + capture before/after screenshots (light, dark, phone) of the Quiet Glass kit gallery and migrated native dialogs (`ThreadActionsMenu` Edit summary & Regenerate summary, `SnoozePicker` Custom time, `JumpToTime`).
2. Inspect every screenshot with `view_file` against MindRoom's Quiet Glass visual craft bar.
3. Run staged review ladder (`sol` pre-gate -> parallel `opus` + `astra` -> triage/fix/re-verify -> simplification scan).
4. Push, open PR with attached screenshots, link via `pull_requests`, and score the PR.
