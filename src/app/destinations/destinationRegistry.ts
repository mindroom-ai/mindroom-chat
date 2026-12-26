import type { ParseKeys } from 'i18next';
import type { MatrixEvent } from 'matrix-js-sdk';
import { getMxIdLocalPart } from '../lib/matrixIds';
import {
  isSettingsPageShown,
  getSettingDefinition,
  resolveSettingsPageId,
  type SettingsContext,
  type SettingsPageId,
  type SettingsPageRequest,
} from '../preferences/settingsRegistry';
import {
  CONNECTIONS_VIEWS,
  getConnectionsPath,
  withSearchParam,
  type ConnectionsView,
} from '../routes/pathUtils';
import { areDestinationParams, isDestinationPath, type DestinationParams } from './destinationUrl';
import {
  APP_PAGE_DESTINATIONS,
  DESTINATION_DEFINITIONS,
  OVERLAY_DESTINATIONS,
  PLUGIN_DESTINATIONS,
  PLUGIN_ID_PATTERN,
  PLUGIN_PAGE_MAX_TAIL_SEGMENTS,
  PLUGIN_PAGE_SEGMENT_PATTERN,
  destinationParameters,
  isRoomDestination,
  parameterEnum,
  type DestinationDefinition,
  type DestinationPlatform,
} from './destinationDefinitions';

export type DestinationId =
  | keyof typeof APP_PAGE_DESTINATIONS
  | keyof typeof OVERLAY_DESTINATIONS
  | 'settings'
  | `settings/${SettingsPageRequest}`
  | 'connections'
  | `connections/${ConnectionsView}`
  | `room/panel/plugin/${string}/${string}`
  | `page/plugin/${string}`;
export type NonNavigableReason =
  'mutation' | 'sensitive' | 'ephemeral' | 'matrix-route' | 'ingress';
export type DestinationBinding =
  { id: DestinationId; params?: DestinationParams } | { excluded: NonNavigableReason };
/** A present `threadId: undefined` binds to the room timeline, not the ambient thread. */
export type DestinationSource = { roomId?: string; threadId?: string };
export type DestinationRequest = {
  destination: string;
  params?: DestinationParams;
  source?: DestinationSource;
  /** App chrome may update the current page rather than adding a history entry. */
  replace?: boolean;
  /** Message activations return to the source rather than the page's ordinary parent. */
  returnToOrigin?: boolean;
  /** A trusted notice or chrome action's Settings request identity. */
  settingsRequestId?: string;
  /** Legacy chrome may show another room's settings over the current view. */
  roomSettingsInPlace?: boolean;
  /** An existing Room menu's contextual search, not part of the shareable URL contract. */
  searchSpaceId?: string;
  /** Local chrome search text, not part of the shareable URL contract. */
  searchEverywhere?: string;
  /** The existing profile and slash-command DM action supply a recipient, not shareable. */
  directRecipient?: string;
  /** Internal create-space entry point preference, not a shareable link parameter. */
  navigateOnCreate?: boolean;
  /** A validated canvas notice that may not be in the room's in-memory timeline. */
  canvasEvent?: MatrixEvent;
  /** The Canvases page presents its selected canvas across the room. */
  fillCanvas?: boolean;
  /** Existing explicit UI affordances may keep their opener for focus return. */
  opener?: HTMLButtonElement;
} & ({ initiator?: 'user' } | { initiator: 'agent'; senderAgentUserId: string });

export type ResolvedDestination = {
  ok: true;
  id: string;
  params: DestinationParams;
  definition: DestinationDefinition;
  labelKey: ParseKeys;
  settingPage?: SettingsPageId;
  plugin?: { id: string; target: string };
  path?: string;
};
export type DestinationError =
  | 'unknown'
  | 'invalid'
  | 'platform'
  | 'unavailable'
  | 'roomRequired'
  | 'roomUnavailable'
  | 'pluginUnavailable'
  | 'permission'
  | 'agentScope'
  | 'locked';
export type DestinationResolution = ResolvedDestination | { ok: false; code: DestinationError };

const ALIASES = new Map(
  Object.entries(DESTINATION_DEFINITIONS).flatMap(([id, definition]) =>
    (definition.aliases ?? []).map((alias) => [alias, id] as const)
  )
);
const PLUGIN_ID = new RegExp(PLUGIN_ID_PATTERN);
const PLUGIN_PAGE_SEGMENT = new RegExp(PLUGIN_PAGE_SEGMENT_PATTERN);

function resolvePlugin(parts: readonly string[]) {
  const [scope, family, category, pluginId, panelId] = parts;
  if (
    scope === 'room' &&
    family === 'panel' &&
    category === 'plugin' &&
    parts.length === 5 &&
    pluginId &&
    panelId &&
    PLUGIN_ID.test(pluginId) &&
    PLUGIN_ID.test(panelId)
  ) {
    return {
      definition: PLUGIN_DESTINATIONS.plugin_panel,
      plugin: { id: pluginId, target: panelId },
    };
  }
  const tail = parts.slice(3);
  if (
    scope === 'page' &&
    family === 'plugin' &&
    category &&
    PLUGIN_ID.test(category) &&
    tail.length <= PLUGIN_PAGE_MAX_TAIL_SEGMENTS &&
    tail.every((part) => PLUGIN_PAGE_SEGMENT.test(part))
  ) {
    return {
      definition: PLUGIN_DESTINATIONS.plugin_page,
      plugin: { id: category, target: tail.join('/') },
    };
  }
  return undefined;
}

function connectionsServerOrigin(value: string): string | undefined {
  if (!/^https?:\/\/[^\s/@?#\\]+\/?$/.test(value)) return undefined;
  try {
    const url = new URL(value);
    return !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash
      ? url.origin
      : undefined;
  } catch {
    return undefined;
  }
}

export function resolveDestination(
  destination: string,
  params: DestinationParams = {}
): DestinationResolution {
  if (!areDestinationParams(params)) return { ok: false, code: 'invalid' };
  let id = ALIASES.get(destination) ?? destination;
  if (!isDestinationPath(id)) return { ok: false, code: 'invalid' };
  const setting = params.setting === undefined ? undefined : getSettingDefinition(params.setting);
  if (id === 'settings' && setting) id = `settings/${setting.page}`;
  const pluginTarget = resolvePlugin(id.split('/'));
  const definition: DestinationDefinition | undefined = Object.hasOwn(DESTINATION_DEFINITIONS, id)
    ? DESTINATION_DEFINITIONS[id]
    : pluginTarget?.definition;
  if (!definition) return { ok: false, code: 'unknown' };
  const accepted = destinationParameters(id, definition);
  if (accepted.some((spec) => spec.required && !Object.hasOwn(params, spec.name)))
    return { ok: false, code: 'invalid' };
  for (const [name, value] of Object.entries(params)) {
    const param = accepted.find((entry) => entry.name === name);
    if (!param) return { ok: false, code: 'invalid' };
    const allowed = parameterEnum(param, params);
    if (
      (allowed && !allowed.includes(value)) ||
      (param.pattern && !new RegExp(param.pattern, 'u').test(value))
    ) {
      return { ok: false, code: 'invalid' };
    }
  }
  const server = params.server === undefined ? undefined : connectionsServerOrigin(params.server);
  if (params.server !== undefined && server === undefined) return { ok: false, code: 'invalid' };
  const view = CONNECTIONS_VIEWS.find((candidate) => id === `connections/${candidate}`);
  const path = view
    ? getConnectionsPath(view, { server, agent: params.agent })
    : definition.path &&
      withSearchParam(
        definition.path,
        id === 'page/search' ? { term: params.term, rooms: params.room } : params
      );
  return {
    ok: true,
    id,
    params,
    definition,
    path,
    settingPage: resolveSettingsPageId(id.slice('settings/'.length)),
    plugin: pluginTarget?.plugin,
    labelKey: setting?.labelKey ?? definition.labelKey,
  };
}

export type DestinationAvailabilityContext = {
  platform: DestinationPlatform;
  settings: SettingsContext;
  request: DestinationRequest;
  controlling?: boolean;
};

/** A short name never replaces a trusted agent's Matrix identity. */
export const matchesComputerAgentIdentifier = (userId: string, identifier: string): boolean =>
  userId === identifier || getMxIdLocalPart(userId)?.replace(/^mindroom_/, '') === identifier;

/** Checks that do not require a mounted room or a supplied plugin. */
export function evaluateDestinationAvailability(
  target: ResolvedDestination,
  context: DestinationAvailabilityContext
): DestinationError | undefined {
  const { definition, settingPage, params, id } = target;
  const { request, platform, settings, controlling } = context;
  if (request.initiator === 'agent') {
    // The dedicated Canvas notice carries a validated event out of band, never as a URL parameter.
    if (definition.autoOpenable === false && !(id === 'room/panel/canvas' && request.canvasEvent))
      return 'unavailable';
    if (
      isRoomDestination(id) &&
      (!request.source?.roomId ||
        (params.room !== undefined && params.room !== request.source.roomId) ||
        (params.thread !== undefined && params.thread !== request.source.threadId))
    )
      return 'agentScope';
    if (
      id === 'room/panel/computer' &&
      params.agent !== undefined &&
      !matchesComputerAgentIdentifier(request.senderAgentUserId, params.agent)
    )
      return 'agentScope';
    if (controlling) return 'locked';
  }
  if (definition.platforms && !definition.platforms.includes(platform)) return 'platform';
  if (settingPage && !isSettingsPageShown(settingPage, settings))
    return settingPage === 'server-accounts' ? 'permission' : 'unavailable';
  if (settingPage && params.setting && getSettingDefinition(params.setting)?.hidden?.(settings))
    return 'unavailable';
  if (id === 'dialog/desktop-access' && !settings.desktopAccess) return 'platform';
  return undefined;
}

export const destinationReasonKey = (code: DestinationError): ParseKeys =>
  `featureUi.destinations.${code}`;
