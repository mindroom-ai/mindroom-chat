import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getAppServiceWorkerRegistration,
  registerAppServiceWorker,
} from './serviceWorkerRegistration';

describe('application service worker registration', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['/', '/sw.js', '/'],
    ['/team/chat', '/team/chat/sw.js', '/team/chat/'],
  ])(
    'uses the same deployment scope for installation and lookup (%s)',
    async (basePath, scriptPath, scope) => {
      vi.stubGlobal('window', { location: { origin: 'https://chat.example.com' } });
      vi.stubGlobal('__APP_BASE_PATH__', basePath);
      vi.stubGlobal('__SERVICE_WORKER_NAVIGATION_FALLBACK_EXCLUDE_PATHS__', [
        '/other-app',
        '/control-panel/',
      ]);
      const register = vi.fn<ServiceWorkerContainer['register']>();
      const getRegistration = vi.fn<ServiceWorkerContainer['getRegistration']>();
      const container = Object.assign(new EventTarget() as ServiceWorkerContainer, {
        register,
        getRegistration,
      });

      await registerAppServiceWorker(container, 'abc123');
      await getAppServiceWorkerRegistration(container);

      const expected = new URL(scriptPath, 'https://chat.example.com');
      expected.searchParams.set('version', 'abc123');
      expected.searchParams.set('non-disruptive-update', '1');
      expected.searchParams.append('navigation-fallback-exclude', '/other-app');
      expected.searchParams.append('navigation-fallback-exclude', '/control-panel');
      expect(register).toHaveBeenCalledExactlyOnceWith(expected, {
        scope,
        type: 'classic',
        updateViaCache: 'none',
      });
      expect(getRegistration).toHaveBeenCalledExactlyOnceWith(scope);
    }
  );
});
