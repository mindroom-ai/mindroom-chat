import fs from 'node:fs';
import { ipcMain } from 'electron';
import type { DesktopMediaSession as MediaSession } from '../../src/app/lib/desktopBridge';
import { isAllowedHomeserverBaseUrl } from '../../src/app/matrix/cs-api';
import { looksLikeMediaRequest, validMediaRequest } from '../../src/sw/swMediaAuth';
import { APP_ORIGIN, isAllowedAppPage } from './bundleProtocol';
import { isAuthorized, type Result } from './ipc';

export type MediaRequest = {
  id: number;
  url: string;
  method: string;
  authorization: string | undefined;
  fromMainFrameOf: number | undefined;
};

export type MediaSessionReply = { result: Result<void>; clearBlinkCache: boolean };
type CacheOwner = string | null | 'dirty';

const ownerKey = (s: Pick<MediaSession, 'baseUrl' | 'userId'>): string =>
  JSON.stringify([s.baseUrl, s.userId]);

const readOwner = (ownerPath?: string): CacheOwner => {
  if (!ownerPath) return null;
  try {
    const value: unknown = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
    if (value === null) return null;
    if (Array.isArray(value) && value.length === 2) {
      const [baseUrl, userId]: unknown[] = value;
      if (typeof baseUrl === 'string' && baseUrl && typeof userId === 'string' && userId)
        return ownerKey({ baseUrl, userId });
    }
  } catch {
    // A legacy profile without an owner file can still contain another account's cache.
  }
  return 'dirty';
};

const HTTP_URLS = { urls: ['http://*/*', 'https://*/*'] };
// Only a download may end in a file name.
const MEDIA_ROUTE =
  /^\/_matrix\/client\/v1\/media\/(?:download\/[^/]+\/[^/]+(?:\/[^/]+)?|thumbnail\/[^/]+\/[^/]+)$/;

const isStrictMediaUrl = (url: string, baseUrl: string): boolean => {
  if (!validMediaRequest(url, baseUrl)) return false;
  const basePath = new URL(baseUrl).pathname.replace(/\/+$/, '');
  const rawPath = url.replace(/^https?:\/\/[^/?#]+/i, '').split(/[?#]/, 1)[0] ?? '';
  if (!rawPath.startsWith(basePath)) return false;
  const suffix = rawPath.slice(basePath.length);
  if (/%(?:2f|5c|2e)/i.test(suffix) || suffix.includes('\\')) return false;
  if (suffix.split('/').some((seg) => seg === '.' || seg === '..')) return false;
  return MEDIA_ROUTE.test(suffix);
};

export const createMediaAuth = () => {
  const sessions = new Map<number, MediaSession>();
  const redirectedIds = new Set<number>();
  const owned = new Map<number, { header?: string; epoch: number }>();
  let epoch = 0;
  return {
    get epoch(): number {
      return epoch;
    },
    bumpEpoch(): void {
      epoch += 1;
    },
    /** Replaces the window's session and reports whether an account left. */
    set(windowId: number, session?: MediaSession): boolean {
      const previous = sessions.get(windowId);
      if (session) sessions.set(windowId, session);
      else sessions.delete(windowId);
      const left =
        previous !== undefined &&
        (previous.baseUrl !== session?.baseUrl || previous.userId !== session?.userId);
      if (left) epoch += 1;
      return left;
    },
    forget(windowId: number): boolean {
      return sessions.delete(windowId);
    },
    ownerOf(windowId: number | undefined): string | null {
      const session = windowId === undefined ? undefined : sessions.get(windowId);
      return session ? ownerKey(session) : null;
    },
    uniqueOwner(): string | null | 'conflict' {
      let owner: string | null = null;
      for (const session of sessions.values()) {
        const key = ownerKey(session);
        if (owner !== null && owner !== key) return 'conflict';
        owner = key;
      }
      return owner;
    },
    hasRequestsBefore(cutoff: number): boolean {
      for (const req of owned.values()) if (req.epoch < cutoff) return true;
      return false;
    },
    authorize(req: MediaRequest): string | undefined {
      if (redirectedIds.has(req.id) || req.authorization !== undefined || req.method !== 'GET')
        return undefined;
      const s = req.fromMainFrameOf === undefined ? undefined : sessions.get(req.fromMainFrameOf);
      if (!s || !isStrictMediaUrl(req.url, s.baseUrl)) return undefined;
      const header = `Bearer ${s.accessToken}`;
      owned.set(req.id, { header, epoch });
      return header;
    },
    trackRead(id: number): void {
      // Caller-authorized reads can repopulate the cache too, e.g. a URL preview.
      if (!owned.has(id)) owned.set(id, { epoch });
    },
    redirected(id: number): void {
      redirectedIds.add(id);
    },
    ownedHeaderToRemove(req: MediaRequest): boolean {
      const added = redirectedIds.has(req.id) ? owned.get(req.id)?.header : undefined;
      return added !== undefined && req.authorization === added;
    },
    done(id: number): boolean {
      const req = owned.get(id);
      redirectedIds.delete(id);
      owned.delete(id);
      return req !== undefined && req.epoch < epoch;
    },
  };
};

/** The pushed session, `null` for none (signed out), or `undefined` when the push is malformed. */
const parseSession = (args: unknown[]): MediaSession | null | undefined => {
  if (args.length > 1) return undefined;
  if (args[0] === undefined || args[0] === null) return null;
  if (typeof args[0] !== 'object' || Array.isArray(args[0])) return undefined;
  const { baseUrl, userId, accessToken } = args[0] as Record<string, unknown>;
  if (typeof baseUrl !== 'string' || typeof userId !== 'string' || typeof accessToken !== 'string')
    return undefined;
  if (!accessToken.trim() || /[\r\n]/.test(accessToken) || !isAllowedHomeserverBaseUrl(baseUrl))
    return undefined;
  const { username, password } = new URL(baseUrl);
  return username || password
    ? undefined
    : { baseUrl: baseUrl.replace(/\/+$/, ''), userId, accessToken };
};

const bypassCache = (headers: Record<string, string>): Record<string, string> => {
  const key =
    Object.keys(headers).find((k) => k.toLowerCase() === 'cache-control') ?? 'Cache-Control';
  const existing = headers[key]?.trim();
  const directives = existing?.toLowerCase().split(/\s*,\s*/) ?? [];
  const missing = ['no-cache', 'no-store'].filter((directive) => !directives.includes(directive));
  return { ...headers, [key]: [existing, ...missing].filter(Boolean).join(', ') };
};

export const installMediaAuth = (
  ses: Electron.Session,
  owners: () => readonly Electron.WebContents[],
  { ownerPath }: { ownerPath?: string } = {}
): ((windowId: number) => void) => {
  const auth = createMediaAuth();
  let cacheOwner = readOwner(ownerPath);
  let clearRunning = false;
  let clearGeneration = 0;
  const writeOwner = (value: string): boolean => {
    if (!ownerPath) return true;
    try {
      fs.writeFileSync(ownerPath, value);
      return true;
    } catch {
      return false;
    }
  };
  const runClear = async (): Promise<void> => {
    try {
      for (;;) {
        const startedEpoch = auth.epoch;
        const startedGen = clearGeneration;
        await ses.clearCache();
        // An old response can still populate the cache; done() will queue a trailing clear.
        if (auth.hasRequestsBefore(startedEpoch)) return;
        if (clearGeneration !== startedGen) continue;
        const active = auth.uniqueOwner();
        // Conflict bypass prevents cache reads, not writes. Only a single account can own it.
        if (active === 'conflict' || !writeOwner(active ?? 'null')) return;
        cacheOwner = active;
        return;
      }
    } catch {
      // A failed clear keeps bypass on.
    } finally {
      clearRunning = false;
    }
  };
  const scheduleClear = (): void => {
    clearGeneration += 1;
    if (clearRunning) return;
    clearRunning = true;
    queueMicrotask(() => void runClear());
  };
  const markDirtyAndClear = (): void => {
    cacheOwner = 'dirty';
    writeOwner('dirty');
    scheduleClear();
  };
  if (cacheOwner === 'dirty') scheduleClear();
  // The one synchronous channel (all others go through `handle()`): main must hold the token
  // before the page can send any request after its session store changed.
  ipcMain.on('desktop:set-media-session', (event, ...args) => {
    const reply: MediaSessionReply = {
      result: { ok: false, code: 'FORBIDDEN' },
      clearBlinkCache: false,
    };
    try {
      const owner = owners().find((candidate) => isAuthorized(event, candidate));
      if (owner) {
        const next = parseSession(args);
        const left = auth.set(owner.id, next ?? undefined);
        const active = auth.uniqueOwner();
        const ownerMismatch =
          next !== undefined &&
          cacheOwner !== null &&
          cacheOwner !== 'dirty' &&
          active !== cacheOwner;
        const needsClear = left || active === 'conflict' || ownerMismatch;
        if (needsClear) {
          if (!left) auth.bumpEpoch();
          markDirtyAndClear();
        } else if (active !== null && cacheOwner === null) {
          if (writeOwner(active)) cacheOwner = active;
          else markDirtyAndClear();
        } else if (cacheOwner === 'dirty' && !clearRunning) {
          scheduleClear();
        }
        reply.clearBlinkCache = needsClear || cacheOwner === 'dirty';
        reply.result =
          next === undefined
            ? { ok: false, code: 'BAD_ARGUMENTS' }
            : { ok: true, value: undefined };
      }
    } catch {
      // Answer what was decided so far; the page must never stay blocked.
    }
    event.returnValue = reply;
  });
  ses.webRequest.onBeforeSendHeaders(HTTP_URLS, (d, cb) => {
    let res: Electron.BeforeSendResponse = {};
    try {
      const h = d.requestHeaders;
      let headers = h;
      const authKey = Object.keys(h).find((k) => k.toLowerCase() === 'authorization');
      let authorization = authKey !== undefined ? h[authKey] : undefined;
      const req: MediaRequest = {
        id: d.id,
        url: d.url,
        method: d.method,
        authorization,
        fromMainFrameOf: undefined,
      };
      if (authKey !== undefined && auth.ownedHeaderToRemove(req)) {
        headers = { ...h };
        delete headers[authKey];
        authorization = undefined;
      } else if (authorization === undefined) {
        try {
          const f = d.resourceType === 'subFrame' ? null : d.frame;
          const owner =
            f && f.origin === APP_ORIGIN && isAllowedAppPage(f.url)
              ? owners().find(
                  (w) => !w.isDestroyed() && w.id === d.webContentsId && f === w.mainFrame
                )
              : undefined;
          authorization = auth.authorize({ ...req, fromMainFrameOf: owner?.id });
          if (authorization) headers = { ...h, Authorization: authorization };
        } catch {
          // The originating frame can be gone; treat it as anonymous, still bypassing media cache.
        }
      }
      if (d.method === 'GET' || d.method === 'HEAD') {
        if (authorization !== undefined) auth.trackRead(d.id);
        const canUseCache =
          cacheOwner !== 'dirty' &&
          auth.uniqueOwner() === cacheOwner &&
          (cacheOwner === null
            ? !looksLikeMediaRequest(d.url)
            : authorization !== undefined && auth.ownerOf(d.webContentsId) === cacheOwner);
        if (!canUseCache) headers = bypassCache(headers);
      }
      if (headers !== h) res = { requestHeaders: headers };
    } catch {
      res = {};
    } finally {
      cb(res);
    }
  });
  const done = ({ id }: { id: number }): void => {
    if (auth.done(id) && cacheOwner === 'dirty' && !auth.hasRequestsBefore(auth.epoch))
      scheduleClear();
  };
  ses.webRequest.onBeforeRedirect(HTTP_URLS, (d) => auth.redirected(d.id));
  ses.webRequest.onCompleted(HTTP_URLS, done);
  ses.webRequest.onErrorOccurred(HTTP_URLS, done);
  return (windowId) => {
    if (auth.forget(windowId) && cacheOwner === 'dirty') {
      auth.bumpEpoch();
      scheduleClear();
    }
  };
};
