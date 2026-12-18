// `@mindroom/client-sdk/ui`, the client SDK's subpath for plugins whose menus, dialogs, pop-outs,
// rows and text should look like the app's (docs/client-plugins.md "ui"): the app's own
// components, with the app's props, which keep the app's theme, glass and reading direction, text
// as the app renders it, and for a surface a plugin draws itself the app's theme kind, name and
// palette, its screen size, its PDF frame, the motion of the room's side panels and the mark that
// keeps its pinches, with the hook that hands them to it.
// Like `/core` it only grows, and each addition raises CLIENT_PLUGIN_API_VERSION in
// scripts/client-plugins.mjs.
import { useMemo, useSyncExternalStore } from 'react';
import type { Room } from 'matrix-js-sdk';
import { useOptionalClientConfig } from '../app/config/useClientConfig';
import { replaceMatrixUserIdsWithDisplayNames as replaceInApp } from '../app/event-store/threads/threadMessagePreview';
import { ALL_THEME_NAMES, type ThemeName } from '../app/preferences/themeNames';
import { renderLive } from '../app/rich-text/markdown/markdownCore';
import { sanitizeCustomHtml } from '../app/rich-text/sanitize';
import { getAppliedThemePalette, subscribeAppliedTheme } from '../app/theme/appliedTheme';
import { themePalettes } from '../app/theme/colors.css';
import type { ThemePalette } from '../app/theme/themePalette';
import { ThemeKind } from '../app/theme/useTheme';

export type { ThemeName } from '../app/preferences/themeNames';
export type { ThemePalette } from '../app/theme/themePalette';
export {
  Chip,
  Dialog,
  Header,
  IconButton,
  Line,
  Menu,
  MenuItem,
  Modal,
  Surface,
} from '../app/ui/glass/GlassPrimitives';
export { PopOut } from '../app/ui/directional';
export { IconTooltip } from '../app/ui/IconTooltip';
export { MenuEntry, MenuGroup, MenuSwitchEntry } from '../app/ui/MenuEntry';
export { ChoiceMenu, type Choice } from '../app/ui/ChoiceMenu';
export { DialogCloseButton, SheetScrollArea } from '../app/ui/DialogChrome';
export { ActionDialog } from '../app/ui/ActionDialog';
export { BottomSheet, type BottomSheetProps } from '../app/ui/BottomSheet';
export { ModalLayer, type ModalLayerProps, type ModalLayerFocus } from '../app/ui/ModalLayer';
export { KitButton as Button, type KitButtonProps as ButtonProps } from '../app/ui/kit/Button';
export { Checkbox, type CheckboxProps } from '../app/ui/kit/Checkbox';
export { DateField, type DateFieldProps, type DatePreset } from '../app/ui/kit/DateField';
export { FormSheet, type FormSheetProps } from '../app/ui/kit/FormSheet';
export { InlineEditableText, type InlineEditableTextProps } from '../app/ui/kit/InlineEditableText';
export {
  MemberPicker,
  type MemberPickerProps,
  type MemberOption,
} from '../app/ui/kit/MemberPicker';
export { MultiSelect, type MultiSelectProps } from '../app/ui/kit/MultiSelect';
export { NativeSelect, type NativeSelectProps } from '../app/ui/kit/NativeSelect';
export {
  PropertyList,
  PropertyRow,
  SectionLabel,
  SheetActions,
  type PropertyListProps,
  type PropertyRowProps,
  type SectionLabelProps,
  type SheetActionsProps,
} from '../app/ui/kit/PropertyList';
export { Select, type SelectProps, type SelectOption } from '../app/ui/kit/Select';
export { Switch, type SwitchProps } from '../app/ui/kit/Switch';
export { TextAreaField, type TextAreaFieldProps } from '../app/ui/kit/TextAreaField';
export { TextField, type TextFieldProps } from '../app/ui/kit/TextField';
export { NavButton, NavItem, NavItemContent } from '../app/ui/nav/NavItem';
// The app's `Mobile`, `Tablet` or `Desktop`, as it lays out, rendered again when that changes.
export { useScreenSizeContext as useScreenSize } from '../app/lib/hooks/useScreenSize';
export { pdfFrameUrl } from '../app/messages/viewers/pdfFrame';
export { saveFile } from '../app/native/nativeFileSave';
// The attribute that marks an element whose pinches are its own, which the app's page zoom leaves
// to it, the one that marks chrome inside it whose pinches stay the app's, and the hook that marks
// one and hands it those pinches, with their scale and centre.
export {
  PINCH_CHROME_ATTRIBUTE,
  PINCH_SURFACE_ATTRIBUTE,
  usePinchSurface,
} from '../app/theme/usePinchToZoom';
export type { SurfacePinch } from '../app/theme/usePinchToZoom';
// A side panel that draws its own frame moves in and out as the room's panels do: its phase in the
// room's panel place, which waits for it once it registers, and the room's motion of a panel's width.
export { animatePanel, usePanelPresence } from '../app/ui/panels/panelPresence';
export type {
  PanelMotion,
  PanelPhase,
  PanelPresence,
  PanelRegistration,
  PanelSize,
} from '../app/ui/panels/panelPresence';

// The kind of the theme on the page, which the app marks on the root element as it applies one.
const appliedThemeKind = (): ThemeKind =>
  document.documentElement.dataset.themeKind === ThemeKind.Dark ? ThemeKind.Dark : ThemeKind.Light;

/**
 * `light` or `dark`, as the app applies its theme, the person's choice or the system's, rendered
 * again once another kind is on the page.
 */
export const useThemeKind = (): ThemeKind =>
  useSyncExternalStore(subscribeAppliedTheme, appliedThemeKind);

const THEME_NAME_SET: ReadonlySet<string> = new Set(ALL_THEME_NAMES);
const isThemeName = (name: string | undefined): name is ThemeName =>
  name !== undefined && THEME_NAME_SET.has(name);

const appliedThemeName = (): ThemeName => {
  const { themeName } = document.documentElement.dataset;
  return isThemeName(themeName) ? themeName : appliedThemeKind();
};

/**
 * The active theme's name, updated even when switching between themes of the same kind.
 * Falls back to the value of `useThemeKind()` when the root has no recognized theme name.
 */
export const useThemeName = (): ThemeName =>
  useSyncExternalStore(subscribeAppliedTheme, appliedThemeName);

// Vanilla Extract serializes data without its frozen state.
const appliedThemePalette = (): ThemePalette =>
  getAppliedThemePalette() ?? Object.freeze(themePalettes[appliedThemeName()]);

/** The active theme's resolved colours, frozen and shared by all consumers. */
export const useThemePalette = (): ThemePalette =>
  useSyncExternalStore(subscribeAppliedTheme, appliedThemePalette);

/** `html` with only what the app keeps of a message's HTML, under the app's default policy. */
export const sanitizeHtml = (html: string): string => sanitizeCustomHtml(html);

/**
 * The sanitized HTML of `markdown` as the app renders an agent's reply, computed synchronously.
 * Images keep only `mxc://` sources unless `options.imageSource` is given: the plugin's own mapping
 * then decides which other images load, and from where, by returning an absolute `https:` URL
 * without credentials for an image's source, or undefined to drop the image.
 * When `options.commonMarkHtml` is true, the renderer skips the default escaping of line-start
 * HTML comments, declarations, processing instructions, and disallowed tags before Markdown
 * parsing. Raw-text tags such as `<title>` are still escaped before the usual sanitization,
 * and HTML inside code stays literal.
 */
export const useMarkdownHtml = (
  markdown: string,
  options?: {
    imageSource?: (src: string) => string | undefined;
    commonMarkHtml?: boolean;
  }
): string | undefined => {
  // The deployment's link schemes, which the timeline allows in an agent's reply too.
  const schemes = useOptionalClientConfig()?.messageRendering?.additionalAllowedUriSchemes;
  const imageSource = options?.imageSource;
  const commonMarkHtml = options?.commonMarkHtml;
  return useMemo(
    () =>
      sanitizeCustomHtml(renderLive(markdown, commonMarkHtml), {
        additionalAllowedUriSchemes: schemes,
        imageSource,
      }),
    [markdown, schemes, imageSource, commonMarkHtml]
  );
};

// Sanitized HTML drawn as the timeline draws an agent's reply, wide tables in their scroll box.
export { MarkdownContent } from './internal/MarkdownContent';

/**
 * `text` with each Matrix user ID of a member of `room` replaced by their name there, also before
 * trailing punctuation, as the app's thread previews show it; other IDs stay.
 */
export const replaceMatrixUserIdsWithDisplayNames = (room: Room, text: string): string =>
  replaceInApp(room, text);
