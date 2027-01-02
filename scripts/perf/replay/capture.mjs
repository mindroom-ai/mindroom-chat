#!/usr/bin/env node
// Read-only (GET-only) Matrix CS-API capture CLI for MindRoom Chat replay performance benchmarks.
//
// IMPORTANT: DEVICE SAFETY:
// Calling GET /_matrix/client/v3/sync?since=... advances the homeserver's sync cursor (and
// to-device delivery position) for the access token's device. Operators MUST use a fresh,
// dedicated capture device/login and NEVER reuse an active MindRoom Chat session token.
// All /sync requests pass set_presence=offline so the capture device never flips user presence.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The same events as SYNC_EPHEMERAL_TYPES in clientSyncPolicy.ts.
const EPHEMERAL_TYPES = [
  'm.typing',
  'm.receipt',
  'io.mindroom.live',
  'io.mindroom.subagents',
  'io.mindroom.workflow',
];
const DEFAULT_MAX_BLOB_BYTES = 2 * 1024 * 1024;
export const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const trimSlash = (url) => url.replace(/\/+$/, '');

/** Inline JSON filter passed via GET /_matrix/client/v3/sync?filter=... (strictly GET-only). */
export function buildCaptureSyncFilter(timelineLimit = 50, roomId) {
  return {
    room: {
      ...(roomId && { rooms: [roomId] }),
      timeline: { limit: timelineLimit },
      state: { lazy_load_members: false },
      ephemeral: { types: [...EPHEMERAL_TYPES] },
    },
    presence: { types: [] },
  };
}

// Also enforce the filter locally for homeservers that ignore it, including incremental sync.
function selectSyncRoom(sync, roomId) {
  const {
    rooms,
    account_data,
    next_batch,
    device_one_time_keys_count,
    device_unused_fallback_key_types,
  } = sync;
  const join = rooms?.join?.[roomId];
  const events = account_data?.events?.map((event) => {
    if (event.type === 'm.direct' && isRecord(event.content)) {
      const content = Object.fromEntries(
        Object.entries(event.content)
          .filter(([, ids]) => Array.isArray(ids) && ids.includes(roomId))
          .map(([user]) => [user, [roomId]])
      );
      return { ...event, content };
    }
    if (event.type === 'io.mindroom.pinned_canvases' && Array.isArray(event.content?.canvases))
      return {
        ...event,
        content: {
          ...event.content,
          canvases: event.content.canvases.filter((pin) => pin?.room_id === roomId),
        },
      };
    return event;
  });
  return {
    rooms: { join: join ? { [roomId]: join } : {} },
    next_batch,
    ...(events && { account_data: { events } }),
    device_one_time_keys_count,
    device_unused_fallback_key_types,
  };
}

/** Parse `mxc://server/mediaId` into `{ mxcUri, key, server, mediaId }`, or null when invalid. */
export function parseMxcUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('mxc://')) return null;
  const rest = uri.slice(6);
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return null;
  const server = rest.slice(0, slash);
  const mediaId = rest.slice(slash + 1).split(/[/?#]/)[0];
  const key = `${server}/${mediaId}`;
  return server && mediaId ? { mxcUri: `mxc://${key}`, key, server, mediaId } : null;
}

export function visitRecords(value, visit, context, key) {
  if (isRecord(value)) {
    context = visit(value, context, key);
    for (const [name, child] of Object.entries(value)) visitRecords(child, visit, context, name);
  } else if (Array.isArray(value)) {
    for (const child of value) visitRecords(child, visit, context);
  }
}

export function messageTime(event, times, fallback, bundled) {
  const relation = event.content?.['m.relates_to'];
  if (relation?.rel_type === 'm.replace' && times.has(relation.event_id))
    return times.get(relation.event_id);
  if (bundled && fallback !== undefined) return fallback;
  return Number.isFinite(event.origin_server_ts) ? event.origin_server_ts : fallback;
}

export function messageTimes(value) {
  const times = new Map();
  visitRecords(value, (event) => {
    if (
      typeof event.type === 'string' &&
      typeof event.event_id === 'string' &&
      Number.isFinite(event.origin_server_ts)
    )
      times.set(event.event_id, event.origin_server_ts);
  });
  return times;
}

/** Collect deduplicated `mxc://` refs, prioritizing `io.mindroom.long_text` sidecars over media. */
export function extractMxcReferences(
  snapshot,
  liveEntries = [],
  { times = new Map(), hydrated } = {}
) {
  const byKey = new Map();
  const add = (uri, priority, longTextTs, encryptedFile) => {
    const parsed = parseMxcUri(uri);
    if (!parsed) return;
    const ref = byKey.get(parsed.key) ?? { ...parsed, priority, longTextTimes: new Set() };
    ref.priority = Math.min(ref.priority, priority);
    if (longTextTs !== undefined) ref.longTextTimes.add(longTextTs);
    if (encryptedFile?.key) ref.encryptedFile = encryptedFile;
    byKey.set(parsed.key, ref);
  };
  const visitContent = (c, ts) => {
    if (!isRecord(c)) return;
    const longText = isRecord(c['io.mindroom.long_text']);
    const p = longText ? 1 : 2;
    for (const tag of c.formatted_body?.match?.(/<img\b(?:[^'"<>]|"[^"]*"|'[^']*')*>/gi) ?? []) {
      const src = /\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
      if (src) add(decodeUrlEntities(src[1] ?? src[2] ?? src[3]), 2);
    }
    for (const uri of Object.keys(c['io.mindroom.inline_media'] ?? {})) add(uri, 2);
    const longTextTs = longText ? (ts ?? 0) : undefined;
    add(c.url, p, longTextTs);
    add(c.file?.url, p, longTextTs, c.file);
    add(c.avatar_url, 2);
    add(c.info?.thumbnail_url, 2);
    add(c.info?.thumbnail_file?.url, 2);
    add(c.full_arguments_url, 1);
    add(c.full_arguments_file?.url, 1);
    const doc = c['io.mindroom.ui_action']?.canvas?.document;
    add(doc?.url, 1);
    add(doc?.file?.url, 1, undefined, doc?.file);
    visitContent(c['m.new_content'], ts);
  };
  const sections = [snapshot?.initialSync, ...liveEntries.map((row) => row?.response)].flatMap(
    (sync) => Object.values(sync?.rooms?.join ?? {})
  );
  const events = sections.map((room) => [room?.state?.events, room?.timeline?.events]);
  visitRecords([events, snapshot?.rooms], (event, inherited, key) => {
    const ts = messageTime(event, times, inherited, key === 'm.replace');
    if (typeof event.type === 'string' || typeof event.event_id === 'string')
      visitContent(event.content, ts);
    return ts;
  });
  visitRecords(hydrated, (value) => visitContent(value));
  return [...byKey.values()].sort((a, b) => a.priority - b.priority || a.key.localeCompare(b.key));
}

function makeBlobTooLargeError(message) {
  const err = new Error(message);
  err.code = 'BLOB_TOO_LARGE';
  return err;
}

/**
 * Strict GET-only Matrix CS-API fetch wrapper. Never issues POST, PUT, or DELETE.
 * In binary mode, enforces `maxBytes` via Content-Length and incremental stream reads
 * so oversized responses are aborted without buffering the full body.
 */
export async function matrixGet(
  homeserver,
  token,
  pathAndQuery,
  { binary = false, maxBytes = Infinity, redirect = 'follow', fetchFn = fetch } = {}
) {
  const controller = new AbortController();
  const endpoint =
    /^\/_matrix\/(?:client|media)\/v\d+\/(?:rooms\/[^/]+\/|media\/|account\/)?(whoami|sync|threads|event|context|relations|messages|members|download|preview_url)(?=[/?]|$)/.exec(
      pathAndQuery
    )?.[1] ?? 'Matrix endpoint';
  const label = `GET ${endpoint}`;
  const res = await fetchFn(`${trimSlash(homeserver)}${pathAndQuery}`, {
    method: 'GET',
    redirect,
    headers: { Authorization: `Bearer ${token}` },
    signal: controller.signal,
  }).catch(() => {
    throw new Error(`${label} failed (network error)`);
  });
  if (!res.ok) {
    const err = new Error(`${label} failed with HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  if (!binary)
    return res.json().catch(() => {
      throw new Error(`${label} returned invalid JSON (HTTP ${res.status})`);
    });

  const contentType = res.headers?.get?.('content-type') || 'application/octet-stream';
  const rawLen = res.headers?.get?.('content-length');
  const contentLength =
    rawLen !== null && rawLen !== undefined && rawLen !== '' ? Number(rawLen) : Number.NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await res.body?.cancel?.().catch(() => {});
    controller.abort();
    throw makeBlobTooLargeError(
      `${label} Content-Length ${contentLength} exceeds maxBytes ${maxBytes}`
    );
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (let step = await reader.read(); !step.done; step = await reader.read()) {
        const value = step.value;
        const buf = Buffer.isBuffer(value)
          ? value
          : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        total += buf.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          controller.abort();
          throw makeBlobTooLargeError(`${label} stream exceeded maxBytes ${maxBytes}`);
        }
        chunks.push(buf);
      }
    } finally {
      reader.releaseLock?.();
    }
    return { buffer: Buffer.concat(chunks, total), contentType };
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > maxBytes) {
    throw makeBlobTooLargeError(`${label} body ${buffer.length} exceeds maxBytes ${maxBytes}`);
  }
  return { buffer, contentType };
}

async function paginateGet(
  get,
  buildPath,
  {
    maxPages = Infinity,
    maxItems = Infinity,
    tokenField = 'next_batch',
    complete = false,
    onPage,
  } = {}
) {
  const items = [];
  let cursor = '';
  const tokens = new Set();
  for (let i = 0; i < maxPages && items.length < maxItems; i += 1) {
    let page;
    try {
      const limit = Math.min(100, maxItems - items.length);
      page = await get(buildPath(cursor, limit));
    } catch (err) {
      if (complete) throw err;
      break;
    }
    onPage?.(page);
    if (complete && !Array.isArray(page.chunk)) throw new Error('Invalid thread relation page');
    const chunk = Array.isArray(page.chunk) ? page.chunk : [];
    items.push(...chunk);
    const next = page[tokenField];
    if (!next) break;
    if (tokens.has(next)) {
      if (complete) throw new Error('Thread relation pagination repeated a cursor');
      break;
    }
    if (!complete && chunk.length === 0) break;
    tokens.add(next);
    cursor = next;
  }
  return items.slice(0, maxItems);
}

/** The thread's root event, with the aggregations that `/event` may omit. */
async function captureRoot(get, roomPath, rootId) {
  const id = encodeURIComponent(rootId);
  const root = await get(`${roomPath}/event/${id}`);
  if (root.event_id !== rootId)
    throw new Error('Homeserver did not return the --thread root event');
  const context = await get(`${roomPath}/context/${id}?limit=0`).catch(() => undefined);
  const relations = {
    ...context?.event?.unsigned?.['m.relations'],
    ...root.unsigned?.['m.relations'],
  };
  return Object.keys(relations).length
    ? { ...root, unsigned: { ...root.unsigned, 'm.relations': relations } }
    : root;
}

async function captureThreadRelations(get, roomPath, root) {
  const read = (id, recurse, onPage) =>
    paginateGet(
      get,
      (from, limit) =>
        `${roomPath}/relations/${encodeURIComponent(id)}?dir=b&limit=${limit}` +
        (recurse ? '&recurse=true' : '') +
        (from ? `&from=${encodeURIComponent(from)}` : ''),
      { complete: true, onPage }
    );
  let recursive = true;
  // Depth 1 is only the root's own relations: edits and reactions on replies are at depth 2.
  const first = await read(root, true, (page) => {
    recursive &&= page.recursion_depth >= 2;
  });
  if (recursive) return first;
  const seen = new Set([root]);
  const rows = [];
  const add = (events) => {
    for (const event of events) {
      if (typeof event?.event_id !== 'string' || !event.event_id)
        throw new Error('Invalid event in thread relations');
      if (!seen.has(event.event_id)) {
        seen.add(event.event_id);
        rows.push(event);
      }
    }
  };
  add(first);
  for (const event of rows) {
    try {
      add(await read(event.event_id, false));
    } catch (error) {
      throw new Error(
        `Homeserver returned only direct relations; could not read child relations: ${error.message}`,
        { cause: error }
      );
    }
  }
  return rows;
}

/** Decrypt an attachment. MindRoom encrypts long-text files even in unencrypted rooms. */
export function decryptAttachment(data, file) {
  if (!file?.key) return data;
  const decipher = crypto.createDecipheriv(
    'aes-256-ctr',
    Buffer.from(file.key.k, 'base64url'),
    Buffer.from(file.iv, 'base64')
  );
  return Buffer.concat([decipher.update(data), decipher.final()]);
}

const decodeUrlEntities = (value) =>
  value.replace(/&(?:amp|quot|apos|lt|gt|#(x[\da-f]+|\d+));/gi, (raw, n) => {
    if (!n)
      return { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' }[raw.slice(1, -1).toLowerCase()];
    const cp = /^x/i.test(n) ? parseInt(n.slice(1), 16) : Number(n);
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : raw;
  });

// Match urlPreviewCache.ts and MatrixClient.getUrlPreview. Favicon requests omit ts.
export function previewKey(value, ts) {
  const url = URL.parse(value);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return;
  url.hash = '';
  return ts === undefined ? url.href : `${Math.floor(ts / 60_000) * 60_000}_${url.href}`;
}

export function lookupPreviewKey(previews, url, ts) {
  const key = previewKey(url);
  if (!key) return;
  if (Number.isFinite(ts)) {
    const timed = previewKey(url, ts);
    if (Object.hasOwn(previews, timed)) return timed;
  }
  if (Object.hasOwn(previews, key)) return key;
}

export function trimMessageLink(raw) {
  let depth = 0;
  for (const paren of raw.matchAll(/[()]/g)) {
    depth += paren[0] === '(' ? 1 : -1;
    if (depth < 0) {
      raw = raw.slice(0, paren.index);
      break;
    }
  }
  return raw.replace(/[.,!?:;\]}]+$/, '');
}

export function messageLinks(value, html) {
  const body = decodeUrlEntities(html ? value.replace(/<[^>]*>/g, ' ') : value);
  const links = [];
  if (html) {
    for (const [, quoted, single, unquoted] of value.matchAll(
      /\b(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi
    ))
      links.push(decodeUrlEntities(quoted ?? single ?? unquoted).trim());
  }
  for (const [raw] of body.matchAll(/\b(?:https?:\/\/|www\.)[^\s<>"`]+/gi))
    links.push(trimMessageLink(raw));
  return links.map((url) => (/^www\./i.test(url) ? `https://${url}` : url));
}

const hiddenTags = /^(?:code|pre|mx-reply|style|script|textarea|option|noscript|iframe|template)$/;
const inlineTags = /^(?:a|b|i|u|s|em|strong|sup|sub|span|font|del|ins|mark)$/;
/**
 * The links the app shows a preview for (messages/content/bodyUrls.ts). Asking for another one
 * would make the homeserver open a link that its sender hid in a spoiler, a quote or closed details.
 */
export function previewLinks({ body, format, formatted_body: html }) {
  if (format !== 'org.matrix.custom.html' || typeof html !== 'string' || !html)
    return typeof body === 'string' ? messageLinks(body.replace(/^(?:>.*\n)+\n?/, ''), false) : [];
  const open = [{}];
  let shown = '';
  for (const [raw, close, tag, attributes] of html.matchAll(
    /<!--[^]*?-->|<(\/?)([a-z][\w-]*)((?:[^'"<>]|"[^"]*"|'[^']*')*)>|[^<]+|</gi
  )) {
    const parent = open.at(-1);
    const name = tag?.toLowerCase();
    if (!name) {
      // A label is not where its link goes, even if it looks like another link.
      if (!raw.startsWith('<!--') && !parent.hidden && parent.link === undefined) shown += raw;
    } else if (close) {
      const at = open.findLastIndex((element) => element.name === name);
      if (at > 0) open.length = at;
      if (!inlineTags.test(name)) shown += ' ';
    } else {
      const spoiler = /\sdata-mx-spoiler\b/i.test(attributes);
      if (spoiler && !parent.hidden && parent.link !== undefined)
        shown = shown.slice(0, parent.link);
      const hidden =
        (parent.closed && name === 'summary' ? parent.around : parent.hidden) ||
        spoiler ||
        hiddenTags.test(name) ||
        /\sdata-mx-maths\b/i.test(attributes);
      const closed = name === 'details' && !/\sopen\b/i.test(attributes);
      const link = name === 'a' && /\shref\s*=/i.test(attributes) ? shown.length : parent.link;
      if (!hidden && (name === 'img' || link !== parent.link)) shown += raw;
      if (!/^(?:br|hr|img|input)$/.test(name) && !attributes.endsWith('/'))
        open.push({ name, hidden: hidden || closed, closed, around: hidden, link });
      if (hidden || !inlineTags.test(name)) shown += ' ';
    }
  }
  return messageLinks(shown, true);
}

function collectPreviewUrls(value, urls, times, timestamp) {
  visitRecords(
    value,
    (record, inherited, field) => {
      const ts = messageTime(record, times, inherited, field === 'm.replace');
      const minute = Math.floor((ts ?? 0) / 60_000) * 60_000;
      for (const raw of previewLinks(record)) {
        const url = previewKey(raw);
        if (url) urls.set(previewKey(url, minute), { url, ts: minute });
      }
      return ts;
    },
    timestamp
  );
}

export function faviconUrl(page) {
  const { hostname = '', port } = URL.parse(page) ?? {};
  const host = hostname.replace(/\.$/, '');
  // Message links only ask for icons at the HTTPS origin of public-looking DNS names.
  if (
    port ||
    !/^[a-z0-9.-]+\.[a-z][a-z0-9-]*$/i.test(host) ||
    /(?:^matrix\.to$|\.(?:localhost|local|internal|lan|home|arpa|test|invalid|example|onion)$)/i.test(
      host
    )
  )
    return null;
  return `https://${host}/favicon.ico`;
}

/** Load the snapshot, live deltas and optional previews from a capture directory. */
export function loadCaptureDir(captureDir) {
  const read = (name, parse, missing) => {
    const file = path.join(captureDir, name);
    if (missing !== undefined && !fs.existsSync(file)) return missing;
    const text = fs.readFileSync(file, 'utf8');
    try {
      return parse(text);
    } catch {
      // The parser's own message would quote the private file.
      throw new Error(`${name} is not valid JSON`);
    }
  };
  const lines = (text) =>
    text
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
  return {
    manifest: read('manifest.json', JSON.parse),
    snapshot: read('snapshot.json', JSON.parse),
    liveEntries: read('live.jsonl', lines, []),
    previews: read('previews.json', JSON.parse, {}),
    blobsDir: path.join(captureDir, 'blobs'),
  };
}

/** Return true if `targetPath` lies inside a git repository or worktree. */
export function isInsideGitRepo(targetPath) {
  let cur = path.resolve(targetPath);
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  let dir = cur;
  try {
    if (fs.existsSync(cur)) dir = fs.realpathSync(cur);
  } catch (_err) {
    dir = cur;
  }
  let prev = '';
  while (dir !== prev) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    prev = dir;
    dir = path.dirname(dir);
  }
  return false;
}

/** Parse CLI arguments for capture.mjs. */
export function parseCaptureArgs(argv) {
  const opts = {
    homeserver: '',
    tokenFile: '',
    deviceId: '',
    out: '',
    rooms: [],
    thread: '',
    previews: false,
    duration: 60,
    maxThreads: 600,
    heavyThreads: 25,
    maxBlobs: 500,
    maxBlobBytes: DEFAULT_MAX_BLOB_BYTES,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--previews') {
      opts.previews = true;
      continue;
    }
    const next = argv[++i] ?? '';
    if (arg === '--homeserver') opts.homeserver = next;
    else if (arg === '--token-file') opts.tokenFile = next;
    else if (arg === '--device-id') opts.deviceId = next;
    else if (arg === '--out') opts.out = next;
    else if (arg === '--rooms') {
      opts.rooms = next
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--thread') {
      if (!next.startsWith('$')) throw new Error('--thread requires a root event id');
      opts.thread = next;
    } else if (arg === '--duration') opts.duration = Number(next);
    else if (arg === '--max-threads') opts.maxThreads = Number(next);
    else if (arg === '--heavy-threads') opts.heavyThreads = Number(next);
    else if (arg === '--max-blobs') opts.maxBlobs = Number(next);
    else if (arg === '--max-blob-bytes') opts.maxBlobBytes = Number(next);
    else throw new Error('Unknown capture argument');
  }
  return opts;
}

/** Execute a full GET-only capture and write manifest.json, snapshot.json, live.jsonl, blobs/. */
export async function runCapture(options) {
  const {
    homeserver,
    token,
    deviceId = '',
    out,
    allowInRepo = false,
    rooms: requestedRooms = [],
    thread = '',
    previews: capturePreviews = false,
    duration = 60,
    maxThreads = 600,
    heavyThreads = 25,
    maxBlobs = 500,
    maxBlobBytes = DEFAULT_MAX_BLOB_BYTES,
    fetchFn = fetch,
  } = options;
  if (!homeserver) throw new Error('Missing --homeserver');
  if (!token) throw new Error('Missing token (--token-file or MINDROOM_CAPTURE_TOKEN)');
  if (!out) throw new Error('Missing --out');
  if (thread && requestedRooms.length !== 1)
    throw new Error('--thread requires exactly one --rooms value');
  if (!allowInRepo && isInsideGitRepo(out)) {
    throw new Error(
      'Refusing to write private capture inside a git repository. ' +
        'Choose an --out directory outside any git worktree (e.g. /tmp or ~/.cache).'
    );
  }
  const durationMs = Number.isFinite(duration) ? Math.max(0, Math.floor(duration * 1000)) : 0;
  if (durationMs > 0 && !deviceId) {
    throw new Error(
      'Live capture (--duration > 0) calls GET /sync?since=..., which advances the sync cursor ' +
        "and acknowledges to-device messages on the access token's device. " +
        'Pass --device-id <id> matching a fresh, dedicated capture device (from /account/whoami), ' +
        'or pass --duration 0 for a snapshot-only capture.'
    );
  }

  const get = (pathAndQuery, extra) =>
    matrixGet(homeserver, token, pathAndQuery, { fetchFn, ...extra });
  const whoami = await get('/_matrix/client/v3/account/whoami');
  if (durationMs > 0) {
    const actualDeviceId = typeof whoami.device_id === 'string' ? whoami.device_id : '';
    if (!actualDeviceId || actualDeviceId !== deviceId) {
      throw new Error(
        `--device-id "${deviceId}" does not match token's /account/whoami device_id "${actualDeviceId || '(none)'}". ` +
          'Live capture (--duration > 0) calls GET /sync?since=..., which acknowledges to-device messages ' +
          'on that device. Use a fresh, dedicated capture device (or pass --duration 0 for snapshot-only).'
      );
    }
  }

  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  fs.chmodSync(out, 0o700);
  const blobsDir = path.join(out, 'blobs');
  fs.mkdirSync(blobsDir, { recursive: true, mode: 0o700 });

  const userId = whoami.user_id;
  const viewerDomain = userId.includes(':') ? userId.slice(userId.indexOf(':') + 1) : 'localhost';
  const roomFilter = thread ? requestedRooms[0] : undefined;
  const limitSync = (sync) => (roomFilter ? selectSyncRoom(sync, roomFilter) : sync);
  const filterParam = encodeURIComponent(JSON.stringify(buildCaptureSyncFilter(50, roomFilter)));
  const initialSync = limitSync(
    await get(`/_matrix/client/v3/sync?filter=${filterParam}&set_presence=offline&timeout=0`)
  );
  const joined = initialSync.rooms?.join ?? {};
  const allRoomIds = Object.keys(joined);
  const isSpace = (id) =>
    (joined[id]?.state?.events ?? []).some(
      (e) => e.type === 'm.room.create' && e.content?.type === 'm.space'
    );
  const focusedRoomIds = requestedRooms.length
    ? requestedRooms.filter((id) => id in joined)
    : allRoomIds.filter((id) => !isSpace(id));

  if (thread && !focusedRoomIds.length) throw new Error('The --thread room is not joined');

  const roomsCapture = {};
  for (const roomId of focusedRoomIds) {
    const encR = encodeURIComponent(roomId);
    const roomPath = `/_matrix/client/v3/rooms/${encR}`;
    const relationsPath = `/_matrix/client/v1/rooms/${encR}`;
    let threads;
    const threadRelations = {};
    if (thread) {
      threads = [await captureRoot(get, roomPath, thread)];
      threadRelations[thread] = await captureThreadRelations(get, relationsPath, thread);
    } else {
      threads = await paginateGet(
        get,
        (from, lim) =>
          `${relationsPath}/threads?limit=${lim}` +
          (from ? `&from=${encodeURIComponent(from)}` : ''),
        { maxPages: 50, maxItems: maxThreads }
      );
      const score = (e) => e?.unsigned?.['m.relations']?.['m.thread']?.count ?? 0;
      const latestTs = (e) =>
        e?.unsigned?.['m.relations']?.['m.thread']?.latest_event?.origin_server_ts ??
        e?.origin_server_ts ??
        0;
      for (const root of [...threads]
        .sort((a, b) => score(b) - score(a) || latestTs(b) - latestTs(a))
        .slice(0, heavyThreads)) {
        if (!root?.event_id) continue;
        const encEv = encodeURIComponent(root.event_id);
        threadRelations[root.event_id] = await paginateGet(
          get,
          (from, lim) =>
            `${relationsPath}/relations/${encEv}/m.thread?dir=b&limit=${lim}` +
            (from ? `&from=${encodeURIComponent(from)}` : ''),
          { maxPages: 10, maxItems: 1000 }
        );
      }
    }
    const prevBatch = joined[roomId]?.timeline?.prev_batch ?? '';
    const messagesTail = prevBatch
      ? await paginateGet(
          get,
          (from, lim) =>
            `${roomPath}/messages?dir=b&from=${encodeURIComponent(from || prevBatch)}&limit=${lim}`,
          { maxPages: 5, maxItems: 500, tokenField: 'end' }
        )
      : [];
    let members = [];
    try {
      const mRes = await get(`${roomPath}/members`);
      if (Array.isArray(mRes.chunk)) members = mRes.chunk;
    } catch (_err) {
      // Initial sync state already holds member events.
    }
    roomsCapture[roomId] = { threads, threadRelations, messagesTail, members };
  }

  const liveEntries = [];
  if (durationMs > 0 && initialSync.next_batch) {
    let since = initialSync.next_batch;
    const startMs = Date.now();
    const endMs = startMs + durationMs;
    while (Date.now() < endMs) {
      const timeout = Math.max(100, Math.min(15_000, endMs - Date.now()));
      const res = limitSync(
        await get(
          `/_matrix/client/v3/sync?filter=${filterParam}&set_presence=offline` +
            `&since=${encodeURIComponent(since)}&timeout=${timeout}`
        )
      );
      const tauMs = Math.max(0, Date.now() - startMs);
      if (res.next_batch) since = res.next_batch;
      const hasRooms = isRecord(res.rooms?.join) && Object.keys(res.rooms.join).length > 0;
      const hasAcc = Array.isArray(res.account_data?.events) && res.account_data.events.length > 0;
      if (hasRooms || hasAcc) liveEntries.push({ tauMs, response: res });
    }
  }

  const snapshot = { initialSync, rooms: roomsCapture };
  const blobIndex = {};
  const times = capturePreviews ? messageTimes([snapshot, liveEntries]) : new Map();
  const refs = extractMxcReferences(snapshot, liveEntries, { times });
  const hydratedRefs = [];
  const attempted = new Set();
  let blobsTooLarge = 0;
  const download = async (ref) => {
    if (attempted.has(ref.key)) return;
    attempted.add(ref.key);
    if (attempted.size > maxBlobs) return;
    const mediaPath = `/download/${encodeURIComponent(ref.server)}/${encodeURIComponent(ref.mediaId)}`;
    const options = { binary: true, maxBytes: maxBlobBytes };
    let dl;
    try {
      dl = await get(`/_matrix/client/v1/media${mediaPath}`, options).catch((err) => {
        if (err.code === 'BLOB_TOO_LARGE') throw err;
        return get(`/_matrix/media/v3${mediaPath}`, options);
      });
    } catch (err) {
      if (err.code === 'BLOB_TOO_LARGE') blobsTooLarge += 1;
      return;
    }
    const sha = crypto.createHash('sha256').update(dl.buffer).digest('hex');
    const blobPath = path.join(blobsDir, sha);
    if (!fs.existsSync(blobPath)) fs.writeFileSync(blobPath, dl.buffer, { mode: 0o600 });
    blobIndex[ref.key] = { file: sha, contentType: dl.contentType, bytes: dl.buffer.length };
    return dl.buffer;
  };
  const urls = new Map();
  if (capturePreviews) collectPreviewUrls([snapshot, liveEntries], urls, times);
  for (const ref of refs.filter((entry) => entry.priority === 1)) {
    const buffer = await download(ref);
    if (!buffer || !ref.longTextTimes.size) continue;
    let text;
    try {
      text = decryptAttachment(buffer, ref.encryptedFile).toString('utf8');
    } catch {
      continue; // The sidecar exists but cannot be hydrated.
    }
    let body;
    try {
      body = JSON.parse(text);
      hydratedRefs.push(...extractMxcReferences(undefined, [], { hydrated: body }));
    } catch (_err) {
      body = { body: text };
    }
    if (capturePreviews)
      for (const ts of ref.longTextTimes) collectPreviewUrls(body, urls, times, ts);
  }
  if (capturePreviews) {
    const previews = {};
    for (const { url } of [...urls.values()]) {
      const icon = faviconUrl(url);
      if (icon) urls.set(icon, { url: icon });
    }
    for (const [key, { url, ts }] of urls) {
      const query = new URLSearchParams({ url });
      if (ts !== undefined) query.set('ts', String(ts));
      const result = await get(`/_matrix/client/v1/media/preview_url?${query}`, {
        redirect: ts === undefined ? 'error' : 'follow',
      })
        .catch((err) => {
          if (ts === undefined || (err.status !== 404 && err.status !== 400)) throw err;
          return get(`/_matrix/media/v3/preview_url?${query}`);
        })
        .catch(() => undefined);
      if (!isRecord(result)) continue;
      previews[key] = result;
      // Social posts name their avatars, pictures and posters in nested fields.
      for (const [uri] of JSON.stringify(result).matchAll(/mxc:\/\/[^"\\]+/g)) {
        const media = parseMxcUri(uri);
        if (media) await download(media);
      }
    }
    fs.writeFileSync(path.join(out, 'previews.json'), `${JSON.stringify(previews)}\n`, {
      mode: 0o600,
    });
  }
  for (const ref of [...refs, ...hydratedRefs]) await download(ref);
  const blobs = Object.keys(blobIndex).length;
  const blobsSkipped = attempted.size - blobs;
  if (blobsSkipped)
    console.warn(
      `capture.mjs: skipped ${blobsSkipped} blob(s), ${blobsTooLarge} over --max-blob-bytes (${maxBlobBytes})`
    );

  const primaryRoomId =
    focusedRoomIds
      .slice()
      .sort(
        (a, b) => (roomsCapture[b]?.threads?.length ?? 0) - (roomsCapture[a]?.threads?.length ?? 0)
      )[0] ??
    allRoomIds[0] ??
    '';
  const nameEv = (joined[primaryRoomId]?.state?.events ?? []).find((e) => e.type === 'm.room.name');
  const primaryRoomName =
    typeof nameEv?.content?.name === 'string' && nameEv.content.name
      ? nameEv.content.name
      : primaryRoomId;
  const manifest = {
    version: 1,
    capturedAt: new Date().toISOString(),
    capturedAtMs: Date.now(),
    homeserver: trimSlash(homeserver),
    userId,
    viewerDomain,
    primaryRoomId,
    primaryRoomName,
    focusedRoomIds,
    durationMs: durationMs || 60_000,
    stats: {
      rooms: allRoomIds.length,
      threads: Object.values(roomsCapture).reduce((n, r) => n + r.threads.length, 0),
      liveEntries: liveEntries.length,
      blobs,
      blobsSkipped,
      blobsTooLarge,
    },
    blobIndex,
  };
  fs.writeFileSync(path.join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  });
  fs.writeFileSync(path.join(out, 'snapshot.json'), `${JSON.stringify(snapshot)}\n`, {
    mode: 0o600,
  });
  fs.writeFileSync(
    path.join(out, 'live.jsonl'),
    liveEntries.map((e) => JSON.stringify(e)).join('\n') + (liveEntries.length ? '\n' : ''),
    { mode: 0o600 }
  );
  return manifest;
}

async function main() {
  const args = parseCaptureArgs(process.argv.slice(2));
  const token = args.tokenFile
    ? fs.readFileSync(args.tokenFile, 'utf8').trim()
    : (process.env.MINDROOM_CAPTURE_TOKEN ?? '').trim();
  const manifest = await runCapture({ ...args, token });
  console.log(JSON.stringify(manifest.stats));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(
      `capture.mjs: ${err.code ? 'Could not read or write capture files' : err.message}`
    );
    process.exitCode = 1;
  });
}
