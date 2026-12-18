# Quiet Glass controls implementation plan

> **For agentic workers:** Implement the following milestones in order using the execution method below.

**Execution:** Extract non-boxed Folds controls and additive SDK exports into PR1, migrate and guard boxed Folds buttons in PR2, then classify and guard native buttons in PR3.

**Goal:** Use Quiet Glass throughout Chat and the plugin SDK without replacing the underlying Folds library.

**Architecture:** Keep controls in their existing layer-two modules and expose the same components through the SDK.
Use ESLint to prevent a return to raw non-boxed Folds controls without introducing a new guard against direct Folds `Button` imports or native `<button>` elements in PR1.

**Tech stack:** React, TypeScript, Vanilla Extract, Folds, Vitest, Playwright and ESLint.

**Spec:** [Quiet Glass controls throughout Chat](../specs/2026-12-17-quiet-glass-controls-design.md)

## Global constraints

Preserve behavior and accessible names, including keyboard, refs, form semantics, RTL, phone touch targets, all 23 palettes and custom themes.
Do not add dependencies, a native barrel, parallel compatibility components or broad lint exemptions.
Keep the existing plugin API backward compatible and raise `CLIENT_PLUGIN_API_VERSION` once for the new exports.

## Review focus

- A button inside a form must not submit unless it is the intended submit action.
- A disabled or pending choice must not toggle or dispatch twice.
- A search or password field must keep its input ref, name, autofill and adornments.
- A link must retain its destination and browser navigation semantics.
- A nested or non-modal overlay must not steal focus, close its parent early or break media gestures.

### PR1, task 1: Share the controls and close the Folds bypasses

- [ ] Extend `src/app/ui/glass/surfaceImports.test.ts` and `src/build/pluginConfigs.test.ts` to reject non-boxed Folds control imports and polymorphic Folds layout controls while allowing layout, icons, tokens, canonical controls and direct Folds `Button`.
- [ ] Keep focused behavior coverage for labels, refs, pending state, native activation and form submission, plus SDK identity checks in `src/client-sdk/ui.test.tsx`.
- [ ] Reuse `kit/TextField.tsx`, `kit/TextAreaField.tsx` and `glass/GlassPrimitives.tsx`, and add `Switch` and `Checkbox` with the checked, disabled, label, ref and activation semantics their users require.
- [ ] Keep `kit/Button.tsx`, its styles and the SDK's existing `Button` contract unchanged.
- [ ] Export controls from `src/client-sdk/ui.ts`, raise the version in `scripts/client-plugins.mjs`, update version assertions and document the public names in `docs/client-plugins.md` and `docs/design/components.md`.
- [ ] Use `scripts/eslint-shared.mjs`, `eslint.config.mjs` and `eslint.config.plugin.mjs` to enforce the boundaries without replacing unrelated restrictions.
- [ ] Run the focused tests on the isolated runner after integrating the consumers and guards.

### PR1, task 2: Migrate consumers and retire obsolete exceptions

- [ ] Run the new import policy over `src` to inventory failing consumers, including shared UI components and the example plugin.
- [ ] Move `IconButton`, `Chip`, `Switch`, `Checkbox`, `Input`, `TextArea`, `MenuItem` and `Line` consumers to their shared implementations, checking form types, links, sizing, refs, slots and local CSS.
- [ ] Preserve existing Folds `Button` usages, including links, ghost actions, spinners and action groups, and use `InlineAction` only for genuine prose commands.
- [ ] Preserve existing native buttons and their styles, including those alongside migrated Folds controls.
- [ ] Replace raw Folds overlays using shared UI primitives without changing modal semantics.
- [ ] Retire broad legacy Folds overlay and field exceptions, keep narrow element-level exceptions where needed, and remove dialog field counts without changing the remaining dialog button and group checks.
- [ ] Keep a lone settings control reachable on coarse pointers without resizing fine-pointer controls or adding a second hit layer to a kit button or switch.
- [ ] Exercise real login, reminder, forwarding and settings flows, including invalid input, disabled actions and overlay dismissal, using existing suites and targeted regression cases.
- [ ] Run `just strict`, `just typecheck`, `just lint`, `just test`, `just build` and the affected Playwright specs on the exact integrated commit on isolated runners.
- [ ] Compare baseline and head screenshots across changed surfaces and check desktop, phone, light and dark layouts for clipping, touch reach, typography and focus.
- [ ] Verify that the paired marker and dictation browser checks preserve their native layout, touch targets and focus.

### PR2: Migrate boxed Folds buttons and guard the named import

- [ ] Move boxed Folds `Button` callers to a shared implementation without losing navigation, focus, submit types, disabled and pending behavior, or touch spacing.
- [ ] Guard direct Folds `Button` imports in Chat and plugins once their consumers have moved.

### PR3: Classify native buttons and enforce the resulting boundary

- [ ] Inventory original native buttons and classify each as a standard action or a specialized interaction owned by its component.
- [ ] Migrate equivalent standard actions without changing independent wrapping, hit areas, or focus indicators.
- [ ] Enable native-button lint in Chat and plugins only after the migration, with narrowly justified element-level exceptions.
- [ ] Extend the paired browser proof for affected interactions before integrating PR3.
