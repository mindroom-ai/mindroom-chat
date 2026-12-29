import type { IPreviewUrlResponse } from 'matrix-js-sdk';

export type UrlPreviewClient = {
  getUrlPreview(url: string, ts: number): Promise<IPreviewUrlResponse>;
};

const MAX_URL_PREVIEW_CACHE_ENTRIES = 500;
const FAVICON_FAILURE_COOLDOWN_MS = 5 * 60_000;
const MS_PER_DAY = 86_400_000;
// A null result means policy skipped the lookup, not that the icon failed to load.
type IconLoader = () => Promise<Blob | null | undefined>;
type FaviconEntry = { request: Promise<Blob | undefined>; expiresAt: number };
const faviconEntries = new WeakMap<object, Map<string, FaviconEntry>>();
const resolved = new WeakMap<object, Map<string, IPreviewUrlResponse>>();
const inFlight = new WeakMap<object, Map<string, Promise<IPreviewUrlResponse>>>();

// Match MatrixClient.getUrlPreview so a fragment or a change within a minute reuses the result.
function previewKey(url: string, ts: number): string | undefined {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return `${Math.floor(ts / 60_000) * 60_000}_${parsed.toString()}`;
  } catch {
    return undefined;
  }
}

function readResolved(entries: Map<string, IPreviewUrlResponse> | undefined, key: string) {
  const raw = entries?.get(key);
  if (entries && raw !== undefined) {
    entries.delete(key);
    entries.set(key, raw);
  }
  return raw;
}

export function peekUrlPreview(owner: object, url: string, ts: number) {
  const entries = resolved.get(owner);
  if (!entries?.size) return undefined;
  const key = previewKey(url, ts);
  return key === undefined ? undefined : readResolved(entries, key);
}

export function fetchUrlPreview(mx: UrlPreviewClient, url: string, ts: number) {
  const key = previewKey(url, ts);
  if (key === undefined) return mx.getUrlPreview(url, ts);
  const entries = resolved.get(mx) ?? new Map<string, IPreviewUrlResponse>();
  const raw = readResolved(entries, key);
  if (raw !== undefined) return Promise.resolve(raw);
  const requests = inFlight.get(mx) ?? new Map<string, Promise<IPreviewUrlResponse>>();
  const pending = requests.get(key);
  if (pending) return pending;

  resolved.set(mx, entries);
  inFlight.set(mx, requests);
  const request = mx
    .getUrlPreview(url, ts)
    .then((preview) => {
      entries.set(key, preview);
      if (entries.size > MAX_URL_PREVIEW_CACHE_ENTRIES) {
        const oldest = entries.keys().next();
        if (!oldest.done) entries.delete(oldest.value);
      }
      return preview;
    })
    .finally(() => {
      requests.delete(key);
    });
  requests.set(key, request);
  return request;
}

/** Icons cannot reuse card responses: their preview and media requests must not follow redirects. */
export function fetchPreviewIcon(owner: object, url: string, load: IconLoader) {
  let entries = faviconEntries.get(owner);
  if (!entries) {
    entries = new Map();
    faviconEntries.set(owner, entries);
  }
  const now = Date.now();
  const known = entries.get(url);
  const entry = known && known.expiresAt > now ? known : startIconLookup(owner, url, load, now);
  entries.delete(url);
  if (entries.size >= 128) {
    const oldest = entries.keys().next();
    if (!oldest.done) entries.delete(oldest.value);
  }
  entries.set(url, entry);
  return entry.request;
}

function startIconLookup(owner: object, url: string, load: IconLoader, now: number): FaviconEntry {
  const entry: FaviconEntry = {
    expiresAt: Infinity,
    request: load()
      .catch(() => undefined)
      .then((blob) => {
        if (blob === null) {
          const entries = faviconEntries.get(owner);
          if (entries?.get(url) === entry) entries.delete(url);
          return undefined;
        }
        // A settled request updates only its own entry, even if it was evicted or cleared.
        entry.expiresAt = blob
          ? (Math.floor(now / MS_PER_DAY) + 1) * MS_PER_DAY
          : Date.now() + FAVICON_FAILURE_COOLDOWN_MS;
        return blob;
      }),
  };
  return entry;
}

export function clearUrlPreviewCache(owner: object): void {
  faviconEntries.delete(owner);
  resolved.delete(owner);
  inFlight.delete(owner);
}
