import { ensureBasePathTrailingSlash, getAppBasePath } from '../lib/basePath';
import { getServiceWorkerNavigationFallbackExcludePaths } from './runtimeConfig';
import {
  NAVIGATION_FALLBACK_EXCLUDE_PARAM,
  NON_DISRUPTIVE_UPDATE_PARAM,
} from '../../boot/serviceWorkerNavigation';

const serviceWorkerScope = (): string => ensureBasePathTrailingSlash(getAppBasePath());

/** The full worker URL is the identity of a build and its navigation exclusions. */
export const appServiceWorkerScriptUrl = (version: string): URL => {
  const url = new URL(`${serviceWorkerScope()}sw.js`, window.location.origin);
  url.searchParams.set('version', version);
  // Old clients omit this marker. The worker can then retire their
  // force-reload registration without activating under the old monitor.
  url.searchParams.set(NON_DISRUPTIVE_UPDATE_PARAM, '1');
  getServiceWorkerNavigationFallbackExcludePaths().forEach((path) => {
    url.searchParams.append(NAVIGATION_FALLBACK_EXCLUDE_PARAM, path);
  });
  return url;
};

/** Installs or stages the worker under this app's deployed base path. */
export const registerAppServiceWorker = (
  container: ServiceWorkerContainer,
  script: URL
): Promise<ServiceWorkerRegistration | undefined> =>
  container.register(script, {
    scope: serviceWorkerScope(),
    type: 'classic',
    updateViaCache: 'none',
  });

export const findStagedAppServiceWorker = (
  registration: ServiceWorkerRegistration | undefined,
  script: URL
): ServiceWorker | undefined =>
  [registration?.waiting, registration?.installing].find(
    (worker): worker is ServiceWorker => worker?.scriptURL === script.href
  );

/** Resolves when an install ends, or when the caller's wait expires. */
export const waitForWorkerInstallation = (
  worker: ServiceWorker,
  timeoutMs?: number
): Promise<void> =>
  new Promise((resolve) => {
    if (worker.state !== 'installing') {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      worker.removeEventListener('statechange', onChange);
      resolve();
    };
    const onChange = () => {
      if (worker.state !== 'installing') done();
    };
    const timer = timeoutMs === undefined ? undefined : setTimeout(done, timeoutMs);
    worker.addEventListener('statechange', onChange);
  });

/** Looks up the same registration that startup and updates install. */
export const getAppServiceWorkerRegistration = async (
  container: ServiceWorkerContainer
): Promise<ServiceWorkerRegistration | undefined> => {
  const scope = serviceWorkerScope();
  const registration = await container.getRegistration(scope);
  // getRegistration uses the longest matching scope, which may belong to a parent app.
  return registration?.scope === new URL(scope, window.location.origin).href
    ? registration
    : undefined;
};
