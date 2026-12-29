import { englishCatalog, type LocaleTree } from '../i18n/englishResources';
import { isRecord } from '../lib/isRecord';
import { formatShortcut, type ShortcutId } from '../shortcuts/shortcuts';
import { agentGuideGroups, agentGuides, destinationDescriptions } from './agentGuides';
import {
  DESTINATION_DEFINITIONS,
  DESTINATION_PLATFORMS,
  INDIVIDUAL_SETTINGS,
  PLUGIN_DESTINATIONS,
  destinationParameters,
  isRoomDestination,
  type DestinationDefinition,
} from './destinationDefinitions';
import {
  PLUGIN_ID_PATTERN,
  PLUGIN_PAGE_MAX_TAIL_SEGMENTS,
  PLUGIN_PAGE_SEGMENT_PATTERN,
} from './destinationPath';
import {
  DESTINATION_SCHEME,
  formatDestinationUrl,
  isDestinationPath,
  type DestinationParams,
} from './destinationUrl';

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const crossPlatformShortcut = (id: ShortcutId) => {
  const other = formatShortcut(id, false);
  const apple = formatShortcut(id, true);
  return other === apple ? other : `${other} or ${apple}`;
};
const publicInterpolation = new Map([
  ['sendKey', 'Ctrl/Cmd'],
  ['shortcut', crossPlatformShortcut('palette')],
  ['helpShortcut', crossPlatformShortcut('help')],
  ['voiceKey', formatShortcut('voiceRecord', false)],
]);

const lookup = (key: string | undefined): string => {
  if (!key) return '';
  const text = key
    .split('.')
    .reduce<string | LocaleTree | undefined>(
      (node, part) => (typeof node === 'object' ? node[part] : undefined),
      englishCatalog
    );
  if (typeof text !== 'string' || !text.trim())
    throw new Error(`Missing destination translation: ${key}`);
  // The Settings UI fills these examples from the signed-in account. The public label omits them.
  return text
    .replace(/ \("\{\{(?:username|userId)\}\}"\)/g, '')
    .replace(/\{\{([^{}]+)\}\}/g, (_match, name: string) => {
      const value = publicInterpolation.get(name);
      if (value === undefined)
        throw new Error(`Unresolved public interpolation in ${key}: ${name}`);
      return value;
    });
};

const descriptions = destinationDescriptions(lookup);

const words = (value: string) => value.toLowerCase().match(/[a-z\d]+/g) ?? [];
const metadata = (id: string, def: DestinationDefinition, fixed?: DestinationParams) => {
  const title = lookup(def.labelKey);
  const scope = isRoomDestination(id) ? 'room' : 'global';
  return {
    kind: def.kind,
    scope,
    title,
    description: fixed ? lookup(def.descriptionKey) : (descriptions[id] ?? ''),
    keywords: [...new Set(words(`${title} ${id} ${lookup(def.keywordsKey)}`))].sort(compare),
    auto_openable: def.autoOpenable ?? true,
    params: destinationParameters(id, def).map((spec) => {
      const value = fixed?.[spec.name];
      return value === undefined ? spec : { ...spec, enum: [value] };
    }),
    availability: {
      platforms: def.platforms ?? DESTINATION_PLATFORMS,
      requires: def.requires ?? [],
    },
  };
};

const entry = (
  id: string,
  def: DestinationDefinition,
  fixed?: DestinationParams,
  advanced?: boolean
) => {
  const url = formatDestinationUrl(id, fixed);
  return {
    ...metadata(id, def, fixed),
    id: url.slice(DESTINATION_SCHEME.length),
    target_destination: id,
    aliases: fixed ? [] : (def.aliases ?? []).filter(isDestinationPath),
    url,
    ...(fixed ? { fixed_params: fixed } : {}),
    ...(advanced ? { advanced: true } : {}),
    ...(def.wire && !fixed ? { wire: def.wire } : {}),
  };
};

const pattern = (id: string, def: DestinationDefinition, segments: Record<string, string>) => ({
  ...metadata(id, def),
  id,
  url_template: `${DESTINATION_SCHEME}${id}`,
  segments,
});

/** Static declarations only; enabled plugins and per-account or deployment state never enter this document. */
export function buildDestinationsCatalog() {
  const destinations = Object.entries(DESTINATION_DEFINITIONS).map(([id, definition]) =>
    entry(id, definition)
  );
  for (const setting of INDIVIDUAL_SETTINGS) {
    const parent = DESTINATION_DEFINITIONS[setting.destination];
    if (!parent) throw new Error(`No destination for ${setting.id}`);
    destinations.push(
      entry(
        setting.destination,
        { ...parent, ...setting },
        { setting: setting.id },
        setting.advanced
      )
    );
  }
  const patterns = [
    {
      ...pattern('page/plugin/{pluginId}', PLUGIN_DESTINATIONS.plugin_page, {
        pluginId: PLUGIN_ID_PATTERN,
      }),
      optional_tail_segments: {
        max: PLUGIN_PAGE_MAX_TAIL_SEGMENTS,
        pattern: PLUGIN_PAGE_SEGMENT_PATTERN,
      },
    },
    pattern('room/panel/plugin/{pluginId}/{panelId}', PLUGIN_DESTINATIONS.plugin_panel, {
      pluginId: PLUGIN_ID_PATTERN,
      panelId: PLUGIN_ID_PATTERN,
    }),
  ];
  for (const id of Object.keys(descriptions)) {
    if (
      !Object.hasOwn(DESTINATION_DEFINITIONS, id) &&
      !patterns.some((pattern) => pattern.id === id)
    )
      throw new Error(`Remove the description for unknown destination ${id} from agentGuides.ts`);
  }
  return {
    schema_version: 1,
    scheme: DESTINATION_SCHEME,
    destinations: destinations.sort((a, b) => compare(a.id, b.id)),
    patterns,
    guide_groups: agentGuideGroups(lookup),
    guides: agentGuides(lookup, crossPlatformShortcut).sort((a, b) => compare(a.id, b.id)),
  };
}

export const serializeDestinationsCatalog = () =>
  `${JSON.stringify(
    buildDestinationsCatalog(),
    (_name, value: unknown) =>
      isRecord(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => compare(a, b)))
        : value,
    2
  )}\n`;
