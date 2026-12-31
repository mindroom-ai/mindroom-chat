import type { APIResponse, BrowserContext, Page } from '@playwright/test';

/** Keep loading the app from its own origin, as Capacitor does in airplane mode. */
export const goOffline = async (context: BrowserContext, baseURL: string, browserName: string) => {
  // Chromium treats the intercepted app document as public address space.
  if (browserName === 'chromium') {
    await context.grantPermissions(['local-network-access'], { origin: baseURL });
  }
  await context.route('**/*', async (route) => {
    const request = route.request();
    if (new URL(request.url()).origin !== new URL(baseURL).origin) {
      await route.abort('internetdisconnected');
      return;
    }

    const resourceType = request.resourceType();
    let response: APIResponse;
    try {
      // Playwright retries only connection resets, which can occur during dev module loads.
      response = await route.fetch({ maxRetries: request.method() === 'GET' ? 2 : 0 });
    } catch (error) {
      console.warn('[offline app] fetch failed', { resourceType });
      throw error;
    }
    const status = response.status();
    if (status >= 400) {
      console.warn('[offline app] fetch returned an HTTP error', { resourceType, status });
    }
    try {
      await route.fulfill({ response });
    } catch (error) {
      console.warn('[offline app] fulfill failed', { resourceType });
      throw error;
    }
  });
  // Desktop WebKit blocks navigation before routes can serve bundled assets.
  if (browserName === 'webkit') {
    await context.addInitScript(() =>
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
    );
  } else {
    await context.setOffline(true);
  }
};

export const goOnline = async (context: BrowserContext, page: Page, browserName: string) => {
  await context.unrouteAll({ behavior: 'wait' });
  await context.setOffline(false);
  if (browserName === 'webkit') {
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
      window.dispatchEvent(new Event('online'));
    });
  }
};
