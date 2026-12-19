# Quiet Glass controls throughout Chat

## Outcome

A person opening a reminder, signing in, adjusting settings or using a plugin should see the same control for the same action.
A developer should not have to choose between similarly named controls from two libraries.
Keep the existing Quiet Glass style and make the most polished version of each control the shared one.

## Boundary

Use the existing modules in `src/app/ui` directly in Chat and expose the same implementations through `@mindroom/client-sdk/ui` for plugins.
Keep Folds as infrastructure for layout, text, icons, theme tokens and internals that already work.
Removing it entirely would mean replacing unrelated infrastructure, including the positioning fixes for phone safe areas.
Re-exporting all of Folds under another name would keep the competing visual defaults.

In PR1, move non-boxed Folds controls and polymorphic Folds layout controls to the shared glass controls and kit fields or a purpose-built owner for a specialized interaction.
Keep existing Folds `Button` callers including links, unfilled actions, and boxed groups, as well as main's `KitButton` appearance, behavior and API.
Use `InlineAction` only for commands that are part of prose rather than standalone controls.
Migrate boxed Folds `Button` usages and guard the direct import in PR2.
Keep existing native buttons, their styles and behavior intact until PR3 classifies them, migrates equivalent standard actions and adds a native-button guard.
Use the same recipes in shared UI components, not only in feature folders.
Do not recreate the Folds prop vocabulary or put another button system behind a compatibility flag.
Keep the current menu design, including inset dividers, and route overlay rendering through shared UI owners.

## Behavior

Keep navigation as navigation, including modified clicks, and preserve native form submission, explicit button types, validation, password management, refs and accessible names.
For the shared `IconButton`, `Chip` and `MenuItem`, default to `type="button"` when rendering a button, not when rendering a link.
Keep pending actions locked and unsuccessful submissions editable without losing input.
Preserve keyboard, touch, dismissal, focus return, media gestures and non-modal behavior.
Reserve a real 44 × 44 CSS px button for a switch on coarse pointers and keep the original compact track.
Reserve 44 px for a lone standard settings button without duplicating its hit layer or affecting grouped and specialized targets.
Adapt the control to the caller's data without moving state, network requests or permission decisions into the kit.
Keep specialized interaction targets such as waveform scrubbing, editor internals, file selection and draggable rows when a standard control is not equivalent.
Document and guard narrow exceptions rather than styling every clickable element like a form action.

## Enforcement and proof

In PR1, extend the Chat and plugin guards for non-boxed Folds control and overlay imports and polymorphic Folds layout controls.
Keep the direct native input, select, textarea and dialog guards, with narrow element-level exceptions where needed.
Keep the named Folds `Button` import available until PR2 and add no new native-button rules until PR3.
Retire superseded field counts without relaxing the existing dialog checks, and exercise the rules against both allowed and forbidden imports.
Export `Switch`, `Checkbox` and `Line` from SDK version 90 without changing the existing `Button` export.
Use the existing theme contract, direction-aware layout, rem sizing, contrast modes and touch target recipes.
Verify the rendered controls and representative end-to-end actions, including failure, dismissal and reopening, in addition to static checks.
Compare before and after on light and dark backgrounds at desktop and phone widths with invented data.
