import type { EventAttachmentOwner } from './eventAttachments';
import { IEncryptedFile } from '../types/common';
import { THREAD_FORK_KEY } from './threadFork';
import { MID_TURN_MODE_KEY } from './midTurn';
import { SUBMISSION_CONTENT_KEY } from './submission';
import { THREAD_MODEL_KEY } from './threadModel';
import { INLINE_MEDIA_CONTENT_KEY } from './metadata';
import { hasToolPositions } from './toolPositions';

const LONG_TEXT_TAG = 'io.mindroom.long_text';
const LONG_TEXT_V2_ENCODING = 'matrix_event_content_json';
const TOOL_TRACE_TAG = 'io.mindroom.tool_trace';
const MAIN_EVENT_SNAPSHOT_KEY = '<== MAIN_EVENT ==>';
const REPLACEMENT_EVENT_SNAPSHOT_KEY_REG = /^<== REPLACEMENT_EVENT_(\d+) ==>$/;

// Bounded LRU of completed sidecars per owner. Pending downloads have their own map.
const MAX_CACHED_LONG_TEXTS = 32;
let longTextHydrationCache = new WeakMap<object, Map<string, Record<string, unknown>>>();
// In-flight downloads, coalesced per (owner, identity): a thread open loading
// its last rows' long texts before its first paint (threadOpenFirstPaint.ts)
// and any number of concurrently mounting rows share ONE fetch per sidecar
// instead of racing duplicates. Entries are removed on settle, so a failed
// fetch stays retryable; only completed parses are cached.
let longTextInflight = new WeakMap<
  object,
  Map<string, Promise<Record<string, unknown> | undefined>>
>();
const longTextHydrationListeners = new WeakMap<object, Set<() => void>>();

const notifyLongTextHydration = (cacheOwner: object) => {
  const listeners = longTextHydrationListeners.get(cacheOwner);
  if (!listeners) return;
  [...listeners].forEach((listener) => {
    if (listeners.has(listener)) listener();
  });
};

export const subscribeLongTextHydration = (
  cacheOwner: object,
  listener: () => void
): (() => void) => {
  let listeners = longTextHydrationListeners.get(cacheOwner);
  if (!listeners) {
    listeners = new Set();
    longTextHydrationListeners.set(cacheOwner, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && longTextHydrationListeners.get(cacheOwner) === listeners) {
      longTextHydrationListeners.delete(cacheOwner);
    }
  };
};

export type LongTextSource = {
  owner?: EventAttachmentOwner;
  previewContent: Record<string, unknown>;
  mxcUri: string;
  encryptedFile?: IEncryptedFile;
  isV2ContentJson: boolean;
};

export type LongTextSidecarTextLoader = (source: LongTextSource) => Promise<string>;

export const getLongTextSourceIdentity = (source: LongTextSource): string =>
  JSON.stringify({
    encryptedFile: source.encryptedFile,
    isV2ContentJson: source.isV2ContentJson,
    mxcUri: source.mxcUri,
  });

const getLongTextCache = (owner: object): Map<string, Record<string, unknown>> => {
  const existing = longTextHydrationCache.get(owner);
  if (existing) return existing;

  const cache = new Map<string, Record<string, unknown>>();
  longTextHydrationCache.set(owner, cache);
  return cache;
};

const getLongTextInflight = (
  owner: object
): Map<string, Promise<Record<string, unknown> | undefined>> => {
  const existing = longTextInflight.get(owner);
  if (existing) return existing;

  const inflight = new Map<string, Promise<Record<string, unknown> | undefined>>();
  longTextInflight.set(owner, inflight);
  return inflight;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const isMxc = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('mxc://');

const asEncryptedFile = (value: unknown): IEncryptedFile | undefined => {
  if (!isRecord(value) || !isMxc(value.url)) return undefined;
  return value as unknown as IEncryptedFile;
};

const isLongTextV2Meta = (meta: unknown): boolean =>
  isRecord(meta) && meta.version === 2 && meta.encoding === LONG_TEXT_V2_ENCODING;

const looksLikeMessageContent = (value: Record<string, unknown>): boolean => {
  if (
    typeof value.msgtype === 'string' ||
    typeof value.body === 'string' ||
    typeof value.formatted_body === 'string'
  ) {
    return true;
  }

  const newContent = isRecord(value['m.new_content']) ? value['m.new_content'] : undefined;
  if (!newContent) return false;

  return (
    typeof newContent.msgtype === 'string' ||
    typeof newContent.body === 'string' ||
    typeof newContent.formatted_body === 'string'
  );
};

const asMessageContent = (value: unknown): Record<string, unknown> | undefined => {
  if (!isRecord(value)) return undefined;
  return looksLikeMessageContent(value) ? value : undefined;
};

const getEventContentFromRecord = (value: unknown): Record<string, unknown> | undefined => {
  if (!isRecord(value)) return undefined;

  const replacementContent =
    isRecord(value.unsigned) &&
    isRecord(value.unsigned['m.relations']) &&
    isRecord(value.unsigned['m.relations']['m.replace'])
      ? value.unsigned['m.relations']['m.replace'].content
      : undefined;

  return asMessageContent(replacementContent) ?? asMessageContent(value.content);
};

const extractMessageContentFromSidecarPayload = (
  payload: Record<string, unknown>
): Record<string, unknown> | undefined => {
  const directContent = asMessageContent(payload) ?? asMessageContent(payload.content);
  if (directContent) return directContent;

  const replacementEventCandidates = Object.entries(payload)
    .map(([key, value]) => {
      const match = key.match(REPLACEMENT_EVENT_SNAPSHOT_KEY_REG);
      if (!match) return undefined;
      return {
        sequence: Number(match[1]),
        content: getEventContentFromRecord(value),
      };
    })
    .filter(
      (
        candidate
      ): candidate is {
        sequence: number;
        content: Record<string, unknown> | undefined;
      } => candidate !== undefined
    )
    .sort((a, b) => b.sequence - a.sequence);

  const replacementContent = replacementEventCandidates
    .map((candidate) => candidate.content)
    .find((candidate): candidate is Record<string, unknown> => candidate !== undefined);
  if (replacementContent) return replacementContent;

  return getEventContentFromRecord(payload[MAIN_EVENT_SNAPSHOT_KEY]);
};

const getLongTextCandidates = (content: Record<string, unknown>): Record<string, unknown>[] => {
  const newContent = isRecord(content['m.new_content']) ? content['m.new_content'] : undefined;
  return newContent ? [newContent, content] : [content];
};

export const hasLongTextMetadata = (content: Record<string, unknown>): boolean =>
  getLongTextCandidates(content).some((candidate) => isRecord(candidate[LONG_TEXT_TAG]));

const getLongTextSourceFromCandidate = (
  previewContent: Record<string, unknown>
): LongTextSource | undefined => {
  const meta = previewContent[LONG_TEXT_TAG];
  if (!isLongTextV2Meta(meta)) return undefined;

  const encryptedFile = asEncryptedFile(previewContent.file);
  const mxcUri = encryptedFile?.url ?? (isMxc(previewContent.url) ? previewContent.url : undefined);

  if (!mxcUri) return undefined;

  return {
    previewContent,
    mxcUri,
    encryptedFile,
    isV2ContentJson: true,
  };
};

export const withToolTraceFallback = (
  content: Record<string, unknown>,
  ...fallbackSources: Array<Record<string, unknown> | undefined>
): Record<string, unknown> => {
  if (content[TOOL_TRACE_TAG] !== undefined) return content;

  const fallbackSource = fallbackSources.find(
    (source) => source?.[TOOL_TRACE_TAG] !== undefined && !hasToolPositions(source)
  );
  if (!fallbackSource) return content;

  return {
    ...content,
    [TOOL_TRACE_TAG]: fallbackSource[TOOL_TRACE_TAG],
  };
};

export const clearLongTextHydrationCache = () => {
  longTextHydrationCache = new WeakMap();
  longTextInflight = new WeakMap();
};

/** How a long text was read from its sidecar file; MindRoom's own reader is stricter than Chat's. */
export type LongTextSidecarFacts = {
  /** The file was the message content itself, the only shape MindRoom reads. */
  topLevelContent: boolean;
  bytes: number;
};

const SIDECAR_FACTS = Symbol('mindroomLongTextSidecarFacts');

export const getLongTextSidecarFacts = (
  content: Record<string, unknown>
): LongTextSidecarFacts | undefined =>
  (content as Record<symbol, LongTextSidecarFacts | undefined>)[SIDECAR_FACTS];

export const parseLongTextJsonSidecar = (
  rawSidecar: string
): Record<string, unknown> | undefined => {
  try {
    const parsed = JSON.parse(rawSidecar);
    if (!isRecord(parsed)) return undefined;
    const content = extractMessageContentFromSidecarPayload(parsed);
    if (content) {
      // Not enumerable, so the facts never reach rendering, copies, or JSON.
      Object.defineProperty(content, SIDECAR_FACTS, {
        value: {
          topLevelContent: content === parsed,
          bytes: new TextEncoder().encode(rawSidecar).length,
        } satisfies LongTextSidecarFacts,
      });
    }
    return content;
  } catch {
    return undefined;
  }
};

const normalizeHydratedContent = (
  hydratedContent: Record<string, unknown>
): Record<string, unknown> => {
  if (!isRecord(hydratedContent['m.new_content'])) return hydratedContent;

  const newContent = hydratedContent['m.new_content'];
  const newContentHasMessageShape =
    typeof newContent.msgtype === 'string' ||
    typeof newContent.body === 'string' ||
    typeof newContent.formatted_body === 'string';

  if (!newContentHasMessageShape) return hydratedContent;

  const normalizedContent: Record<string, unknown> = { ...newContent };
  // A version-3 trace places its calls in the text of its own layer, and the fallback's text is
  // not the replacement's: with `placeholder_body` it would stand in for all of the replacement.
  const fallbackPositions = hasToolPositions(hydratedContent);

  Object.entries(hydratedContent).forEach(([key, value]) => {
    if (normalizedContent[key] !== undefined) return;
    if ((key === TOOL_TRACE_TAG && fallbackPositions) || key === INLINE_MEDIA_CONTENT_KEY) return;
    if (key === 'm.mentions' || key.startsWith('io.mindroom.') || key.startsWith('com.mindroom.')) {
      normalizedContent[key] = value;
    }
  });

  if (typeof normalizedContent.body !== 'string' && typeof hydratedContent.body === 'string') {
    normalizedContent.body = hydratedContent.body;
  }
  if (
    typeof normalizedContent.formatted_body !== 'string' &&
    typeof hydratedContent.formatted_body === 'string'
  ) {
    normalizedContent.formatted_body = hydratedContent.formatted_body;
  }
  if (
    typeof normalizedContent.msgtype !== 'string' &&
    typeof hydratedContent.msgtype === 'string'
  ) {
    normalizedContent.msgtype = hydratedContent.msgtype;
  }

  return normalizedContent;
};

export const getLongTextSource = (content: Record<string, unknown>): LongTextSource | undefined => {
  const candidates = getLongTextCandidates(content);
  for (const candidate of candidates) {
    const source = getLongTextSourceFromCandidate(candidate);
    if (!source) continue;

    return {
      ...source,
      previewContent:
        candidate === content
          ? source.previewContent
          : withToolTraceFallback(source.previewContent, content),
    };
  }
  return undefined;
};

export const getLongTextMxcUri = (content: Record<string, unknown>): string | undefined =>
  getLongTextSource(content)?.mxcUri;

/**
 * Plaintext budget for content sent as one event. Encryption grows an event by about a third, so
 * larger content is sent as a long-text sidecar instead, to stay under Matrix's 64 KiB event limit.
 */
export const MAX_EVENT_CONTENT_BYTES = 40_000;

export const contentBytes = (content: object): number =>
  new TextEncoder().encode(JSON.stringify(content)).length;

/** Ends the preview of a message sent as a long-text sidecar, as MindRoom's own long replies do. */
export const LONG_TEXT_CONTINUATION_NOTE = '\n\n[Message continues in attached file]';

// Enough to read in a notification or a client that does not download the file.
const MESSAGE_PREVIEW_LENGTH = 2000;

/**
 * The event for a typed message sent as a long-text sidecar: the start of its text, and the
 * mentions, relation, fork reference, mid-turn mode and submission marker that route it. The file
 * holds the whole message. MindRoom reads the file's content in place of the event's, so both
 * carry the marker.
 */
export const buildLongTextPreview = (content: Record<string, unknown>) => {
  const body = typeof content.body === 'string' ? content.body : '';
  // Cut between characters, never inside a surrogate pair.
  const start = body.slice(0, MESSAGE_PREVIEW_LENGTH).replace(/[\uD800-\uDBFF]$/, '');
  return {
    body: `${start}${LONG_TEXT_CONTINUATION_NOTE}`,
    ...(content['m.mentions'] === undefined ? {} : { 'm.mentions': content['m.mentions'] }),
    ...(content['m.relates_to'] === undefined ? {} : { 'm.relates_to': content['m.relates_to'] }),
    ...(content[THREAD_FORK_KEY] === undefined
      ? {}
      : { [THREAD_FORK_KEY]: content[THREAD_FORK_KEY] }),
    ...(content[MID_TURN_MODE_KEY] === undefined
      ? {}
      : { [MID_TURN_MODE_KEY]: content[MID_TURN_MODE_KEY] }),
    ...(content[THREAD_MODEL_KEY] === undefined
      ? {}
      : { [THREAD_MODEL_KEY]: content[THREAD_MODEL_KEY] }),
    ...(content[SUBMISSION_CONTENT_KEY] === undefined
      ? {}
      : { [SUBMISSION_CONTENT_KEY]: content[SUBMISSION_CONTENT_KEY] }),
  };
};

/**
 * Marks a preview as a v2 long-text sidecar, as MindRoom's backend writes them: the event is a
 * short `m.file` preview, and the file it points at holds the message's whole content as JSON.
 */
export const withLongTextSidecarMetadata = (
  preview: Record<string, unknown> & { body: string },
  originalSize: number
): Record<string, unknown> => ({
  ...preview,
  [LONG_TEXT_TAG]: {
    version: 2,
    encoding: LONG_TEXT_V2_ENCODING,
    original_event_size: originalSize,
    preview_size: preview.body.length,
    is_complete_content: true,
  },
});

const readCachedLongText = (
  cacheOwner: object,
  identity: string
): Record<string, unknown> | undefined => {
  const cache = longTextHydrationCache.get(cacheOwner);
  if (!cache) return undefined;
  const content = cache.get(identity);
  if (content) {
    cache.delete(identity);
    cache.set(identity, content);
  }
  return content;
};

export const getCachedLongTextContent = (
  source: LongTextSource,
  cacheOwner: object
): Record<string, unknown> | undefined =>
  readCachedLongText(cacheOwner, getLongTextSourceIdentity(source));

export const hydrateLongTextSource = async (
  source: LongTextSource,
  loadSidecarText: LongTextSidecarTextLoader,
  cacheOwner: object,
  isCurrent: () => boolean = () => true
): Promise<Record<string, unknown>> => {
  if (!isCurrent()) return source.previewContent;
  const identity = getLongTextSourceIdentity(source);
  const cached = readCachedLongText(cacheOwner, identity);
  if (cached) return cached;

  const inflight = getLongTextInflight(cacheOwner);
  const pending = inflight.get(identity);

  const download =
    pending ??
    (async () => {
      try {
        // The loader must not run before the in-flight entry is registered:
        // this async body executes synchronously up to its first await, so a
        // SYNCHRONOUS loader throw would settle the promise — and run the
        // finally-cleanup — before inflight.set below, pinning an
        // already-resolved preview promise in the map forever.
        const sidecarText = await Promise.resolve().then(() => loadSidecarText(source));
        const hydratedContent = parseLongTextJsonSidecar(sidecarText);
        if (!hydratedContent) return undefined;
        return normalizeHydratedContent(hydratedContent);
      } catch {
        return undefined;
      } finally {
        inflight.delete(identity);
      }
    })();
  inflight.set(identity, download);
  // Shared parsing does not share publication authority between room consumers.
  const content = await download;
  // Clearing the cache replaces the owner's in-flight map, invalidating older downloads.
  if (!isCurrent() || !content || longTextInflight.get(cacheOwner) !== inflight) {
    return source.previewContent;
  }
  const cache = getLongTextCache(cacheOwner);
  if (cache.get(identity) === content) return content;
  cache.delete(identity);
  cache.set(identity, content);
  if (cache.size > MAX_CACHED_LONG_TEXTS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  notifyLongTextHydration(cacheOwner);
  return content;
};
