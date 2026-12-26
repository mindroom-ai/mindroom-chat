// Web pages check version.json at startup, after a failed import, when shown or back online, and
// every five minutes while visible. A different build is staged in the background if this app has
// a worker registration. A failed registration lookup or request can retry at the next check;
// a worker that failed to install is not restaged. The reload card first appears after the worker
// installs, fails, or two minutes pass, and stays shown while checks and staging continue. A broken
// page can offer the reload as soon as the version is known.
//
// Reload marks the navigation so the active worker tries the server instead of using its cached
// shell first. It does not wait for a worker, and it gives the button back if the page stays open.
// A failed module load may outlive a reload in Safari, so the page first refetches failed module
// preloads, including their bodies, for up to ten seconds.
//
// Bundled apps never check version.json and normally just reload. When the desktop updater has
// downloaded a release, this installs it and restarts the app instead. The attempt rejects if the
// app stays open after its deadline; it cannot take back a request the app already has.

import { APP_BUILD_VERSION, fetchPublishedAppVersion } from './appVersion';
import {
  appServiceWorkerScriptUrl,
  findStagedAppServiceWorker,
  getAppServiceWorkerRegistration,
  registerAppServiceWorker,
  waitForWorkerInstallation,
} from './serviceWorkerRegistration';
import { isBundledApp, runIfMeetingCaptureIdle } from '../lib/nativeShell';
import { leavePage } from '../../boot/inviteFragment';
import { clearRecoveryMarker, reloadWithNavigationMarker } from '../../boot/navigationReload';
import {
  NETWORK_NAVIGATION_TIMEOUT_MS,
  NEW_VERSION_NAVIGATION_PARAM,
} from '../../boot/serviceWorkerNavigation';

/** How long failed modules get to refetch, or a desktop update gets to install. */
export const UPDATE_ATTEMPT_TIMEOUT_MS = 10_000;

/** How long the new version waits for its worker to install before it is offered anyway. */
export const NEW_WORKER_READY_TIMEOUT_MS = 2 * 60_000;

const APP_VERSION_POLL_INTERVAL_MS = 5 * 60_000;
const PAGE_RELOAD_TIMEOUT_MS = NETWORK_NAVIGATION_TIMEOUT_MS + 1_000;

/** Vite's event for a chunk or style sheet of a dynamic import that failed to load. */
const PRELOAD_ERROR_EVENT = 'vite:preloadError';

let newVersion: string | undefined;
/** The published version last staged or being staged, unless its registration request failed. */
let stagedVersion: string | undefined;
// A deployment can change again while an earlier registration request is pending.
const pendingStages = new Map<string, Promise<ServiceWorker | undefined>>();
/** The new version once its worker is ready for a quick reload, or the wait for it gave up. */
let readyVersion: string | undefined;
/** Build files whose module preload failed in this page (Vite preloads every chunk it imports). */
const failedModules = new Set<string>();
let checking: Promise<void> | undefined;
const listeners = new Set<() => void>();

export type AppUpdate = { version: string; install: () => Promise<void> };
/** The update the app itself downloaded (see the header); the object identifies the offer. */
let appUpdate: AppUpdate | undefined;
/** The running attempt to install it, which every reload shares until it ends. */
let installing: Promise<void> | undefined;

/** The version the server last published when it was not this page's, once the page asked. */
export const getNewVersion = (): string | undefined => newVersion;

/** The version the reload card can offer (see the header). */
export const getReadyVersion = (): string | undefined => readyVersion;

/** Calls `listener` when the new version becomes known or changes, and when it becomes ready. */
export const subscribeToNewVersion = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const notify = () => listeners.forEach((listener) => listener());

/** The update the app itself downloaded and can install, or none (any more). */
export const setAppUpdate = (update?: AppUpdate): void => {
  if (update?.version === appUpdate?.version) return;
  const previous = appUpdate;
  appUpdate = update;
  if (update) {
    newVersion = update.version;
    readyVersion = update.version;
  } else {
    if (newVersion === previous?.version) newVersion = undefined;
    if (readyVersion === previous?.version) readyVersion = undefined;
  }
  notify();
};

/**
 * One attempt to install `update`, bounded as a whole by `timeoutMs`: an app that installs quits
 * before it ends. Only the app's own NOT_READY, for the update still offered, forgets the offer.
 */
const installAppUpdate = async (update: AppUpdate, timeoutMs: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('The app did not restart for its update')),
      timeoutMs
    );
  });
  try {
    await Promise.race([timedOut, update.install().then(() => timedOut)]);
  } catch (error) {
    if ((error as { code?: unknown } | undefined)?.code === 'NOT_READY' && appUpdate === update) {
      setAppUpdate();
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
};

const serviceWorkers = (): ServiceWorkerContainer | undefined =>
  typeof navigator === 'undefined' ? undefined : navigator.serviceWorker;

/**
 * Asks the server which version it publishes and stages it if needed. A new version not yet ready
 * waits for its own worker; a failed registration can be retried without withdrawing the offer.
 */
export const checkForNewVersion = (): Promise<void> => {
  if (isBundledApp()) return Promise.resolve();
  checking ??= fetchPublishedAppVersion()
    .then((published) => {
      if (!published || published === APP_BUILD_VERSION || published === stagedVersion) return;
      const changed = published !== newVersion;
      newVersion = stagedVersion = published;
      // A version already ready keeps the card shown; the reload goes to the newest version.
      const container = serviceWorkers();
      if (container) stagePublishedVersion(container, published);
      else readyVersion ??= published;
      if (changed) notify();
    })
    .finally(() => {
      checking = undefined;
    });
  return checking;
};

/**
 * Checks for a new version whenever a dynamic import fails, and notes the files that failed.
 * Production builds load every on-demand chunk through Vite's preload helper, which adds a module
 * preload link for the chunk and each chunk it imports, and reports each failure on the window;
 * the importer still gets its error and handles it as before. A deployment is also noticed with
 * nothing failing, which a page that already loaded every part it uses never would: once the page
 * has started, when it is shown again or comes back online, and every five minutes while it is
 * shown. Bundled apps only track failed module preloads for reload recovery. Returns a function
 * that stops the watcher.
 */
export const watchForNewVersion = (target: Window = window): (() => void) => {
  // A link's error does not bubble, so the window hears it while capturing.
  const onResourceError = (event: Event) => {
    const link = event.target;
    if (link instanceof HTMLLinkElement && link.rel === 'modulepreload')
      failedModules.add(link.href);
  };
  target.addEventListener('error', onResourceError, true);
  const stopTrackingFailedModules = () =>
    target.removeEventListener('error', onResourceError, true);
  if (isBundledApp()) return stopTrackingFailedModules;

  const check = () => {
    checkForNewVersion().catch(() => undefined);
  };
  const checkWhenShown = () => {
    if (target.document.visibilityState !== 'hidden') check();
  };
  const onPreloadError = check;
  target.addEventListener(PRELOAD_ERROR_EVENT, onPreloadError);
  target.document.addEventListener('visibilitychange', checkWhenShown);
  target.addEventListener('online', checkWhenShown);
  const timer = target.setInterval(checkWhenShown, APP_VERSION_POLL_INTERVAL_MS);
  // After the start's own work: a page the previous build's worker served may be that build.
  const start = target.setTimeout(checkWhenShown, 0);
  return () => {
    target.clearTimeout(start);
    target.removeEventListener(PRELOAD_ERROR_EVENT, onPreloadError);
    stopTrackingFailedModules();
    target.document.removeEventListener('visibilitychange', checkWhenShown);
    target.removeEventListener('online', checkWhenShown);
    target.clearInterval(timer);
  };
};

/**
 * Fetches each module that failed to load again, so the next page does not reuse the failure. Each
 * body is read to its end: a reload would cancel a download still running.
 */
const refetchFailedModules = (timeoutMs: number): Promise<unknown> =>
  Promise.all(
    [...failedModules].map((url) =>
      fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
        .then((response) => response.arrayBuffer())
        .then(
          () => failedModules.delete(url),
          () => undefined
        )
    )
  );

const stageNewWorker = async (
  container: ServiceWorkerContainer,
  version: string
): Promise<ServiceWorker | undefined> => {
  const registration = await getAppServiceWorkerRegistration(container);
  if (!registration || version !== newVersion) return;
  const script = appServiceWorkerScriptUrl(version);
  if (registration.active?.scriptURL === script.href) return;
  return (
    findStagedAppServiceWorker(registration, script) ??
    findStagedAppServiceWorker(await registerAppServiceWorker(container, script), script)
  );
};

const stagePublishedVersion = (container: ServiceWorkerContainer, version: string): void => {
  const staging =
    pendingStages.get(version) ??
    (async () => {
      try {
        return await stageNewWorker(container, version);
      } catch {
        if (stagedVersion === version) stagedVersion = undefined;
        return undefined;
      } finally {
        pendingStages.delete(version);
      }
    })();
  pendingStages.set(version, staging);
  if (readyVersion !== undefined) return;

  const ready = () => {
    clearTimeout(timer);
    // A newer version found meanwhile waits for its own worker.
    if (readyVersion !== undefined || version !== newVersion) return;
    readyVersion = version;
    notify();
  };
  const timer = setTimeout(ready, NEW_WORKER_READY_TIMEOUT_MS);
  void staging
    .then((worker) => worker && waitForWorkerInstallation(worker, NEW_WORKER_READY_TIMEOUT_MS))
    .catch(() => undefined)
    .finally(ready);
};

/** Reloads after refetching failed modules, or installs a downloaded desktop update instead. */
export const reloadForNewVersion = async ({
  timeoutMs = UPDATE_ATTEMPT_TIMEOUT_MS,
  reload = leavePage,
}: { timeoutMs?: number; reload?: () => void } = {}): Promise<void> => {
  if (appUpdate) {
    installing ??= installAppUpdate(appUpdate, timeoutMs).finally(() => {
      installing = undefined;
    });
    return installing;
  }
  await refetchFailedModules(timeoutMs);
  let marked = false;
  try {
    // Plain renderer reloads do not go through Electron's quit/update guard. Check after prep.
    await runIfMeetingCaptureIdle(
      () => {
        if (isBundledApp()) {
          reload();
          return;
        }
        marked = true;
        reloadWithNavigationMarker(NEW_VERSION_NAVIGATION_PARAM, reload);
      },
      () => {
        throw new Error('Finish meeting transcription before reloading.');
      }
    );
    if (!marked) return;
    // A cancelled beforeunload, for example, leaves this document running.
    await new Promise((resolve) => setTimeout(resolve, PAGE_RELOAD_TIMEOUT_MS));
    throw new Error('The page did not reload for its update');
  } finally {
    if (marked) clearRecoveryMarker();
  }
};
