import { INLINE_MEDIA_CONTENT_KEY, isMessageMetadataKey } from './metadata';

// Says that this event's own file holds the message, so it is never inherited from another edit.
const LONG_TEXT_KEY = 'io.mindroom.long_text';

/**
 * Client-only, never sent: when the edit that carries a borrowed stream status was sent. Kept
 * beside the status in resolved content, so it is never inherited on its own.
 */
export const STREAM_STATUS_TS_KEY = 'io.mindroom.stream_status_ts';

/** Cache-only replacement unsigned data: the source event ID for each folded metadata field. */
export const CACHED_EDIT_METADATA_DONORS_KEY = 'io.mindroom.cached_edit_metadata_donors';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export const getCachedEditMetadataDonors = (
  unsigned: unknown
): Record<string, unknown> | undefined => {
  const donors = isRecord(unsigned) ? unsigned[CACHED_EDIT_METADATA_DONORS_KEY] : undefined;
  return isRecord(donors) ? donors : undefined;
};

export const isCopyableEditMetadataKey = (key: string): boolean =>
  isMessageMetadataKey(key) &&
  key !== LONG_TEXT_KEY &&
  key !== STREAM_STATUS_TS_KEY &&
  key !== INLINE_MEDIA_CONTENT_KEY;

export const copyResolvedEditMetadata = (
  resolvedContent: Record<string, unknown>,
  sources: ReadonlyArray<Record<string, unknown> | undefined>
): void => {
  sources.forEach((source) => {
    if (!source) return;

    const newContent = isRecord(source['m.new_content']) ? source['m.new_content'] : undefined;
    [newContent, source].forEach((metadataSource) => {
      if (!metadataSource) return;

      Object.entries(metadataSource).forEach(([key, value]) => {
        if (resolvedContent[key] !== undefined || !isCopyableEditMetadataKey(key)) return;
        resolvedContent[key] = value;
      });
    });
  });
};
