import type { MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import {
  getAgentTrustVersion,
  isTrustedMindroomAgent,
} from '../../matrix/protocol/agentTrustStore';
import { getActiveSession } from '../../matrix/session/sessions';

/**
 * Thread tag types, parsers, and builders for `com.mindroom.thread.tags` room state.
 *
 * Supported read formats:
 * - Legacy per-thread state: `state_key = "$threadRootId"`, `content = { tags: { ... } }`
 * - Canonical per-tag state: `state_key = "[\"$threadRootId\",\"tag\"]"`, `content = { ... }`
 *
 * All writes should use the canonical per-tag format.
 */

export const MINDROOM_THREAD_TAGS_EVENT = 'com.mindroom.thread.tags';
export const RESOLVED_TAG = 'resolved';
export const SNOOZED_TAG = 'snoozed';
export const MAX_TAG_LENGTH = 50;
const PERSISTED_TAG_NAME = /^[a-z0-9-]{1,50}$/;
const ISO_8601_PATTERN =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/;
const aggregatedThreadTagEventsCache = new WeakMap<
  MatrixEvent[],
  { version: number; tags: Map<string, ThreadTagsContent> }
>();

const isLifecycleTag = (name: string): boolean => name === RESOLVED_TAG || name === SNOOZED_TAG;

export type TagMetadata = {
  set_by: string;
  set_at: string;
  note?: string;
  data?: Record<string, unknown>;
};

export type ThreadTagsContent = {
  tags: Record<string, TagMetadata>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
  if (!isRecord(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** A backend draft-only reopen that retains only its provenance. */
export const isDraftReopenTombstone = (content: unknown): boolean => {
  if (!isPlainRecord(content)) return false;
  const keys = Object.keys(content);
  if (keys.length !== 1 || keys[0] !== 'com.mindroom.turn_restrictions') return false;

  const restrictions = content['com.mindroom.turn_restrictions'];
  if (!isPlainRecord(restrictions)) return false;
  const fields = Object.keys(restrictions);
  return (
    fields.length === 2 &&
    fields.includes('denied') &&
    fields.includes('no_tools') &&
    Array.isArray(restrictions.denied) &&
    restrictions.denied.length === 0 &&
    restrictions.no_tools === true
  );
};

/** A canonical tag removal, with or without draft-reopen provenance. */
export const isThreadTagTombstone = (content: unknown): boolean =>
  (isPlainRecord(content) && Object.keys(content).length === 0) || isDraftReopenTombstone(content);

const normalizeNonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
};

const normalizePersistedTagName = (value: unknown): string | undefined => {
  const normalized = normalizeNonEmptyString(value)?.toLowerCase();
  if (!normalized || !PERSISTED_TAG_NAME.test(normalized)) {
    return undefined;
  }
  return normalized;
};

const requirePersistedTagName = (value: string): string => {
  const normalized = normalizePersistedTagName(value);
  if (!normalized) {
    throw new Error(`Invalid thread tag name: ${value}`);
  }
  return normalized;
};

export const normalizeSetAt = (value: unknown): string | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return undefined;

    const normalized = date.toISOString();
    return ISO_8601_PATTERN.test(normalized) ? normalized : undefined;
  }

  if (
    typeof value !== 'string' ||
    !ISO_8601_PATTERN.test(value) ||
    Number.isNaN(Date.parse(value))
  ) {
    return undefined;
  }

  return value;
};

const normalizeNote = (value: unknown): string | undefined | null => {
  if (value == null) return undefined;
  if (typeof value !== 'string') return null;

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
};

const normalizeData = (value: unknown): Record<string, unknown> | undefined | null => {
  if (value == null) return undefined;
  if (!isRecord(value)) return null;

  return { ...value };
};

const parseTagMetadata = (value: unknown): TagMetadata | null => {
  if (!isRecord(value)) return null;

  const setBy = normalizeNonEmptyString(value.set_by);
  const setAt = normalizeSetAt(value.set_at);
  const note = normalizeNote(value.note);
  const data = normalizeData(value.data);
  if (!setBy || !setAt || note === null || data === null) {
    return null;
  }

  return {
    set_by: setBy,
    set_at: setAt,
    ...(note !== undefined ? { note } : {}),
    ...(data !== undefined ? { data } : {}),
  };
};

const sortTags = (tags: Record<string, TagMetadata>): Record<string, TagMetadata> =>
  Object.fromEntries(Object.entries(tags).sort(([left], [right]) => left.localeCompare(right)));

/**
 * Parse raw state event content into a typed ThreadTagsContent.
 * Returns empty tags for invalid or missing content.
 */
export const parseThreadTagsContent = (content: unknown): ThreadTagsContent => {
  if (!isRecord(content) || !isRecord(content.tags)) {
    return { tags: {} };
  }

  const parsedTags: Record<string, TagMetadata> = {};
  Object.entries(content.tags).forEach(([tagName, value]) => {
    const normalizedTagName = normalizePersistedTagName(tagName);
    const metadata = parseTagMetadata(value);
    if (!normalizedTagName || !metadata) {
      return;
    }

    parsedTags[normalizedTagName] = metadata;
  });

  return { tags: parsedTags };
};

type ParsedPerTagStateKey = Readonly<{ threadRootId: string; tagName: string }>;

const PER_TAG_STATE_KEY_CACHE_LIMIT = 4096;
const parsedPerTagStateKeyCache = new Map<string, ParsedPerTagStateKey | null>();

/**
 * Parse a canonical per-tag state key: `["$threadRootId","tag"]`.
 */
export const parsePerTagStateKey = (stateKey: string): ParsedPerTagStateKey | null => {
  // Legacy keys are plain `$eventId` strings; skip JSON.parse (and SyntaxError) for non-arrays.
  if (stateKey.trimStart().charCodeAt(0) !== 91) {
    return null;
  }

  const cached = parsedPerTagStateKeyCache.get(stateKey);
  if (cached !== undefined) {
    return cached;
  }

  let result: ParsedPerTagStateKey | null = null;
  try {
    const parsed: unknown = JSON.parse(stateKey);
    if (Array.isArray(parsed) && parsed.length === 2) {
      const threadRootId = normalizeNonEmptyString(parsed[0]);
      const tagName = normalizePersistedTagName(parsed[1]);
      if (threadRootId && threadRootId.startsWith('$') && tagName) {
        result = Object.freeze({ threadRootId, tagName });
      }
    }
  } catch {
    result = null;
  }

  if (parsedPerTagStateKeyCache.size >= PER_TAG_STATE_KEY_CACHE_LIMIT) {
    parsedPerTagStateKeyCache.clear();
  }
  parsedPerTagStateKeyCache.set(stateKey, result);
  return result;
};

/**
 * Build a canonical per-tag state key with compact JSON formatting.
 */
export const buildPerTagStateKey = (threadRootId: string, tagName: string): string =>
  JSON.stringify([threadRootId, requirePersistedTagName(tagName)]);

/**
 * Parse flat per-tag event content into TagMetadata.
 * Tombstones and malformed content return null.
 */
export const parsePerTagContent = (content: unknown): TagMetadata | null => {
  if (isThreadTagTombstone(content)) {
    return null;
  }

  return parseTagMetadata(content);
};

/**
 * Build flat wire content for one canonical per-tag state event.
 */
export const buildPerTagEventContent = (
  userId: string,
  note?: string,
  data?: Record<string, unknown>,
  setAt = new Date().toISOString()
): TagMetadata => {
  const normalizedNote = normalizeNote(note);
  const normalizedData = normalizeData(data);

  return {
    set_by: userId,
    set_at: setAt,
    ...(normalizedNote != null ? { note: normalizedNote } : {}),
    ...(normalizedData != null ? { data: normalizedData } : {}),
  };
};

/**
 * Merge legacy per-thread events with canonical per-tag records for one room.
 * Per-tag tombstones remove legacy tags, and per-tag records override legacy data.
 *
 * A tag keeps the person its `set_by` names only when the event's sender is that person or a
 * MindRoom agent on the active account's homeserver, which tags for the person it acts for; any
 * other sender is named instead, and an event without a sender counts for nothing. The active
 * account changes only with a new client, whose events are new objects, so the caches keyed on
 * the events stay right.
 */
export const aggregateThreadTagEvents = (events: MatrixEvent[]): Map<string, ThreadTagsContent> => {
  const version = getAgentTrustVersion(events[0]?.getRoomId?.());
  const cached = aggregatedThreadTagEventsCache.get(events);
  if (cached?.version === version) return cached.tags;

  const legacyTagsByThread = new Map<string, Record<string, TagMetadata>>();
  const perTagRecordsByThread = new Map<string, Record<string, TagMetadata>>();
  const perTagTombstonesByThread = new Map<string, Set<string>>();
  const viewerId = getActiveSession()?.userId;

  events.forEach((event) => {
    const stateKey = event.getStateKey();
    const sender = event.getSender();
    if (typeof stateKey !== 'string' || !sender) {
      return;
    }
    const fromAgent = isTrustedMindroomAgent(sender, viewerId, event.getRoomId?.());
    const attribute = (tag: TagMetadata): TagMetadata =>
      fromAgent ? tag : { ...tag, set_by: sender };

    const parsedStateKey = parsePerTagStateKey(stateKey);
    if (parsedStateKey === null) {
      const legacyTags = Object.entries(parseThreadTagsContent(event.getContent()).tags);
      if (legacyTags.length > 0) {
        legacyTagsByThread.set(
          stateKey,
          Object.fromEntries(legacyTags.map(([name, tag]) => [name, attribute(tag)]))
        );
      }
      return;
    }

    const { threadRootId, tagName } = parsedStateKey;
    const content = event.getContent();

    if (isThreadTagTombstone(content)) {
      const tombstones = perTagTombstonesByThread.get(threadRootId) ?? new Set<string>();
      tombstones.add(tagName);
      perTagTombstonesByThread.set(threadRootId, tombstones);
      return;
    }

    const record = parseTagMetadata(content);
    if (!record) {
      return;
    }

    const threadRecords = perTagRecordsByThread.get(threadRootId) ?? {};
    threadRecords[tagName] = attribute(record);
    perTagRecordsByThread.set(threadRootId, threadRecords);
  });

  const mergedThreadRootIds = new Set<string>([
    ...legacyTagsByThread.keys(),
    ...perTagRecordsByThread.keys(),
    ...perTagTombstonesByThread.keys(),
  ]);

  const aggregated = new Map<string, ThreadTagsContent>();
  Array.from(mergedThreadRootIds)
    .sort()
    .forEach((threadRootId) => {
      const mergedTags = { ...(legacyTagsByThread.get(threadRootId) ?? {}) };

      perTagTombstonesByThread.get(threadRootId)?.forEach((tagName) => {
        delete mergedTags[tagName];
      });

      Object.assign(mergedTags, perTagRecordsByThread.get(threadRootId));

      if (Object.keys(mergedTags).length > 0) {
        aggregated.set(threadRootId, { tags: sortTags(mergedTags) });
      }
    });

  aggregatedThreadTagEventsCache.set(events, { version, tags: aggregated });
  return aggregated;
};

/**
 * Get display tags (all tags except the reserved "resolved" and "snoozed" tags).
 */
export const getDisplayTags = (content: ThreadTagsContent): string[] =>
  Object.keys(content.tags).filter((name) => !isLifecycleTag(name));

/**
 * Check if a thread is resolved.
 */
export const isThreadResolved = (content: ThreadTagsContent, pinned = false): boolean =>
  !pinned && RESOLVED_TAG in content.tags;

/**
 * Collect unique tag names from multiple thread tag events, excluding "resolved".
 */
export const collectAvailableTags = (
  allTagContents: ThreadTagsContent[],
  currentTags: Record<string, TagMetadata>
): string[] => {
  const seen = new Set<string>();
  allTagContents.forEach((content) => {
    Object.keys(content.tags).forEach((name) => {
      if (!isLifecycleTag(name) && !(name in currentTags)) {
        seen.add(name);
      }
    });
  });
  return Array.from(seen).sort();
};

/**
 * Normalize a tag name: trim whitespace and lowercase.
 */
export const normalizeTagName = (input: string): string => input.trim().toLowerCase();

/**
 * Validate a tag name. Returns true if the name is valid for use.
 */
export const isValidTagName = (name: string): boolean => {
  const normalized = normalizeTagName(name);
  return (
    normalized.length > 0 &&
    normalized.length <= MAX_TAG_LENGTH &&
    !isLifecycleTag(normalized) &&
    PERSISTED_TAG_NAME.test(normalized)
  );
};
