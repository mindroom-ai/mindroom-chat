import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { e2eClientConfig } from '../../scripts/e2e-client-config.mjs';
import playwrightConfig from '../../playwright.config';

type Middleware = (
  req: { url?: string },
  res: { setHeader: (name: string, value: string) => void; end: (body: string) => void },
  next: () => void
) => void;

const installMiddleware = (provisioningUrl: string | undefined, homeserver?: string) => {
  const middlewares: Middleware[] = [];
  const plugin = e2eClientConfig(provisioningUrl, homeserver);
  plugin.configureServer({ middlewares: { use: (fn: Middleware) => middlewares.push(fn) } });
  return middlewares;
};

const request = (middleware: Middleware, url: string) => {
  const res = { setHeader: vi.fn(), end: vi.fn() };
  const next = vi.fn();
  middleware({ url }, res, next);
  return { res, next };
};

describe('e2e client config', () => {
  it('points provisioning at the local dev server so browser tests never reach the hosted service', () => {
    const [middleware] = installMiddleware('http://127.0.0.1:4173');
    const hosted = JSON.parse(readFileSync('config/mindroom.json', 'utf8'));

    const { res, next } = request(middleware!, '/config.json?cache=1');

    expect(next).not.toHaveBeenCalled();
    const served = JSON.parse(res.end.mock.calls[0]![0]);
    expect(served.sidebar.mindRoomProvisioningUrl).toBe('http://127.0.0.1:4173');
    // The start prompt is off for the specs, which ask for it where they test it.
    expect(served.encryptionRecovery.promptAtStart).toBe(false);
    // So is the offer of the interface tour, a card no other spec expects.
    expect(served.tour.offerAtStart).toBe(false);
    expect({
      ...served,
      sidebar: { ...served.sidebar, mindRoomProvisioningUrl: undefined },
      encryptionRecovery: undefined,
      tour: undefined,
    }).toEqual({
      ...hosted,
      sidebar: { ...hosted.sidebar, mindRoomProvisioningUrl: undefined },
      encryptionRecovery: undefined,
      tour: undefined,
    });
  });

  it('lists only the given homeserver, as the default, so /login opens on it', () => {
    const [middleware] = installMiddleware('http://127.0.0.1:4350', 'http://127.0.0.1:28150');

    const served = JSON.parse(request(middleware!, '/config.json').res.end.mock.calls[0]![0]);

    expect(served.homeserverList).toEqual(['http://127.0.0.1:28150']);
    expect(served.defaultHomeserver).toBe(0);
  });

  it('leaves other requests and non-e2e servers alone', () => {
    const [middleware] = installMiddleware('http://127.0.0.1:4173');
    expect(request(middleware!, '/home/').next).toHaveBeenCalledTimes(1);
    expect(installMiddleware(undefined)).toHaveLength(0);
  });

  it('is enabled for the Playwright dev server', () => {
    const webServer = playwrightConfig.webServer;
    expect(Array.isArray(webServer)).toBe(false);
    expect(
      webServer && !Array.isArray(webServer)
        ? webServer.env?.MINDROOM_E2E_PROVISIONING_URL
        : undefined
    ).toBe(new URL(String(playwrightConfig.use?.baseURL)).origin);
  });

  it.each([
    { ci: '', video: 'on-first-retry' },
    { ci: '1', video: 'retain-on-failure' },
  ])("uses '$video' for Playwright video when CI='$ci'", async ({ ci, video }) => {
    vi.stubEnv('CI', ci);
    try {
      vi.resetModules();
      const { default: config } = await import('../../playwright.config');
      expect(config.use?.video).toBe(video);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
