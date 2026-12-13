# Quiet Glass UI Pattern Kit & Native Consistency Design Spec

**Date:** 2026-12-12
**Repo:** `mindroom-ai/mindroom-chat` (Phase 1 of shared UI kit + Kanban visual polish)
**Status:** Approved design (post cross-model review with Astra)

## 1. Goal & Scope

Turn MindRoom Chat's Quiet Glass layer (`GlassPrimitives`, `DialogChrome`, `ModalLayer`, `Modal500`, `BottomSheet`, `PopOut`, `ChoiceMenu`, `MenuEntry`) into one unified, documented, lint-enforced UI pattern kit for **both native `mindroom-chat` surfaces (menus, popovers, dialogs, forms) and client plugins (`@mindroom/client-sdk/ui`)**.

Phase 1 delivers:
1. **Hardened shared dialog/sheet overlay layering** in `ModalLayer.tsx` and `BottomSheet.tsx`:
   - Fix `ModalLayer` Escape handling to use `stopPropagation` (respecting `defaultPrevented` and IME composition, matching `Modal500` and `viewerTrapOptions`).
   - Add an observed `PopOutContainerProvider` menu host inside `ModalLayer`'s `FocusTrap` (inherited automatically by `ActionDialog` and desktop modal `FormSheet`), plus outside-press guard in `ModalLayer` and `BottomSheet` so dismissing an open nested popover via Escape or backdrop click never dismisses the enclosing dialog/sheet.
   - Extend `BottomSheet` with optional `headerContent`, `footer`, and `busy` props so responsive `FormSheet`s preserve phone bottom-sheet chrome and lock semantics cleanly.
2. **Unified Quiet Glass form, sheet, and picker primitives** in `src/app/ui/kit/` (no barrel files), composed on existing `GlassPrimitives`, `DialogChrome`, `PopOut`, `ScrollableMenu`, `ModalLayer`, `BottomSheet`, `useLiveAnchor`, and `folds`:
   - `PickerPopover` (internal shared popover/anchor/focus-trap engine with `useLiveAnchor`, `Tab` propagation isolation against `react-aria` `FocusScope`, and fallback focus for empty/disabled menus)
   - `Button` (`KitButton`, exported as `Button` in `@mindroom/client-sdk/ui`)
   - `TextField`, `TextAreaField`, `NativeSelect` (sharing `Fields.css.ts` with `minBlockSize` on coarse pointers and `DARK_THEMES`-bound `color-scheme`)
   - `Select`, `MultiSelect`, `MemberPicker` (thin searchable wrapper over `Select`, Layer-2 data-agnostic)
   - `DateField` (`variant="field"` and `variant="popover"` with `role="dialog"`)
   - `InlineEditableText` (simple controlled value + local draft while focused, IME-safe Enter/Escape)
   - `PropertyList`, `PropertyRow`, `SectionLabel`, `SheetActions`
   - `FormSheet` (responsive: `BottomSheet` on `Mobile`, `ModalLayer` modal or non-modal docked end-side Quiet Glass `Surface` with `data-owns-focus` on desktop)
3. **Client SDK v81 exports** in `src/client-sdk/ui.ts` (bumping `CLIENT_PLUGIN_API_VERSION` from 80 to 81 in `scripts/client-plugins.mjs`), updating `src/client-sdk/ui.test.tsx` and `docs/client-plugins.md`.
4. **ESLint guardrails in both native `eslint.config.mjs` and plugin `eslint.config.plugin.mjs`**:
   - Flag raw `<input>` (excluding direct-child `type="file"`), `<select>`, `<textarea>`, and `<dialog>` outside `src/app/ui/` (with a central, shrinking legacy allowlist in `scripts/eslint-legacy-ui.mjs` for untouched native files).
   - Flag direct `folds` `Overlay` / `OverlayBackdrop` / `OverlayCenter` imports outside `src/app/ui/` in native `eslint.config.mjs` (with a central legacy allowlist), and flag direct `folds` `Menu`, `MenuItem`, `Modal`, `Dialog`, `Header`, `Overlay`, `OverlayBackdrop`, `OverlayCenter` imports in `eslint.config.plugin.mjs`.
   - Migrate `src/app/plugins/__fixtures__/example-plugin/index.tsx` off raw `<input>` and raw `folds` `Overlay`.
   - Add unit tests in `src/app/ui/glass/surfaceImports.test.ts` (including non-`src/app/ui/` consumer paths and allowlist non-staleness checks proving every allowlisted file still has a violation) and `src/build/pluginConfigs.test.ts`.
5. **Native `mindroom-chat` migrations (proof of native adoption)**:
   - `src/app/threads/ThreadActionsMenu.tsx`: migrate Edit summary dialog to `TextAreaField` + `SheetActions`, and Regenerate summary dialog to `Select` + `SheetActions` (updating `ThreadActionsMenu.test.tsx` and `e2e/threads/compact-thread-menu.live.spec.ts`); delete `fieldStyle`.
   - `src/app/threads/tags/SnoozePicker.tsx`: migrate Custom time form to `DateField` (`mode="datetime"`, `variant="field"`) + `SheetActions`; delete `fieldStyle`.
   - `src/app/timeline/jump-to-time/JumpToTime.tsx`: replace raw `folds` `Overlay`/`OverlayBackdrop`/`OverlayCenter` + `FocusTrap` with `ModalLayer` (`busy={looking}` with coherent disabled controls while looking), and replace raw `<select>` with `NativeSelect` (preserving OS phone wheel pickers and E2E `selectOption` assertions); remove ad-hoc `<select>` styling from `JumpToTime.css.ts`.
6. **Component cookbook, visual gallery, and persistent Playwright interaction tests**:
   - `docs/design/components.md`: blessed Quiet Glass pattern matrix, copy-paste TSX recipes for native + plugins, and audited backlog of remaining legacy native offenders.
   - `e2e/fixtures/quiet-glass-kit.html` + `e2e/fixtures/quiet-glass-kit.tsx`: interactive fixture gallery exercising every primitive + a realistic Kanban-style property sheet across all 23 themes (`?theme=`) and desktop/phone viewports.
   - `e2e/ui/quiet-glass-kit.spec.ts`: persistent Playwright interaction test verifying keyboard nav, nested popover `Tab`/`Escape`/backdrop layering inside desktop modal, side sheet, and phone `BottomSheet`, `InlineEditableText` commit/revert, and `MultiSelect` chip removal without nested buttons.

## 2. Constraints & Invariants

- **Stay on Quiet Glass (`folds` + Vanilla Extract + 23 themes).** Use `folds` theme vars (`color.*`, `config.*`, `toRem`) and Quiet Glass tokens so all 23 themes, `prefers-reduced-transparency`, `prefers-contrast: more`, `forced-colors`, Page Zoom (`rem`/`em`), and RTL reading direction work automatically.
- **Respect domain layering (`LAYERS` in `eslint.config.mjs`).** `src/app/ui` is Layer 2 and may only import Layers 0-1 (`lib`, `config`, `i18n`, `preferences`, `routes`, `shortcuts`). `MemberPicker` MUST remain data-agnostic (`MemberOption` with optional `avatar?: ReactNode` and initials fallback).
- **Respect bundle budget (`scripts/perf/bundle-budget.json`).** Initial JS (`906,000` gz), entry JS (`853,200` gz), and initial CSS (`21,000` gz) must stay within budget; keep kit modules lazily loaded by dialogs/sheets/plugins and verify `just bundle-report` delta before/after.
- **No barrel files.** Each primitive lives in its own focused module under `src/app/ui/kit/` with co-located `.css.ts` and `.test.tsx`; `src/client-sdk/ui.ts` is the sole SDK export surface.
- **No em dashes** in code comments, docs, or commit messages.
- **Real trap testing.** Because `src/test/vitest.setup.ts` mocks `GlassPrimitives` to plain `folds` components, interaction tests under `src/app/ui/kit/` must `vi.unmock('../glass/GlassPrimitives')` and test real `FocusTrap` / `FocusScope` behavior.

## 3. Unified Surface Pattern Matrix (Native + Plugins)

| Surface / Control | Blessed Native Import | Blessed Plugin Import (`@mindroom/client-sdk/ui`) | Notes |
|---|---|---|---|
| Action popover menu | `PopOut` + `Menu` + `MenuGroup` + `MenuEntry` / `MenuSwitchEntry` | `PopOut`, `Menu`, `MenuGroup`, `MenuEntry`, `MenuSwitchEntry` | Add `ScrollableMenu` / `ScrollableMenuRows` when tall |
| Single-choice menu | `PopOut` + `ChoiceMenu` | `PopOut`, `ChoiceMenu` | Radio options with checkmark + detail text |
| Small confirmation / quick form dialog | `ActionDialog` | `ActionDialog` | Centered glass modal on `ModalLayer`, busy lock, nested popover host |
| Large centered modal | `Modal500` + `DialogChrome` | `Dialog` + `DialogCloseButton` + `SheetScrollArea` | Settings, directories, large dialogs |
| Phone bottom sheet | `BottomSheet` | `BottomSheet` | `react-aria` `useModalOverlay` + `FocusScope` + `PopOutContainerProvider` |
| Responsive property / form sheet | `FormSheet` | `FormSheet` | Desktop: centered `modal` or end-docked `side` Quiet Glass sheet; Phone: `BottomSheet` |
| Key-value metadata rows | `PropertyList` + `PropertyRow` | `PropertyList`, `PropertyRow` | 2-column desktop / compact stacked narrow metadata grid |
| Inline borderless heading/subtitle | `InlineEditableText` | `InlineEditableText` | Typographic at rest, subtle hover/focus ring, IME-safe Enter/Escape |
| Text input | `TextField` | `TextField` | Quiet Glass `InsetField` over `folds` `Input`, label/hint/error/before/after/clear |
| Multiline text input | `TextAreaField` | `TextAreaField` | Quiet Glass inset textarea (`minBlockSize`, never clipped on coarse pointers), caller-driven counter & rich `ReactNode` error |
| Single select (custom glass menu) | `Select` | `Select` | `field` or borderless `ghost` trigger + `PickerPopover` glass `Menu`, optional search/clear/badges |
| Native OS-wheel select | `NativeSelect` | `NativeSelect` | Quiet Glass-styled `<select>` for numeric/wheel pickers (`JumpToTime`) |
| Multi select / chips | `MultiSelect` | `MultiSelect` | Non-nested Quiet Glass pill tokens with sibling remove button + searchable `PickerPopover` |
| Searchable person/owner picker | `MemberPicker` | `MemberPicker` | Thin wrapper over searchable `Select` with avatar/initials + optional Clear |
| Date / date-time picker | `DateField` | `DateField` | `variant="field"` (Quiet Glass inset input) and `variant="popover"` (`role="dialog"` with presets, input, Clear) |
| Buttons, chips, section labels, footers | `KitButton`, `Chip`, `SectionLabel`, `SheetActions` | `Button`, `Chip`, `SectionLabel`, `SheetActions` | Consistent Quiet Glass actions & footer chrome |

## 4. Architecture Details & Key Invariants

### 4.1 Shared Dialog Menu Host & Nested Popover Isolation
- **`ModalLayer.tsx`**:
  - `escapeDeactivates: (event) => !menusRef.current?.hasChildNodes() && stopPropagation(event) && dismiss()`.
  - Tracks `hadMenuOnPress` in capture-phase `pointerdown` / `mousedown` on `window` whenever `menusRef.current?.hasChildNodes()` is true (cleared on `click` or microtask/timer) so clicking the backdrop while a nested popover is open closes ONLY the popover and never dismisses `ModalLayer`.
  - Wraps `{children}` and `<div ref={setMenus} />` in a tight wrapper (`display: inline-flex; maxWidth: 100%; maxHeight: 100%`) inside `<FocusTrap>` so:
    - Backdrop clicks remain outside the trap container.
    - Popouts rendered into `menus` sit inside the `FocusTrap` DOM subtree (preventing trap escape) while sitting outside `Dialog`'s `backdrop-filter` / `overflow` containing block.
    - `observeLayerHost(menus)` registers `menus` with `overlayFocus.ts`.
    - Provides `<PopOutContainerProvider value={menus ?? undefined}>` around `{children}`.
- **`BottomSheet.tsx`**:
  - Same `hadMenuOnPress` protection around `useModalOverlay`'s `close` callback, plus `busy?: boolean` lock, optional `headerContent?: ReactNode`, and optional `footer?: ReactNode`.
- **`PickerPopover.tsx`**:
  - Single shared popover engine used by `Select`, `MultiSelect`, `MemberPicker`, and `DateField` (`variant="popover"`).
  - Uses `useLiveAnchor` with `contentRef` so scrolling inside `FormSheet`/`BottomSheet` tracks the trigger and closes if the trigger disappears.
  - Renders `<FocusTrap>` with `escapeDeactivates: stopPropagation`, `clickOutsideDeactivates: true`, `initialFocus: false`, `fallbackFocus: () => contentRef.current ?? document.body`.
  - Stops `Tab` propagation on the popover root when `event.key === 'Tab'` so `react-aria`'s `FocusScope` (listening on `document` in bubble phase) never double-handles a `Tab` already handled by `focus-trap` in capture phase.
  - Accepts `role?: 'menu' | 'dialog'` (`Select`/`MultiSelect` use `Menu` with `role="menu"`; `DateField` popover uses `Surface` with `role="dialog"`).

### 4.2 Component Contracts (`src/app/ui/kit/`)
- **`TextAreaField.tsx`**:
  - `error?: ReactNode` (supports `<>{describeError(t, err)}<ErrorDetail error={err} /></>`).
  - `count?: { text: string; overLimit?: boolean }` (caller owns localized count string and length semantics such as `Array.from(draft.trim()).length`, preserving non-truncating paste).
  - Uses `minBlockSize` rather than `DialogChrome.css`'s coarse-pointer fixed `height: max(44px, 2.5rem)`.
- **`MultiSelect.tsx`**:
  - Selected items render as `<span className={css.Token}><span>{label}</span>{!disabled && <button type="button" aria-label={...}>...</button>}</span>` (never nesting `<button>` inside `GlassPrimitives.Chip`).
- **`MemberPicker.tsx`**:
  - Maps `MemberOption[]` to `SelectOption[]` (rendering `member.avatar` or deterministic initials badge in `icon`, `member.detail`, `member.badge`) and delegates directly to `<Select searchable ... />`.
- **`InlineEditableText.tsx`**:
  - Controlled `value: string`, `onCommit: (nextValue: string) => void`, `label: string`, `size?: 'title' | 'subtitle' | 'body'`, `placeholder?`, `readOnly?`, `disabled?`, `maxLength?`, `allowEmpty?: boolean`.
  - Uses local `draft` only while focused; ignores `Enter` and `Escape` while `event.nativeEvent.isComposing || event.keyCode === 229`; `Escape` calls `preventDefault()` + `stopPropagation()`, restores `value`, and blurs without calling `onCommit`.
- **`FormSheet.tsx`**:
  - `placement?: 'modal' | 'side'` (`modal` default).
  - On `ScreenSize.Mobile`: delegates to `BottomSheet` with `headerContent`, `footer`, `busy`.
  - On desktop `modal`: renders `ModalLayer` + Quiet Glass `Dialog` (`glassDenseOverBackdrop`) + header with `DialogCloseButton` + `SheetScrollArea` + optional sticky `footer`.
  - On desktop `side`: renders non-modal end-docked Quiet Glass `Surface` (`role="dialog"`, `aria-label={title}`, `data-owns-focus=""`) + observed `PopOutContainerProvider` menu host + header with `DialogCloseButton` + `SheetScrollArea` + optional sticky `footer`; Escape closes only when `!event.defaultPrevented && !event.isComposing && !busy && !menusRef.current?.hasChildNodes()`.

### 4.3 Client SDK v81 (`src/client-sdk/ui.ts`)
Additive exports (raising `CLIENT_PLUGIN_API_VERSION` from 80 to 81):
- Existing Quiet Glass primitives: `Chip`, `MenuItem`, `Modal`, `Surface`, `MenuSwitchEntry`, `ChoiceMenu`, `DialogCloseButton`, `SheetScrollArea`, `ActionDialog`, `BottomSheet`, `ModalLayer` (+ `type Choice`, `type ModalLayerFocus`).
- New kit primitives: `FormSheet`, `PropertyList`, `PropertyRow`, `SectionLabel`, `SheetActions`, `InlineEditableText`, `TextField`, `TextAreaField`, `NativeSelect`, `Select`, `MultiSelect`, `MemberPicker`, `DateField`, `Button` (+ accompanying prop/option types).

### 4.4 ESLint Guardrails
- `scripts/eslint-shared.mjs`:
  - `RAW_FOLDS_SURFACES = ['default', 'Menu', 'MenuItem', 'Modal', 'Dialog', 'Header']`
  - `RAW_FOLDS_OVERLAYS = ['Overlay', 'OverlayBackdrop', 'OverlayCenter']`
  - `RAW_FORM_CONTROL_SYNTAX`: flags `<select>`, `<textarea>`, `<dialog>`, and `<input>` without direct-child `type="file"`.
  - Clean `no-restricted-syntax` composition so logical-sides, desktop-bridge, and raw-form-control rules all coexist without clobbering across `.ts`, `.tsx`, `.css.ts`, `.js`, `.jsx`, `.mjs`.
- `scripts/eslint-legacy-ui.mjs`:
  - Exports `LEGACY_RAW_CONTROL_FILES` and `LEGACY_FOLDS_OVERLAY_FILES` (excluding migrated `ThreadActionsMenu.tsx`, `SnoozePicker.tsx`, `JumpToTime.tsx`, and `example-plugin/index.tsx`).
- `eslint.config.mjs`:
  - Restricts `RAW_FOLDS_OVERLAYS` from `folds` outside `src/app/ui/**` and `LEGACY_FOLDS_OVERLAY_FILES`.
  - Restricts `RAW_FORM_CONTROL_SYNTAX` in non-test `src/**/*.{tsx,jsx}` outside `src/app/ui/**` and `LEGACY_RAW_CONTROL_FILES`.
- `eslint.config.plugin.mjs`:
  - Restricts `RAW_FOLDS_SURFACES` + `RAW_FOLDS_OVERLAYS` from `folds` (pointing plugins to `@mindroom/client-sdk/ui`).
  - Restricts `RAW_FORM_CONTROL_SYNTAX` in non-test `**/*.{tsx,jsx}` (pointing plugins to `@mindroom/client-sdk/ui`).

## 5. Verification Plan

- Unit tests beside every kit module (`src/app/ui/kit/*.test.tsx`) with `vi.unmock('../glass/GlassPrimitives')` and real traps.
- ESLint guardrail unit tests in `src/app/ui/glass/surfaceImports.test.ts` (including non-`src/app/ui/` paths and allowlist non-staleness checks) and `src/build/pluginConfigs.test.ts`.
- Updated `src/client-sdk/ui.test.tsx`, `src/app/threads/ThreadActionsMenu.test.tsx`, and `e2e/threads/compact-thread-menu.live.spec.ts`.
- Persistent Playwright spec `e2e/ui/quiet-glass-kit.spec.ts` against `e2e/fixtures/quiet-glass-kit.html`.
- Full remote validation on AC-powered MacBook: `just typecheck`, `just strict`, `just lint`, `just test`, `just script-tests`, `just license-check`, `just build`, `just bundle-report`, Playwright interaction spec, and before/after light/dark/phone screenshots inspected via `view_file`.
