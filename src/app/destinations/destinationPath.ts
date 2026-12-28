const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// Neither URL normalization nor form decoding should silently remove these characters.
// eslint-disable-next-line no-control-regex
const unsafe = /[\\\u0000-\u001f\u007f-\u009f\uD800-\uDFFF]/u;

export const isDestinationSegment = (value: string): boolean => SEGMENT.test(value);
export const hasUnsafeDestinationCharacters = (value: string): boolean => unsafe.test(value);

export const destinationPathSegments = (path: unknown): string[] | undefined => {
  if (typeof path !== 'string' || path.length > 389 || hasUnsafeDestinationCharacters(path))
    return undefined;
  const segments = path.split('/');
  return segments.length <= 6 && segments.every(isDestinationSegment) ? segments : undefined;
};

export const isDestinationPath = (path: unknown): path is string => !!destinationPathSegments(path);

export const PLUGIN_ID_PATTERN = '^[a-z0-9][a-z0-9-]{0,63}$';
export const PLUGIN_PAGE_SEGMENT_PATTERN = '^[a-z0-9][a-z0-9._-]{0,63}$';
export const PLUGIN_PAGE_MAX_TAIL_SEGMENTS = 3;
const PLUGIN_ID = new RegExp(PLUGIN_ID_PATTERN);
const PLUGIN_PAGE_SEGMENT = new RegExp(PLUGIN_PAGE_SEGMENT_PATTERN);

/** Resolves validated path segments without bringing the registry into plugin startup. */
export function parsePluginDestination(parts: readonly string[] | undefined) {
  if (!parts) return undefined;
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
    return { kind: 'plugin_panel' as const, plugin: { id: pluginId, target: panelId } };
  }
  if (scope !== 'page' || family !== 'plugin' || !category || !PLUGIN_ID.test(category))
    return undefined;
  const tail = parts.slice(3);
  if (
    tail.length <= PLUGIN_PAGE_MAX_TAIL_SEGMENTS &&
    tail.every((part) => PLUGIN_PAGE_SEGMENT.test(part))
  ) {
    return { kind: 'plugin_page' as const, plugin: { id: category, target: tail.join('/') } };
  }
  return undefined;
}
