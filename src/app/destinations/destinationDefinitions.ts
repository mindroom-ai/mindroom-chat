import type { ParseKeys } from 'i18next';
import { ROOM_SETTING_SECTIONS, RoomSettingsPage } from '../preferences/roomSettingDefinitions';
import {
  SETTINGS,
  SETTINGS_PAGES,
  type SettingDefinition,
  type SettingsPageId,
} from '../preferences/settingsRegistry';
import { CONNECTIONS_VIEWS, type ConnectionsView } from '../routes/pathUtils';
import * as paths from '../routes/paths';
import type { DestinationParams } from './destinationUrl';

export const DESTINATION_PLATFORMS = ['web', 'desktop', 'ios', 'android'] as const;
export type DestinationPlatform = (typeof DESTINATION_PLATFORMS)[number];

export const PALETTE_DESTINATION_MODES = ['all', 'rooms', 'actions', 'messages'] as const;
export const isPaletteDestinationMode = (
  value: unknown
): value is (typeof PALETTE_DESTINATION_MODES)[number] =>
  PALETTE_DESTINATION_MODES.some((mode) => mode === value);

export type DestinationParameter = {
  name: string;
  required: boolean;
  description: string;
  enum?: readonly string[];
  /** Narrow this enum for selected values of one sibling enum parameter. */
  enum_by?: { param: string; values: Readonly<Record<string, readonly string[]>> };
  pattern?: string;
};
export type DestinationWire = {
  legacy_action: 'open_settings' | 'open_panel' | 'show_computer';
  legacy_field?: 'section' | 'panel';
  legacy_value?: string;
};
export type DestinationKind =
  | 'settings_root'
  | 'settings_page'
  | 'setting'
  | 'connections'
  | 'app_page'
  | 'room_panel'
  | 'room_settings_root'
  | 'room_settings_page'
  | 'room_setting'
  | 'room_dialog'
  | 'dialog'
  | 'menu'
  | 'plugin_panel'
  | 'plugin_page';

export type DestinationDefinition = {
  kind: DestinationKind;
  labelKey: ParseKeys;
  descriptionKey?: ParseKeys;
  keywordsKey?: ParseKeys;
  params?: readonly DestinationParameter[];
  aliases?: readonly string[];
  path?: string;
  platforms?: readonly DestinationPlatform[];
  requires?: readonly string[];
  /** False for destinations that generic agent notices must not open. */
  autoOpenable?: boolean;
  wire?: DestinationWire;
};

const optional = (
  name: string,
  description: string,
  validation?: Pick<DestinationParameter, 'enum' | 'enum_by' | 'pattern'>
): DestinationParameter => ({ name, required: false, description, ...validation });

export const ROOM_PARAMS = [
  optional('room', 'Optional target Matrix room ID or alias.', { pattern: '^[!#][^\\s]{1,254}$' }),
  optional('thread', 'Optional target Matrix thread root event ID.', {
    pattern: '^\\$[^\\s]{1,254}$',
  }),
];
const settingParam = (ids: readonly string[]) =>
  optional('setting', 'Focus a specific setting.', { enum: ids });
const connectionsAgent = optional('agent', 'Show this agent by its name.', {
  pattern: '^[A-Za-z0-9_-]{1,128}$',
});
const connectionsServer = optional('server', 'Optional HTTP or HTTPS server origin.', {
  pattern: '^https?://[^\\s/@?#]+/?$',
});
const ROOM_MINDROOM_SETTINGS = ROOM_SETTING_SECTIONS.flatMap(({ settings }) => settings);
export const QUICK_TOUR_STEP_IDS = [
  'conversation',
  'start',
  'reply',
  'title',
  'order',
  'states',
  'resolve',
  'filters',
] as const;
export const TOUR_STEP_IDS = [
  ...QUICK_TOUR_STEP_IDS,
  'snooze',
  'pinAndTag',
  'views',
  'activity',
] as const;
export type TourStepId = (typeof TOUR_STEP_IDS)[number];

const page = (
  path: string,
  labelKey: ParseKeys,
  extras?: Partial<DestinationDefinition>
): DestinationDefinition & { path: string } => ({ kind: 'app_page', ...extras, path, labelKey });

/** The static routes use the same path constants as Router, with no second route table. */
export const APP_PAGE_DESTINATIONS = {
  'page/home': page(paths.HOME_PATH, 'nav.chats'),
  'page/direct': page(paths.DIRECT_PATH, 'commandPalette.actions.goDirect'),
  'page/threads': page(paths.THREADS_PATH, 'nav.threads'),
  'page/activity': page(paths.ACTIVITY_PATH, 'commandPalette.actions.goActivity', {
    params: [optional('tab', 'Show Saved or Reminders.', { enum: ['saved', 'reminders'] })],
  }),
  'page/activity/invites': page(paths.ACTIVITY_INVITES_PATH, 'featureUi.destinations.invites'),
  'page/canvases': page(paths.CANVASES_PATH, 'mindroomUi.canvases.title', {
    requires: ['canvases_enabled'],
  }),
  'page/usage': page(paths.USAGE_PATH, 'nav.usage'),
  'page/audit': page(paths.AUDIT_PATH, 'commandPalette.actions.goAgentActions'),
  'page/explore': page(paths.EXPLORE_PATH, 'nav.exploreCommunity'),
  'page/explore/featured': page(paths.EXPLORE_FEATURED_PATH, 'featureUi.destinations.featured'),
  'page/search': page(paths.HOME_SEARCH_PATH, 'featureUi.destinations.search', {
    params: [
      optional('term', 'Search text.'),
      optional('room', 'Filter to this Matrix room ID.', { pattern: '^![^\\s]{1,254}$' }),
    ],
  }),
  'page/create-room': page(paths.HOME_CREATE_PATH, 'commandPalette.actions.createRoom'),
  'page/join-room': page(paths.HOME_JOIN_PATH, 'featureUi.destinations.joinRoom'),
  'page/direct-create': page(paths.DIRECT_CREATE_PATH, 'featureUi.destinations.directCreate'),
} as const;

const room = (
  kind: 'room_panel' | 'room_dialog' | 'room_settings_page' | 'room_settings_root',
  labelKey: ParseKeys,
  extras?: Partial<DestinationDefinition>
): DestinationDefinition => ({ kind, labelKey, ...extras });
const panel = (label: ParseKeys, extras?: Partial<DestinationDefinition>) =>
  room('room_panel', label, extras);
const roomDialog = (label: ParseKeys, extras?: Partial<DestinationDefinition>) =>
  room('room_dialog', label, extras);
const dialog = (
  labelKey: ParseKeys,
  params?: readonly DestinationParameter[],
  requires?: readonly string[]
): DestinationDefinition => ({ kind: 'dialog', labelKey, params, requires });

export const OVERLAY_DESTINATIONS = {
  'room/panel/members': panel('featureUi.destinations.members', {
    wire: { legacy_action: 'open_panel', legacy_field: 'panel', legacy_value: 'members' },
  }),
  'room/panel/computer': panel('mindroomUi.threads.mindroomRoomViewHeader.showComputer', {
    params: [
      optional('agent', 'A room computer agent name or Matrix user ID.', {
        pattern: '^(?:[A-Za-z0-9_-]{1,128}|@[^\\s:]+:[^\\s]+)$',
      }),
    ],
    requires: ['computer_agent'],
    wire: { legacy_action: 'show_computer' },
  }),
  'room/panel/subagents': panel('mindroomUi.subagents.title', { requires: ['active_subagents'] }),
  'room/panel/canvas': panel('mindroomUi.canvases.canvas', {
    autoOpenable: false,
    params: [
      optional('eventId', 'Open this canvas by its Matrix event ID.', {
        pattern: '^\\$[^\\s]{1,254}$',
      }),
    ],
    requires: ['canvases_enabled', 'conversation_canvas'],
  }),
  'room/panel/workflow': panel('mindroomUi.workflowRun.title', { requires: ['active_workflow'] }),
  'room/settings': room('room_settings_root', 'featureUi.destinations.roomSettings'),
  [`room/settings/${RoomSettingsPage.GeneralPage}`]: room(
    'room_settings_page',
    'featureUi.destinations.general'
  ),
  [`room/settings/${RoomSettingsPage.MindroomPage}`]: room(
    'room_settings_page',
    'featureUi.destinations.mindroom',
    {
      params: [settingParam(ROOM_MINDROOM_SETTINGS.map(({ key }) => key))],
    }
  ),
  [`room/settings/${RoomSettingsPage.MembersPage}`]: room(
    'room_settings_page',
    'featureUi.destinations.members'
  ),
  [`room/settings/${RoomSettingsPage.PermissionsPage}`]: room(
    'room_settings_page',
    'featureUi.destinations.permissions'
  ),
  [`room/settings/${RoomSettingsPage.EmojisStickersPage}`]: room(
    'room_settings_page',
    'featureUi.destinations.emojisStickers'
  ),
  [`room/settings/${RoomSettingsPage.DeveloperToolsPage}`]: room(
    'room_settings_page',
    'settings.nav.developerTools'
  ),
  'room/dialog/triggers': roomDialog('featureUi.destinations.triggers', {
    params: [optional('triggerId', 'Focus this trigger by its ID.')],
    requires: ['mindroom_room'],
  }),
  'room/dialog/schedules': roomDialog('featureUi.destinations.schedules', {
    requires: ['mindroom_room'],
  }),
  'room/dialog/pins': roomDialog('featureUi.destinations.pins'),
  'room/dialog/invite': roomDialog('mindroomUi.threads.mindroomRoomViewHeader.invite', {
    requires: ['invite'],
  }),
  'room/dialog/jump-to-time': roomDialog('featureUi.destinations.jumpToTime'),
  'room/dialog/new-sub-room': roomDialog('featureUi.subRooms.newSubRoom', {
    requires: ['new_sub_room'],
  }),
  'dialog/command-palette': dialog('featureUi.destinations.commandPalette', [
    optional('mode', 'Choose what to find.', { enum: PALETTE_DESTINATION_MODES }),
    optional('query', 'Prefill the search field.'),
  ]),
  'dialog/shortcuts': dialog('featureUi.destinations.shortcuts'),
  'dialog/tour': dialog('tour.help.fullTour', [
    optional('level', 'Choose the tour length.', { enum: ['quick', 'full'] }),
    optional('step', 'Start at this step.', {
      enum: TOUR_STEP_IDS,
      enum_by: { param: 'level', values: { quick: QUICK_TOUR_STEP_IDS } },
    }),
  ]),
  'dialog/create-room': dialog('commandPalette.actions.createRoom'),
  'dialog/create-space': dialog('nav.createSpace'),
  'dialog/desktop-access': dialog('featureUi.desktopAccess.settings.sectionTitle', undefined, [
    'desktop_access',
  ]),
  'menu/help': { kind: 'menu', labelKey: 'featureUi.destinations.help' },
} as const satisfies Record<string, DestinationDefinition>;

const settingsAvailability: Partial<
  Record<SettingsPageId, Pick<DestinationDefinition, 'platforms' | 'requires'>>
> = {
  'apple-watch': { platforms: ['ios'] },
  plugins: { requires: ['plugins_enabled'] },
  thisMac: { platforms: ['desktop'], requires: ['desktop_features'] },
  'mindroom.local-mindroom': { requires: ['local_mindroom'] },
  'server-accounts': { requires: ['server_admin'] },
};

// The original Chat notice reader (before Settings was regrouped in 6ea8e44a51) accepted
// exactly these sections. Later page IDs are not a promise of a legacy downgrade.
const LEGACY_SETTINGS_SECTIONS: ReadonlySet<string> = new Set([
  'general',
  'account',
  'notifications',
  'devices',
  'emojis-stickers',
  'developer',
  'about',
]);

export const SETTINGS_DESTINATIONS = {
  settings: {
    kind: 'settings_root',
    labelKey: 'settings.title',
    params: [settingParam(SETTINGS.map(({ id }) => id))],
  } satisfies DestinationDefinition,
  ...Object.fromEntries(
    SETTINGS_PAGES.map((page) => {
      const aliases = 'aliases' in page ? page.aliases : [];
      const legacySection = [page.id, ...aliases].find((id) => LEGACY_SETTINGS_SECTIONS.has(id));
      return [
        `settings/${page.id}`,
        {
          kind: 'settings_page',
          labelKey: page.labelKey,
          aliases: aliases.map((alias) => `settings/${alias}`),
          params: [
            settingParam(
              (SETTINGS as readonly SettingDefinition[])
                .filter(({ page: owner }) => owner === page.id)
                .map(({ id }) => id)
            ),
          ],
          ...(legacySection && {
            wire: {
              legacy_action: 'open_settings',
              legacy_field: 'section',
              legacy_value: legacySection,
            },
          }),
          ...settingsAvailability[page.id],
        } satisfies DestinationDefinition,
      ] as const;
    })
  ),
};

const CONNECTION_LABELS = {
  overview: 'settings.general.connections.sectionTitle',
  agents: 'featureUi.destinations.agents',
  models: 'featureUi.destinations.models',
  keys: 'featureUi.destinations.keys',
  contacts: 'featureUi.destinations.contacts',
  apps: 'featureUi.destinations.apps',
} as const satisfies Record<ConnectionsView, ParseKeys>;

export const CONNECTION_DESTINATIONS = Object.fromEntries(
  CONNECTIONS_VIEWS.map((view) => [
    `connections/${view}`,
    {
      kind: 'connections',
      labelKey: CONNECTION_LABELS[view],
      aliases: view === 'overview' ? ['connections'] : [],
      params:
        view === 'agents' || view === 'keys'
          ? [connectionsAgent, connectionsServer]
          : [connectionsServer],
    } satisfies DestinationDefinition,
  ])
);

export const PLUGIN_ID_PATTERN = '^[a-z0-9][a-z0-9-]{0,63}$';
export const PLUGIN_PAGE_SEGMENT_PATTERN = '^[a-z0-9][a-z0-9._-]{0,63}$';
export const PLUGIN_PAGE_MAX_TAIL_SEGMENTS = 3;
export const PLUGIN_DESTINATIONS = {
  plugin_panel: {
    kind: 'plugin_panel',
    labelKey: 'featureUi.destinations.pluginPanel',
    requires: ['plugin_enabled'],
  },
  plugin_page: {
    kind: 'plugin_page',
    labelKey: 'featureUi.destinations.pluginPage',
    requires: ['plugin_enabled'],
  },
} as const satisfies Record<string, DestinationDefinition>;

export const DESTINATION_DEFINITIONS: Readonly<Record<string, DestinationDefinition>> = {
  ...APP_PAGE_DESTINATIONS,
  ...OVERLAY_DESTINATIONS,
  ...SETTINGS_DESTINATIONS,
  ...CONNECTION_DESTINATIONS,
};

export const isRoomDestination = (id: string): boolean => id.startsWith('room/');

export const destinationParameters = (
  id: string,
  def: DestinationDefinition
): readonly DestinationParameter[] => [
  ...(def.params ?? []),
  ...(isRoomDestination(id) ? ROOM_PARAMS : []),
];

export const parameterEnum = (spec: DestinationParameter, params: DestinationParams) => {
  const constraint = spec.enum_by;
  const key = constraint && params[constraint.param];
  return constraint && key !== undefined && Object.hasOwn(constraint.values, key)
    ? constraint.values[key]
    : spec.enum;
};

export const INDIVIDUAL_SETTINGS = [
  ...(SETTINGS as readonly SettingDefinition[]).map((setting) => ({
    id: setting.id,
    destination: `settings/${setting.page}`,
    kind: 'setting' as const,
    labelKey: setting.labelKey,
    descriptionKey: setting.descriptionKey,
    keywordsKey: setting.keywordsKey,
    advanced: setting.advanced,
  })),
  ...ROOM_MINDROOM_SETTINGS.map((setting) => ({
    id: setting.key,
    destination: 'room/settings/mindroom',
    kind: 'room_setting' as const,
    labelKey: setting.label,
    descriptionKey: setting.description,
    keywordsKey: undefined,
    advanced: undefined,
  })),
];
