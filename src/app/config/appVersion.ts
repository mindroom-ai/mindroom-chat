import { appUrl } from '../lib/basePath';

declare const __MINDROOM_BUILD_VERSION__: string;
declare const __MINDROOM_RELEASE_VERSION__: string;

export const APP_BUILD_VERSION =
  typeof __MINDROOM_BUILD_VERSION__ === 'string' ? __MINDROOM_BUILD_VERSION__ : 'development-build';
export const APP_RELEASE_VERSION =
  typeof __MINDROOM_RELEASE_VERSION__ === 'string'
    ? __MINDROOM_RELEASE_VERSION__
    : 'development-build';
export const APP_VERSION_FETCH_TIMEOUT_MS = 5 * 1000;

type AppVersionManifest = {
  version?: unknown;
};

export const fetchPublishedAppVersion = async (): Promise<string | undefined> => {
  const abortController = new AbortController();
  const timeoutId = globalThis.setTimeout(
    () => abortController.abort(),
    APP_VERSION_FETCH_TIMEOUT_MS
  );
  try {
    const url = new URL(appUrl('version.json'), window.location.origin);
    url.searchParams.set('cache-bust', `${Date.now()}`);
    const response = await fetch(url, {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: abortController.signal,
    });
    if (!response.ok) return undefined;

    const manifest = (await response.json()) as AppVersionManifest;
    const version = typeof manifest.version === 'string' ? manifest.version.trim() : '';
    return /^[A-Za-z0-9._+-]{1,128}$/.test(version) ? version : undefined;
  } catch {
    // Version discovery must never interfere with offline or degraded use.
    return undefined;
  } finally {
    globalThis.clearTimeout(timeoutId);
  }
};
