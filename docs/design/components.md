# Quiet Glass component cookbook

Quiet Glass uses the app's Folds theme tokens and shared surface recipes. Use a dense glass dialog over a backdrop, an overlay menu over content, and inset fields rather than stacking translucent or outlined surfaces by hand. Keep typography and focus indicators legible in all 23 themes, reduced transparency, increased contrast, and forced colors. Use rem-based sizing, logical CSS sides, and `ui/directional` for pop-out placement so Page Zoom and RTL still work. Controls should have room to grow on touch screens.

Choose the smallest surface that fits the task. A menu chooses an option or runs an action; a dialog collects input or confirmation; an inspector groups related properties and keeps its actions outside the scrolling content. Nested pickers dismiss before the sheet that owns them. A request in progress can lock dismissal, but the caller still owns disabling controls that would change the pending request.

## Canonical components

App paths in the table are relative to `src/app/ui/`.
Plugins import the shared components and types from `@mindroom/client-sdk/ui`, declaring API version **90** for the newly added controls.
Import individual app modules rather than a barrel.

| Pattern                            | Native module and component                                                                                                                                                 | SDK names / notes                                                                                            |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Action menu                        | `directional` `PopOut`, `glass/GlassPrimitives` `Menu` and `Line`, `MenuEntry` `MenuGroup`, `MenuEntry`, `MenuSwitchEntry`                                                  | Same names. Use `ScrollableMenu` and `ScrollableMenuRows` classes natively for long menus.                   |
| One choice                         | `directional` `PopOut`, `ChoiceMenu` `ChoiceMenu`                                                                                                                           | `PopOut`, `ChoiceMenu`, `Choice`; supports detail and a checkmark.                                           |
| Anchored dialog popover            | `directional` `PopOut`, `glass/GlassPrimitives` `Menu` with `role="dialog"`                                                                                                 | `PopOut`, `Menu`; use `Surface` for a custom floating panel.                                                 |
| Confirmation or quick form         | `ActionDialog` `ActionDialog`                                                                                                                                               | `ActionDialog`; owns dimming, focus and Escape.                                                              |
| Custom or large dialog             | `ModalLayer` `ModalLayer`, `glass/GlassPrimitives` `Dialog` or `Modal`, `DialogChrome` `DialogCloseButton`, `SheetScrollArea`; native `Modal500` for app-wide large dialogs | `ModalLayer`, `Dialog`, `Modal`, `DialogCloseButton`, `SheetScrollArea`.                                     |
| Phone-only sheet                   | `BottomSheet` `BottomSheet`                                                                                                                                                 | `BottomSheet`; title, optional custom header/footer and busy lock.                                           |
| Property inspector                 | `kit/FormSheet` `FormSheet`, `kit/PropertyList` `PropertyList`, `PropertyRow`, `SectionLabel`, `SheetActions`                                                               | Same names. Modal by default, non-modal end dock on desktop with `placement="side"`, bottom sheet on phones. |
| Inline title                       | `kit/InlineEditableText` `InlineEditableText`                                                                                                                               | `InlineEditableText`; Enter commits, Escape reverts without closing the sheet.                               |
| Text and multiline                 | `kit/TextField` `TextField`, `kit/TextAreaField` `TextAreaField`                                                                                                            | Same names. Label and describe fields; callers own count and validation, not truncation.                     |
| Single select                      | `kit/Select` `Select`                                                                                                                                                       | `Select`; field or ghost trigger with optional search, detail, badges and Clear.                             |
| Binary choices                     | `kit/Switch` `Switch`, `kit/Checkbox` `Checkbox`                                                                                                                            | `Switch` changes an immediate preference; `Checkbox` is a native form choice.                                |
| OS picker                          | `kit/NativeSelect` `NativeSelect`                                                                                                                                           | `NativeSelect`; native select menu for compact numeric and time controls.                                    |
| Tags and people                    | `kit/MultiSelect` `MultiSelect`, `kit/MemberPicker` `MemberPicker`                                                                                                          | Same names. Removable tokens; member avatars or initials from display data.                                  |
| Date or date and time              | `kit/DateField` `DateField`                                                                                                                                                 | `DateField`; use the native field in a form or a popover with presets in a property row.                     |
| Typed local date and time          | `kit/DateTimeField` `DateTimeField`                                                                                                                                         | App-only. The calendar and time drafts commit together on Apply or Enter in the time field.                  |
| Actions, chips and custom surfaces | `kit/Button` `KitButton`, `glass/GlassPrimitives` `Chip`, `IconButton`, `Surface`                                                                                           | `Button`, `Chip`, `IconButton`, `Surface`.                                                                   |

### Corner roles and insets

Use the rem-based `ui/styles/corners.ts` roles for new surfaces: at 100% Page Zoom, small controls are about 8px, inset rows 8–10px, fields and cards 12px, and roomy panels and dialogs 18–20px.
Use `corner.composer` for the shared 16px outer corners of the editor, its stacked panels, and conversation strips such as meeting capture.
Keep intentional pills (switches, tags, and badges), identity and media shapes, and square edges where a surface meets the window or another pane.

Where controls visibly nest in a surface, the outside radius should include the inset between their edges. The floating thread filter bar has 8px buttons and a nominal 9px inset (8px padding and a 1px border), giving it a 17px corner. Compact menus keep their 14px shell and 10px rows. Keep one shape across the surface, its glass rim, and any matching swipe or split-control edges.
Match the painted edges and corners of a drop or snap preview to the surface it will open.

`<Surface>` defaults to `level="overlay"`, with a 20px (`1.25rem`) radius in all appearances. The radius has zero specificity, so any single class can override it, including with `border-radius: 0`. The `panel` and `control` levels have no default radius.

Use `composerStackGap` from `ui/styles/RoomOverlay.css` for one vertical gap between adjacent visible composer surfaces, including dock bars, recording and dictation bars, notices, and file previews.
It uses Folds `S200` (nominally 8px) independently of horizontal gutters and viewport or safe-area clearance.
Hidden and empty anchors do not add a gap.

## Recipes

### Action and choice menus

Take the anchor from the trigger. Use `MenuEntry` for actions and `ChoiceMenu` for a mutually exclusive setting. The glass menu supplies arrow, Home and End navigation. In a scrolling inspector prefer `Select`, which follows its opener as it moves.

```tsx
import { useState } from 'react';
import { Icon, Icons, type RectCords } from 'folds';
import { ChoiceMenu } from './app/ui/ChoiceMenu';
import { PopOut } from './app/ui/directional';
import { KitButton } from './app/ui/kit/Button';

export function SortPicker() {
  const [anchor, setAnchor] = useState<RectCords>();
  const [sort, setSort] = useState(0);
  const choices = [{ name: 'Recent' }, { name: 'Oldest', detail: 'First to last' }];
  const close = () => setAnchor(undefined);
  return (
    <PopOut
      anchor={anchor}
      align="Start"
      position="Bottom"
      offset={4}
      content={
        <ChoiceMenu
          label="Sort order"
          choices={choices}
          current={sort}
          onDismiss={close}
          onChoose={(next) => {
            setSort(next);
            close();
          }}
        />
      }
    >
      <KitButton
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        after={<Icon src={Icons.ChevronBottom} size="50" aria-hidden />}
        onClick={(event) => setAnchor(event.currentTarget.getBoundingClientRect())}
      >
        Sort: {choices[sort]?.name}
      </KitButton>
    </PopOut>
  );
}
```

For actions, plug this content into the same `PopOut` and give the trigger the matching accessible name. See `ThreadActionsMenuContent.tsx` for more groups.

```tsx
import { FocusTrap } from 'focus-trap-react';
import { Icons } from 'folds';
import { stopPropagation } from './app/lib/keyboard';
import { Menu } from './app/ui/glass/GlassPrimitives';
import { MenuEntry, MenuGroup } from './app/ui/MenuEntry';

export function BoardActions({ onArchive, close }: { onArchive: () => void; close: () => void }) {
  return (
    <FocusTrap
      focusTrapOptions={{
        initialFocus: false,
        escapeDeactivates: stopPropagation,
        clickOutsideDeactivates: true,
        onDeactivate: close,
      }}
    >
      <Menu aria-label="Board actions">
        <MenuGroup label="Board">
          <MenuEntry
            label="Archive"
            icon={Icons.Delete}
            critical
            onSelect={() => {
              close();
              onArchive();
            }}
          />
        </MenuGroup>
      </Menu>
    </FocusTrap>
  );
}
```

### Anchored dialog popovers and floating surfaces

- **Anchored dialog:** Put a rounded `<Menu role="dialog" aria-label="...">` in `PopOut` for interactive content that is not a list of menu actions. `menuBehaviour.ts` disables arrow-key menuitem navigation for this role, and `useButtonPressCloses` keeps the same press from closing the popover and toggling it open again. Wrap the panel in `FocusTrap` from the shared `focus-trap-react` package and return focus to the opener on close. For `escapeDeactivates`, use the native `stopPropagation` helper from `src/app/lib/keyboard.ts`. In a plugin, check `!(event.defaultPrevented || event.isComposing)` inline and call `event.stopPropagation()` when accepting Escape so it does not dismiss a parent overlay too. Deactivating `FocusTrap` does not unmount the `PopOut` panel, so clear the popover's open state when accepting Escape or an outside press. Do this in `onDeactivate` or, as `kit/PickerPopover.tsx` does, when returning `true` from `escapeDeactivates` or `clickOutsideDeactivates`.
- **Custom floating surface:** Use `Surface` for cards, notices, or custom panels. If a button toggles a trapped popover, have `FocusTrap`'s `clickOutsideDeactivates` return false for the opener and `allowOutsideClick` return true for it, so the button handles the toggle once. Scroll an inner container, not the surface itself, to keep the specular `::before` glass rim in place. `kit/PickerPopover.tsx` is an internal in-app pattern for anchoring a dialog on a `Surface`, not an SDK import.
- **Modals and sheets:** Use `ActionDialog` for a quick form or confirmation, `FormSheet` for a responsive inspector or sheet, and `ModalLayer` for a custom modal.

New app dialog interiors use `KitButton`, `TextField` / `TextAreaField`, and `SheetActions` for grouped actions.
The dialog-interior architecture test checks JSX inside known shells and frames, including `CreateDialogFrame`, `SecurityDialog`, and `RoomDialogFrame`.
It follows two named JSX component hops (shell → content → view), then only same-file helpers.
It keeps the existing restrictions on dialog action groups and the remaining dialog buttons, without applying those dialog-specific checks to unrelated parts of a page.
Use `type="submit"` for a shared action that submits a form, since the shared `KitButton`, `IconButton`, `Chip` and `MenuItem` default to `type="button"` when rendering buttons.

### Touch spacing

On coarse pointers, the `Switch` button reserves 44 × 44 CSS px in layout without an extra hit layer; its track remains compact and follows Page Zoom.
`SettingTile` reserves the same space for a lone trailing button without layering a second hit area over `KitButton` or the self-sized `Switch`.
A group of controls still owns its own spacing; account for the actual reach of each control, including clipping at scroll edges and minimum Page Zoom.

### Compact confirmation and alert dialogs

Use `<SheetActions layout="stacked">` for full-width actions. Put the affirmative action first in DOM order (`tone="critical" fill="Solid"` for destructive actions, `tone="primary"` otherwise), then `Cancel` (`tone="neutral"`). An alert with only an acknowledgement stacks that one button.

Give destructive or consequential confirmations a safe `initialFocus`, such as a ref to Cancel, so opening the dialog never focuses the confirm button. Keep the default inline `SheetActions` for forms, pickers and sheets.

### Quick form in an ActionDialog

```tsx
import { useState } from 'react';
import { ActionDialog } from './app/ui/ActionDialog';
import { KitButton } from './app/ui/kit/Button';
import { SheetActions } from './app/ui/kit/PropertyList';
import { TextField } from './app/ui/kit/TextField';

export function RenameDialog({
  onClose,
  onRename,
}: {
  onClose: () => void;
  onRename: (name: string) => void;
}) {
  const [name, setName] = useState('');
  return (
    <ActionDialog label="Rename board" busy={false} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim()) onRename(name.trim());
        }}
      >
        <TextField
          label="Board name"
          value={name}
          required
          onChange={(event) => setName(event.currentTarget.value)}
        />
        <SheetActions>
          <KitButton onClick={onClose}>Cancel</KitButton>
          <KitButton type="submit" tone="primary" disabled={!name.trim()}>
            Rename
          </KitButton>
        </SheetActions>
      </form>
    </ActionDialog>
  );
}
```

For a custom dialog, place a `Dialog` or `Modal` inside a named `ModalLayer`. If you use `Modal`, give it an explicit viewport-bounded size (for example, `blockSize: 'min(85dvb, 40rem)'`). The folds `Modal` defaults to `height: 100%`, which does not size it against the viewport inside `ModalLayer`'s content-sized wrapper.

### Responsive property inspector

```tsx
import { useState } from 'react';
import { FormSheet } from './app/ui/kit/FormSheet';
import { KitButton } from './app/ui/kit/Button';
import { PropertyList, PropertyRow, SectionLabel, SheetActions } from './app/ui/kit/PropertyList';
import { Select } from './app/ui/kit/Select';

export function BoardInspector({ onClose }: { onClose: () => void }) {
  const [stage, setStage] = useState('planned');
  return (
    <FormSheet
      title="Trail inspector"
      closeLabel="Close inspector"
      placement="side"
      onClose={onClose}
      footer={
        <SheetActions>
          <KitButton onClick={onClose}>Done</KitButton>
        </SheetActions>
      }
    >
      <SectionLabel>Properties</SectionLabel>
      <PropertyList>
        <PropertyRow label="Stage">
          <Select
            ariaLabel="Stage"
            value={stage}
            onChange={setStage}
            options={[
              { value: 'planned', label: 'Planned' },
              { value: 'done', label: 'Done' },
            ]}
          />
        </PropertyRow>
      </PropertyList>
    </FormSheet>
  );
}
```

### Actions, non-modal panes, and status cards

Use `KitButton` from `kit/Button` (`Button` in `@mindroom/client-sdk/ui`) for actions, and use a link for navigation.
Use the app's `InlineAction` for a command inside prose, such as retrying a load from its status message.
Use `tone="primary"` for the main action, the default neutral tone for secondary actions, `fill="None"` for a ghost action, and `tone="critical"` for destructive actions.
Use `tone="warning"` or `tone="success"` for status actions, `size="lg"` or `size="xl"` for larger faces, and `pill` or `fullWidth` only when the surrounding layout calls for them.
On coarse pointers, `KitButton` reserves at least 44 × 44 CSS px on its native root while the painted face follows Page Zoom.
Do not use a bare Folds `Chip` as a button.
For pills and tags, use `Chip` from `glass/GlassPrimitives` with an explicit variant, such as
`variant="SurfaceVariant"`, `variant="Secondary"`, or `variant="Critical"`.

An in-flight submission pane or sub-view is not necessarily a modal. Use `Header` from
`glass/GlassPrimitives` with `SheetTitleBar` from `DialogChrome.css` for the pane title.
On phones, use the native-only `PhoneBackButton` from `ui/page/PhoneBackButton`. On wider screens
and in plugins, use a glass `IconButton` with `Icons.ArrowLeft`, an accessible label, and a
directional icon that mirrors in RTL.
Do not use a bare text "Back" chip.

Pair the in-flight message (`role="status"`) with a Folds `Spinner`; the text should say what
is happening without relying on the animation. Use a Quiet Glass `Surface` for a floating status
card, or a subtle bordered card for status inside a pane, to set it apart from the surrounding
content without making it look like a modal.

### Plugin SDK

Declare `mindroomClientPlugin.apiVersion: 90` or newer when using `Switch`, `Checkbox` or `Line`.
Declare version 91 or newer when using the new `Button` size or tone options, `pill`, or `fullWidth`.
Plugin lint directs Folds control and overlay imports, including `Button`, and polymorphic Folds control targets to the SDK.
Use SDK components instead of direct JSX buttons, inputs, selects, textareas and dialogs in production, except literal `type="file"` inputs and justified specialized targets.
The [client plugin guide](../client-plugins.md) describes the SDK boundary and compatibility.

```tsx
import { ActionDialog, Button, SheetActions, TextField } from '@mindroom/client-sdk/ui';

export function CreateNote({ onClose }: { onClose: () => void }) {
  return (
    <ActionDialog label="New note" busy={false} onClose={onClose}>
      <TextField label="Note title" />
      <SheetActions>
        <Button onClick={onClose}>Close</Button>
      </SheetActions>
    </ActionDialog>
  );
}
```

## Interactive gallery

With Vite running, open `/e2e/fixtures/quiet-glass-kit.html?theme=midnight`. Swap `midnight` for any theme name, add `&dir=rtl`, or use a 390 × 844 viewport to try the bottom sheet. The fixture uses only example data and does not need a Matrix account.

## Specialized targets

Keep native or low-level markup for interactions whose geometry and behavior is not that of a standard control, such as a calendar cell, waveform scrubber, media gesture surface, or hidden keyboard capture.
For a specialized target that needs a guarded intrinsic field or polymorphic Folds layout element, explain the exception on the element itself.
`mindroom/no-raw-button` rejects literal JSX button openings in production, including inside shared UI.
For a native button that owns specialized behavior, put `eslint-disable-next-line mindroom/no-raw-button -- <reason>` immediately above its opening and name the contract that needs that host.
Do not suppress a file, bypass the rule with a polymorphic host, or add a second paint or hit area to a specialized control.
Check the control's focus, hit area, wrapping and keyboard behavior before changing its owner.
Use `OverlayLayer` inside native owners with a specialized focus or dismissal policy, such as media viewers; for an ordinary modal use `ModalLayer` or `ActionDialog`.
