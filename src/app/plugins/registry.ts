import type { ComponentType, RefObject } from 'react';
import type { Room } from 'matrix-js-sdk';
import { isRecord } from '../lib/isRecord';
import { registerCallTranscriptActions, type CallTranscriptAction } from './callTranscriptActions';
import { isHeaderAction, type HeaderAction } from './headerActions';
import { isConversationCover, type ConversationCover } from './conversationCovers';
import type { HistoricalActivityEvent, HistoricalActivityMatch } from './historicalActivity';
import type { MessageBodyFormatter } from './messageBodyFormatters';
import { isMessageLink, type MessageLink } from './messageLinks';
import type { MessageDecorationProps } from './messageDecoration';
import type { MessageRenderer } from './messageRenderers';
import type { PluginPage } from './pluginPages';
import { pluginEntries, type PluginEntry } from './pluginEntries';
import { isRelatedAttachmentKey } from './relatedAttachmentKey';
import { isSidePanel, type SidePanel } from './sidePanels';
import { isPluginRailTab, type PluginRailTab } from './railTabs';
import { isPluginRoomAction, type PluginRoomAction } from './roomActions';
import { isPluginSlashCommand, type PluginSlashCommand } from './slashCommands';
import { isThreadCardBadge, type ThreadCardBadge } from './threadCardBadges';
import { isThreadDetail, type ThreadDetail } from './threadDetails';
import { registerPluginTranslations, type PluginTranslations } from './pluginTranslations';

/**
 * A component shown under the room header, given the open room and the header's element (its row
 * and the slot), which it may read and listen on, never change; it renders there or nothing.
 */
export type RoomHeaderSlotComponent = ComponentType<{
  room: Room;
  headerRef: RefObject<HTMLElement | null>;
}>;

/**
 * A control in the open thread's banner, given the thread's room and the ID of its root, which the
 * server confirmed; it renders there, icon-sized, or nothing.
 */
export type ThreadHeaderSlotComponent = ComponentType<{ room: Room; threadId: string }>;

/** The signed-in account's public identity, without session or device data. */
export type AccountAvatarBadgeProps = { userId: string; displayName: string };

export type AccountMenuSlotProps = AccountAvatarBadgeProps & { closeMenu: () => void };

/** What the entry module of a client plugin exports by default: its contributions, by kind. */
export type ClientPlugin = {
  conversationCovers?: readonly ConversationCover[];
  /** Original content keys that group related files with a text message (SDK 84). */
  relatedAttachmentKeys?: readonly string[];
  messageRenderers?: readonly MessageRenderer[];
  messageBodyFormatters?: readonly MessageBodyFormatter[];
  /** Pure, synchronous opt-in to historical notices (SDK 87) or a join line (SDK 88). */
  matchHistoricalActivity?: (event: HistoricalActivityEvent) => HistoricalActivityMatch;
  pages?: readonly PluginPage[];
  railTabs?: readonly PluginRailTab[];
  /** Deletes what the plugin keeps for `userId` outside its storage (`pluginStorage.ts`). */
  forgetAccount?: (userId: string) => void | Promise<void>;
  /** Components mounted for the signed-in account, independent of room, page and rail (SDK 89). */
  accountSlot?: readonly ComponentType[];
  /** Noninteractive mark for the signed-in account's avatar (SDK 92). */
  accountAvatarBadge?: readonly ComponentType<AccountAvatarBadgeProps>[];
  /**
   * Inline, non-portaled content alongside the native account menu items (SDK 92).
   * The contribution unmounts when the menu closes.
   * For a dialog or sheet, pass state to an independent owner such as `accountSlot`, call
   * `closeMenu()`, then open the external overlay from that owner.
   */
  accountMenuSlot?: readonly ComponentType<AccountMenuSlotProps>[];
  /** Decorations on trusted text answers in the full timeline (SDK 92). */
  messageDecoration?: readonly ComponentType<MessageDecorationProps>[];
  roomHeaderSlot?: readonly RoomHeaderSlotComponent[];
  sidePanels?: readonly SidePanel[];
  headerActions?: readonly HeaderAction[];
  slashCommands?: readonly PluginSlashCommand[];
  roomActions?: readonly PluginRoomAction[];
  messageLinks?: readonly MessageLink[];
  threadCardBadges?: readonly ThreadCardBadge[];
  callTranscriptActions?: readonly CallTranscriptAction[];
  threadDetails?: readonly ThreadDetail[];
  threadHeaderSlot?: readonly ThreadHeaderSlotComponent[];
  translations?: PluginTranslations;
};

/** A plugin of this build; `tag` (`<id>@<version>`) names it in logs and error reports. */
export type RegisteredPlugin = {
  readonly id: string;
  readonly tag: string;
  readonly displayName: string;
  readonly description?: string;
  readonly defaultEnabled: boolean;
  readonly conversationCovers: readonly ConversationCover[];
  readonly relatedAttachmentKeys?: readonly string[];
  readonly messageRenderers: readonly MessageRenderer[];
  readonly messageBodyFormatters: readonly MessageBodyFormatter[];
  readonly matchHistoricalActivity?: ClientPlugin['matchHistoricalActivity'];
  readonly pages: readonly PluginPage[];
  readonly railTabs: readonly PluginRailTab[];
  readonly forgetAccount?: ClientPlugin['forgetAccount'];
  readonly accountSlot?: readonly ComponentType[];
  readonly accountAvatarBadge?: ClientPlugin['accountAvatarBadge'];
  readonly accountMenuSlot?: ClientPlugin['accountMenuSlot'];
  readonly messageDecoration?: ClientPlugin['messageDecoration'];
  readonly roomHeaderSlot: readonly RoomHeaderSlotComponent[];
  readonly sidePanels: readonly SidePanel[];
  readonly headerActions: readonly HeaderAction[];
  readonly slashCommands: readonly PluginSlashCommand[];
  readonly roomActions: readonly PluginRoomAction[];
  readonly messageLinks: readonly MessageLink[];
  readonly threadCardBadges: readonly ThreadCardBadge[];
  readonly callTranscriptActions: readonly CallTranscriptAction[];
  readonly threadDetails: readonly ThreadDetail[];
  readonly threadHeaderSlot: readonly ThreadHeaderSlotComponent[];
};

const optionalText = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

/** Formats a kebab-case plugin ID into Title Case when no explicit display name is provided. */
const formatPluginId = (id: string): string =>
  id
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');

/** Checks unchecked plugin entries here so the registry does not import the formatter hook. */
export const isMessageBodyFormatter = (value: unknown): value is MessageBodyFormatter =>
  isRecord(value) && typeof value.format === 'function';

const registerRailTabs = (value: unknown): readonly PluginRailTab[] => {
  const tabs = new Map<string, PluginRailTab>();
  if (Array.isArray(value)) {
    for (const tab of value) {
      if (isPluginRailTab(tab) && !tabs.has(tab.id)) tabs.set(tab.id, Object.freeze({ ...tab }));
    }
  }
  return Object.freeze([...tabs.values()]);
};

// Each entry has its own boundary, so invalid components only fail in their own slot.
const frozenComponentList = <T>(value: unknown): readonly T[] =>
  Object.freeze(Array.isArray(value) ? [...value] : []);

const register = ({
  id,
  version,
  name,
  description,
  defaultEnabled,
  plugin,
}: PluginEntry): RegisteredPlugin => {
  const displayName = optionalText(name) ?? formatPluginId(id);
  const trimmedDescription = optionalText(description);
  const source = isRecord(plugin) ? plugin : undefined;
  const attachmentKeys = source?.relatedAttachmentKeys;
  const renderers = source?.messageRenderers;
  const matchHistoricalActivity = source?.matchHistoricalActivity;
  const formatters = source?.messageBodyFormatters;
  const pages = source?.pages;
  const tabs = source?.railTabs;
  const accountSlot = source?.accountSlot;
  const accountAvatarBadge = source?.accountAvatarBadge;
  const accountMenuSlot = source?.accountMenuSlot;
  const messageDecoration = source?.messageDecoration;
  const headerSlot = source?.roomHeaderSlot;
  const panels = source?.sidePanels;
  const actions = source?.headerActions;
  const covers = source?.conversationCovers;
  const commands = source?.slashCommands;
  const roomActions = source?.roomActions;
  const links = source?.messageLinks;
  const badges = source?.threadCardBadges;
  const details = source?.threadDetails;
  const threadSlot = source?.threadHeaderSlot;
  registerPluginTranslations(id, source?.translations);
  return Object.freeze<RegisteredPlugin>({
    id,
    tag: `${id}@${version}`,
    displayName,
    ...(trimmedDescription !== undefined ? { description: trimmedDescription } : {}),
    defaultEnabled: defaultEnabled !== false,
    relatedAttachmentKeys: Object.freeze(
      Array.isArray(attachmentKeys)
        ? [...new Set(attachmentKeys.filter(isRelatedAttachmentKey))]
        : []
    ),
    // The build does not type-check plugins: anything but a list of renderers counts as none.
    messageRenderers: Object.freeze(
      Array.isArray(renderers)
        ? renderers.filter((renderer) => isRecord(renderer) && typeof renderer.match === 'function')
        : []
    ),
    messageBodyFormatters: Object.freeze(
      Array.isArray(formatters) ? formatters.filter(isMessageBodyFormatter) : []
    ),
    matchHistoricalActivity:
      typeof matchHistoricalActivity === 'function'
        ? (matchHistoricalActivity as ClientPlugin['matchHistoricalActivity'])
        : undefined,
    pages: Object.freeze(
      Array.isArray(pages)
        ? pages.filter(
            (page) => isRecord(page) && typeof page.path === 'string' && !!page.Component
          )
        : []
    ),
    // Keep each mounted tab's hook fixed, even if the plugin mutates its contribution.
    railTabs: registerRailTabs(tabs),
    forgetAccount:
      typeof source?.forgetAccount === 'function'
        ? (source.forgetAccount.bind(source) as ClientPlugin['forgetAccount'])
        : undefined,
    accountSlot: frozenComponentList(accountSlot),
    accountAvatarBadge: frozenComponentList(accountAvatarBadge),
    accountMenuSlot: frozenComponentList(accountMenuSlot),
    messageDecoration: frozenComponentList(messageDecoration),
    roomHeaderSlot: frozenComponentList(headerSlot),
    sidePanels: Object.freeze(Array.isArray(panels) ? panels.filter(isSidePanel) : []),
    headerActions: Object.freeze(Array.isArray(actions) ? actions.filter(isHeaderAction) : []),
    conversationCovers: Object.freeze(
      Array.isArray(covers) ? covers.filter(isConversationCover) : []
    ),
    slashCommands: Object.freeze(
      Array.isArray(commands) ? commands.filter(isPluginSlashCommand) : []
    ),
    roomActions: Object.freeze(
      Array.isArray(roomActions) ? roomActions.filter(isPluginRoomAction) : []
    ),
    messageLinks: Object.freeze(Array.isArray(links) ? links.filter(isMessageLink) : []),
    threadCardBadges: Object.freeze(Array.isArray(badges) ? badges.filter(isThreadCardBadge) : []),
    callTranscriptActions: registerCallTranscriptActions(source?.callTranscriptActions),
    threadDetails: Object.freeze(Array.isArray(details) ? details.filter(isThreadDetail) : []),
    threadHeaderSlot: frozenComponentList(threadSlot),
  });
};

/** Whether the address of this page load turns every plugin off. */
const pluginsOff = (): boolean =>
  typeof window !== 'undefined' &&
  // A test's stand-in window may have no location.
  new URLSearchParams(window.location?.search).get('plugins') === 'off';

/**
 * The plugins of this build, in the order MINDROOM_CLIENT_PLUGINS lists them, built and frozen when
 * this module loads; none for a load whose address has `?plugins=off`. src/index.tsx loads it first,
 * so a redirect (to sign in, say) cannot drop that parameter before it is read.
 */
export const registeredPlugins: readonly RegisteredPlugin[] = Object.freeze(
  pluginsOff() ? [] : pluginEntries.map(register)
);
