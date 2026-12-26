import { englishCatalog, type LocaleTree } from '../i18n/englishResources';
import {
  DESTINATION_DEFINITIONS,
  INDIVIDUAL_SETTINGS,
  PLUGIN_DESTINATIONS,
  PLUGIN_ID_PATTERN,
  PLUGIN_PAGE_MAX_TAIL_SEGMENTS,
  PLUGIN_PAGE_SEGMENT_PATTERN,
  destinationParameters,
  isRoomDestination,
  type DestinationDefinition,
  type DestinationPlatform,
} from './destinationDefinitions';
import {
  DESTINATION_SCHEME,
  formatDestinationUrl,
  isDestinationPath,
  type DestinationParams,
} from './destinationUrl';

const PLATFORMS: readonly DestinationPlatform[] = ['web', 'desktop', 'ios', 'android'];
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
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
  return text;
};

const words = (value: string) => value.toLowerCase().match(/[a-z\d]+/g) ?? [];
const scope = (id: string) => (isRoomDestination(id) ? 'room' : 'global');
const metadata = (id: string, def: DestinationDefinition, fixed?: DestinationParams) => {
  const title = lookup(def.labelKey);
  return {
    kind: def.kind,
    scope: scope(id),
    title,
    description: lookup(def.descriptionKey),
    keywords: [...new Set(words(`${title} ${id} ${lookup(def.keywordsKey)}`))].sort(compare),
    auto_openable: true,
    params: destinationParameters(id, def).map((spec) => {
      const value = fixed?.[spec.name];
      return value === undefined ? spec : { ...spec, enum: [value] };
    }),
    availability: { platforms: def.platforms ?? PLATFORMS, requires: def.requires ?? [] },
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

const pattern = (
  id: string,
  def: DestinationDefinition,
  segments: Record<string, string>,
  description: string
) => ({
  ...metadata(id, def),
  description,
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
      ...pattern(
        'page/plugin/{pluginId}',
        PLUGIN_DESTINATIONS.plugin_page,
        { pluginId: PLUGIN_ID_PATTERN },
        'Open a static page contributed by an enabled client plugin.'
      ),
      optional_tail_segments: {
        max: PLUGIN_PAGE_MAX_TAIL_SEGMENTS,
        pattern: PLUGIN_PAGE_SEGMENT_PATTERN,
      },
    },
    pattern(
      'room/panel/plugin/{pluginId}/{panelId}',
      PLUGIN_DESTINATIONS.plugin_panel,
      { pluginId: PLUGIN_ID_PATTERN, panelId: PLUGIN_ID_PATTERN },
      'Open a side panel contributed by an enabled client plugin in a room.'
    ),
  ];
  return {
    schema_version: 1,
    scheme: DESTINATION_SCHEME,
    destinations: destinations.sort((a, b) => compare(a.id, b.id)),
    patterns,
  };
}

export const serializeDestinationsCatalog = () =>
  `${JSON.stringify(
    buildDestinationsCatalog(),
    (_name, value: unknown) =>
      typeof value === 'object' && value !== null && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value as Record<string, unknown>).sort(([a], [b]) => compare(a, b))
          )
        : value,
    2
  )}\n`;
