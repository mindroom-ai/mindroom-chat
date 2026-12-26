import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  appServiceWorkerScriptUrl,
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
      const registration = { scope: new URL(scope, window.location.origin).href };
      const register = vi.fn().mockResolvedValue(registration);
      const getRegistration = vi.fn().mockResolvedValue(registration);
      const container = Object.assign(new EventTarget() as ServiceWorkerContainer, {
        register,
        getRegistration,
      });

      await registerAppServiceWorker(container, appServiceWorkerScriptUrl('abc123'));
      await expect(getAppServiceWorkerRegistration(container)).resolves.toBe(registration);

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

  it('ignores a parent registration returned by the browser', async () => {
    vi.stubGlobal('window', { location: { origin: 'https://chat.example.com' } });
    vi.stubGlobal('__APP_BASE_PATH__', '/team/chat');
    const container = Object.assign(new EventTarget() as ServiceWorkerContainer, {
      getRegistration: vi.fn().mockResolvedValue({ scope: 'https://chat.example.com/' }),
    });

    await expect(getAppServiceWorkerRegistration(container)).resolves.toBeUndefined();
  });
});
