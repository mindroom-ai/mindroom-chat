import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
import { waitForLoggedInShell } from './auth';

type JourneyError = {
  kind: 'pageerror' | 'console.error' | 'http';
  message: string;
};

/** Attach before the first navigation; the listeners stay active across reloads. */
export const attachJourneyGuards = (
  page: Page,
  { allow }: { allow?: (error: JourneyError) => boolean } = {}
) => {
  const errors: JourneyError[] = [];
  const record = (error: JourneyError) => {
    if (!allow?.(error)) errors.push(error);
  };
  page.on('pageerror', (error) => record({ kind: 'pageerror', message: error.message }));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    // Chromium's native network lines aren't console.error calls. Check 5xx via responses instead.
    if (message.args().length === 0 && message.text().startsWith('Failed to load resource:'))
      return;
    record({ kind: 'console.error', message: message.text() });
  });
  page.on('response', (response) => {
    if (response.status() < 500) return;
    const { origin, pathname } = new URL(response.url());
    record({
      kind: 'http',
      message: `${response.status()} ${response.request().method()} ${origin}${pathname}`,
    });
  });
  return {
    assertNoJourneyErrors: () => expect(errors, 'browser errors across the journey').toEqual([]),
  };
};

/** The disposable Tuwunel has no TURN service. Allow only the SDK's exact 404 diagnostic. */
export const attachDisposableJourneyGuards = (page: Page, homeserver: string) => {
  const turn = `${homeserver}/_matrix/client/v3/voip/turnServer`;
  const missingTurn = `Failed to get TURN URIs M_NOT_FOUND: MatrixError: [404] M_NOT_FOUND: Not Found (${turn})`;
  return attachJourneyGuards(page, {
    allow: ({ kind, message }) =>
      kind === 'console.error' && message.split('\n')[0] === missingTurn,
  });
};

/** `check` should reopen any transient panel and await the persisted UI, not a local echo. */
export const assertReloadPersists = async (page: Page, check: () => Promise<void>) => {
  await test.step('Reload and verify persisted state', async () => {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForLoggedInShell(page);
    await check();
  });
};

type CheckControls = (...controls: Locator[]) => Promise<void>;

/** Check actual app themes (following the system) at both desktop and phone widths. */
export const checkThemeAndNarrowLayout = async (
  page: Page,
  { checkVisible }: { checkVisible: (check: CheckControls) => Promise<void> }
) => {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('Journey layout checks require a configured viewport');
  const systemTheme = () =>
    page.evaluate(() => (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  const originalScheme = await systemTheme();
  const root = page.locator('html');
  const originalTheme = await root.getAttribute('data-theme-kind');
  const check: CheckControls = async (...controls) => {
    await Promise.all(
      controls.map(async (control) => {
        await expect(control).toBeVisible();
        // Unlike toBeVisible, this also rejects controls clipped by scroll containers.
        await expect(control).toBeInViewport({ ratio: 0.99 });
      })
    );
    await expect
      .poll(() => root.evaluate((element) => element.scrollWidth - element.clientWidth), {
        message: 'horizontal document overflow in pixels',
      })
      .toBeLessThanOrEqual(1);
  };
  const checkTheme = (colorScheme: 'light' | 'dark', layout: string) =>
    test.step(`${colorScheme} theme at ${layout} width`, async () => {
      await page.emulateMedia({ colorScheme });
      await expect(root).toHaveAttribute('data-theme-kind', colorScheme);
      await checkVisible(check);
    });

  try {
    await checkTheme('light', 'desktop');
    await checkTheme('dark', 'desktop');
    await page.setViewportSize({ width: 390, height: 844 });
    await checkTheme('light', 'phone');
    await checkTheme('dark', 'phone');
  } finally {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme: null });
    if ((await systemTheme()) !== originalScheme)
      await page.emulateMedia({ colorScheme: originalScheme });
  }
  if (originalTheme) await expect(root).toHaveAttribute('data-theme-kind', originalTheme);
};

export const captureJourneyShot = async (page: Page, testInfo: TestInfo, name: string) => {
  if (process.env.E2E_CAPTURE_SCREENSHOTS !== '1') return;
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, animations: 'disabled' });
  await testInfo.attach(name, { path, contentType: 'image/png' });
};
