import { ensureBasePathTrailingSlash, getAppBasePath } from '../lib/basePath';
import { getServiceWorkerNavigationFallbackExcludePaths } from './runtimeConfig';
import {
  NAVIGATION_FALLBACK_EXCLUDE_PARAM,
  NON_DISRUPTIVE_UPDATE_PARAM,
} from '../../boot/serviceWorkerNavigation';

const serviceWorkerScope = (): string => ensureBasePathTrailingSlash(getAppBasePath());

/** Installs or stages the worker of a particular build under this app's deployed base path. */
export const registerAppServiceWorker = (
  container: ServiceWorkerContainer,
  version: string
): Promise<ServiceWorkerRegistration> => {
  const scope = serviceWorkerScope();
  const url = new URL(`${scope}sw.js`, window.location.origin);
  url.searchParams.set('version', version);
  // Old clients omit this marker. The worker can then retire their
  // force-reload registration without activating under the old monitor.
  url.searchParams.set(NON_DISRUPTIVE_UPDATE_PARAM, '1');
  getServiceWorkerNavigationFallbackExcludePaths().forEach((path) => {
    url.searchParams.append(NAVIGATION_FALLBACK_EXCLUDE_PARAM, path);
  });
  return container.register(url, { scope, type: 'classic', updateViaCache: 'none' });
};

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
