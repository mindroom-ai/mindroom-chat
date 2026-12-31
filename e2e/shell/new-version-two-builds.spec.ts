import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { previewBuildDir, serveBuild } from '../helpers/staticBuildServer';
import { launchWebKit, WEBKIT_EXECUTABLE } from '../helpers/webkit';
import { putPhoneDrawerAway } from '../helpers/phoneDrawer';

// A deployment replaces one build with the next while the app is open, with the service worker on
// (the production default). The commit's preview build is the first; the spec builds the same tree
// again with another version as the second, so the two differ as two deployments do: version.json,
// the worker, index.html and the chunks that carry the version. An open page must offer the new
// version within the five-minute check, a page the first build's worker serves after the
// deployment must offer it at once, and Reload must land on the second build. Chromium on a
// desktop and WebKit on a phone, against the disposable homeserver.
const PASSWORD = 'new-version-two-builds-password';
const RUN = Date.now().toString(36);
const FIRST = previewBuildDir();

test.use({ viewport: { width: 1280, height: 800 }, launchOptions: CHROMIUM_WITH_SCROLLBARS });
test.describe.configure({ mode: 'serial' });

const versionOf = (build: string): string =>
  (JSON.parse(readFileSync(join(build, 'version.json'), 'utf8')) as { version: string }).version;

/** The entry script index.html loads, which names the build by its content hash. */
const entryOf = (build: string): string => {
  const entry = /<script type="module"[^>]*\ssrc="([^"]+)"/.exec(
    readFileSync(join(build, 'index.html'), 'utf8')
  )?.[1];
  if (!entry) throw new Error(`no entry script in ${build}/index.html`);
  return entry;
};

let second: string | undefined;

test.beforeAll(async () => {
  if (!FIRST || !(await disposableHomeserverIsUp())) return;
  test.setTimeout(10 * 60_000);
  second = mkdtempSync(join(tmpdir(), 'mindroom-second-build-'));
  const build = spawnSync('npx', ['vite', 'build', '--outDir', second, '--emptyOutDir'], {
    env: { ...process.env, MINDROOM_BUILD_VERSION: `${versionOf(FIRST)}-next` },
    encoding: 'utf8',
    timeout: 9 * 60_000,
  });
  if (build.status !== 0) {
    throw new Error(`the second build failed:\n${(build.stderr || build.stdout).slice(-3000)}`);
  }
});

test.afterAll(() => {
  if (second) rmSync(second, { recursive: true, force: true });
});

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.skip(!FIRST, 'Needs the production build of scripts/e2e-slot.sh --preview');
});

const notice = (page: Page) => page.locator('[data-new-version-card]');
const reloadButton = (page: Page) =>
  notice(page).getByRole('button', { name: 'Reload', exact: true });
const announcement = (page: Page) => page.getByText('A new version of MindRoom is available.');

/** The build the page runs, by its entry script; empty while the page navigates. */
const runningEntry = (page: Page) =>
  page
    .evaluate(() => document.querySelector('script[type="module"][src]')?.getAttribute('src') ?? '')
    .catch(() => '');

/** The script URL of the worker that controls the page; empty while the page navigates. */
const controllerScript = (page: Page) =>
  page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? '').catch(() => '');

/** The script URL of the registration's waiting worker; empty when none waits. */
const waitingScript = (page: Page) =>
  page
    .evaluate(
      async () => (await navigator.serviceWorker.getRegistration('/'))?.waiting?.scriptURL ?? ''
    )
    .catch(() => '');

const shot = async (page: Page, name: string) => {
  const directory = process.env.NEW_VERSION_SHOTS;
  if (directory) await page.screenshot({ path: `${directory}/${name}.png` });
};

/** Serves the first build, then `deploy()` puts the second in its place. */
const withDeployment = async (
  run: (origin: string, deploy: () => void, disconnect: () => Promise<void>) => Promise<void>,
  options?: Parameters<typeof serveBuild>[1]
): Promise<void> => {
  let served = FIRST!;
  const server = await serveBuild(() => served, options);
  let closing: Promise<void> | undefined;
  const disconnect = () => (closing ??= server.close());
  const deploy = () => {
    served = second!;
  };
  try {
    await run(server.origin, deploy, disconnect);
  } finally {
    await disconnect();
  }
};

/** Signs a new account in on the first build and waits until its worker controls the page. */
const signInOnFirstBuild = async (page: Page, name: string) => {
  const user = await registerDisposableUser(`twobuilds_${name}_${RUN}`, PASSWORD);
  await loginWithPassword(page, { homeserver: HOMESERVER, ...user });
  await expect
    .poll(() => controllerScript(page), { timeout: 60_000 })
    .toContain(`version=${encodeURIComponent(versionOf(FIRST!))}`);
  expect(await runningEntry(page)).toBe(entryOf(FIRST!));
};

/** Reload from the notice lands on the second build, under its worker, and says nothing more. */
const reloadsIntoSecondBuild = async (page: Page) => {
  await reloadButton(page).click();
  await expect.poll(() => runningEntry(page), { timeout: 60_000 }).toBe(entryOf(second!));
  await expect
    .poll(() => controllerScript(page), { timeout: 60_000 })
    .toContain(`version=${encodeURIComponent(versionOf(second!))}`);
  await expect(page.getByRole('button', { name: 'Home', exact: true })).toBeVisible({
    timeout: 60_000,
  });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(2_000);
  await expect(announcement(page)).toHaveCount(0);
  // A plain reload stays on it.
  expect(page.url()).not.toContain('new-version-navigation');
  await page.reload();
  await expect.poll(() => runningEntry(page), { timeout: 60_000 }).toBe(entryOf(second!));
};

const longOpenTab = async (page: Page, name: string, deploy: () => void) => {
  await page.clock.install();
  await signInOnFirstBuild(page, name);
  await putPhoneDrawerAway(page);
  await expect(announcement(page)).toHaveCount(0);
  deploy();
  // Nothing tells the page; only its five-minute check can.
  await page.clock.fastForward('05:05');
  await expect(announcement(page)).toBeVisible({ timeout: 30_000 });
  // The second build's worker stays waiting while this page runs the first build.
  await expect
    .poll(() => waitingScript(page), { timeout: 60_000 })
    .toContain(`version=${encodeURIComponent(versionOf(second!))}`);
  await page.waitForTimeout(2_000);
  expect(await controllerScript(page)).toContain(
    `version=${encodeURIComponent(versionOf(FIRST!))}`
  );
  await shot(page, `long-open-${name}`);
  await reloadsIntoSecondBuild(page);
};

const reloadAfterDeployment = async (page: Page, name: string, deploy: () => void) => {
  await signInOnFirstBuild(page, name);
  deploy();
  // A reload (a discarded tab coming back, an app relaunched) is answered by the first build's
  // worker with the first build.
  await page.reload();
  await expect(page.getByRole('button', { name: 'Home', exact: true })).toBeVisible({
    timeout: 60_000,
  });
  expect(await runningEntry(page)).toBe(entryOf(FIRST!));
  await putPhoneDrawerAway(page);
  await expect(announcement(page)).toBeVisible({ timeout: 15_000 });
  await shot(page, `reload-${name}`);
  await reloadsIntoSecondBuild(page);
};

const onWebKitPhone = async (origin: string, check: (page: Page) => Promise<void>) => {
  const webkit: Browser = await launchWebKit();
  try {
    const context = await webkit.newContext({
      baseURL: origin,
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      serviceWorkers: 'allow',
    });
    await check(await context.newPage());
  } finally {
    await webkit.close();
  }
};

const onChromium = async (
  browser: Browser,
  origin: string,
  check: (page: Page) => Promise<void>
) => {
  const context = await browser.newContext({ baseURL: origin });
  try {
    await check(await context.newPage());
  } finally {
    await context.close();
  }
};

const withChromiumDeployment = (
  browser: Browser,
  run: (page: Page, deploy: () => void) => Promise<void>,
  options?: Parameters<typeof serveBuild>[1]
) =>
  withDeployment(
    (origin, deploy) => onChromium(browser, origin, (page) => run(page, deploy)),
    options
  );

const checkForDeployment = (page: Page) =>
  page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

const expectSignedIn = (page: Page) =>
  expect(page.getByRole('button', { name: 'Home', exact: true })).toBeVisible({ timeout: 60_000 });

const deployToOpenPage = async (page: Page, name: string, deploy: () => void) => {
  await signInOnFirstBuild(page, name);
  await putPhoneDrawerAway(page);
  deploy();
  await checkForDeployment(page);
};

test('a long-open tab offers the next build within five minutes and reloads into it (Chromium)', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  await withChromiumDeployment(browser, (page, deploy) =>
    longOpenTab(page, 'chromium-open', deploy)
  );
});

test('a page the previous worker serves after a deployment offers the next build at once (Chromium)', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  await withChromiumDeployment(browser, (page, deploy) =>
    reloadAfterDeployment(page, 'chromium-reload', deploy)
  );
});

type Held = 'install' | 'sw.js';

/** Reload works while the second build's worker cannot finish: its files or its script never arrive. */
const reloadsPastStalledWorker = async (
  held: Held,
  name: string,
  onPage: (origin: string, check: (page: Page) => Promise<void>) => Promise<void>
) => {
  let deployed = false;
  let sawStall = false;
  await withDeployment(
    (origin, deploy, disconnect) =>
      onPage(origin, async (page) => {
        await page.clock.install();
        await deployToOpenPage(page, `${name}-stalled-${held.replace('.', '-')}`, () => {
          deploy();
          deployed = true;
        });
        await expect.poll(() => sawStall, { timeout: 30_000 }).toBe(true);
        // Let the card's readiness deadline expire without releasing the held requests.
        await page.clock.fastForward(121_000);
        await expect(reloadButton(page)).toBeEnabled();
        await reloadButton(page).click({ noWaitAfter: true });
        // Less than the old click's 10 s install wait, even if the registration call returns.
        await expect.poll(() => runningEntry(page), { timeout: 8_000 }).toBe(entryOf(second!));
        await expectSignedIn(page);
        const firstVersion = `version=${encodeURIComponent(versionOf(FIRST!))}`;
        expect(await controllerScript(page)).toContain(firstVersion);

        // The old worker still controls this page, but goes to the server first.
        expect(page.url()).not.toContain('new-version-navigation');
        await page.reload();
        await expect.poll(() => runningEntry(page)).toBe(entryOf(second!));
        await expectSignedIn(page);
        expect(await controllerScript(page)).toContain(firstVersion);

        // Cut off the build server itself: WebKit offline mode can fail before reaching the worker.
        await disconnect();
        await page.reload({ waitUntil: 'domcontentloaded' });
        await expect.poll(() => runningEntry(page)).toBe(entryOf(FIRST!));
        await expectSignedIn(page);
      }),
    {
      intercept: (request, _response, url) => {
        if (!deployed) return false;
        const stall =
          held === 'sw.js'
            ? url.pathname === '/sw.js'
            : url.pathname.startsWith('/assets/') &&
              (request.headers.referer ?? '').includes('/sw.js?');
        sawStall ||= stall;
        return stall;
      },
    }
  );
};

for (const held of ['install', 'sw.js'] as const) {
  test(`Reload reaches the server while the new worker's ${held} stalls (Chromium)`, async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    await reloadsPastStalledWorker(held, 'chromium', (origin, check) =>
      onChromium(browser, origin, check)
    );
  });

  test(`Reload reaches the server while the new worker's ${held} stalls (WebKit phone)`, async () => {
    test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
    test.setTimeout(120_000);
    await reloadsPastStalledWorker(held, 'webkit', onWebKitPhone);
  });
}

test('Reload starts the next build from the files its waiting worker already has (Chromium)', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  let refuseAssets = false;
  let refusedEntries = 0;
  await withChromiumDeployment(
    browser,
    async (page, deploy) => {
      await deployToOpenPage(page, 'staged-files', deploy);
      await expect
        .poll(() => waitingScript(page), { timeout: 60_000 })
        .toContain(`version=${encodeURIComponent(versionOf(second!))}`);
      await expect(reloadButton(page)).toBeEnabled({ timeout: 30_000 });
      refuseAssets = true;
      await reloadsIntoSecondBuild(page);
      expect(refusedEntries).toBe(0);
    },
    {
      // Without the HTTP cache every file has to come from the worker or the server.
      immutable: () => false,
      intercept: (_request, response, url) => {
        if (!refuseAssets || !url.pathname.startsWith('/assets/')) return false;
        if (url.pathname === entryOf(second!)) refusedEntries += 1;
        response.writeHead(502).end();
        return true;
      },
    }
  );
});

test('a 502 during Reload keeps the old build usable and Reload works when the server recovers (Chromium)', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  let unavailable = true;
  let failedNavigations = 0;
  await withChromiumDeployment(
    browser,
    async (page, deploy) => {
      await deployToOpenPage(page, 'bad-gateway', deploy);
      await expect(reloadButton(page)).toBeEnabled({ timeout: 30_000 });
      await Promise.all([
        page.waitForEvent('load'),
        reloadButton(page).click({ noWaitAfter: true }),
      ]);
      await expect.poll(() => failedNavigations).toBe(1);
      await expectSignedIn(page);
      expect(await runningEntry(page)).toBe(entryOf(FIRST!));
      expect(page.url()).not.toContain('new-version-navigation');
      await expect(reloadButton(page)).toBeEnabled({ timeout: 30_000 });

      unavailable = false;
      await reloadsIntoSecondBuild(page);
    },
    {
      intercept: (_request, response, url) => {
        if (!unavailable || url.searchParams.get('new-version-navigation') !== '1') return false;
        failedNavigations += 1;
        response.writeHead(502, { 'Content-Type': 'text/html' }).end('<title>Bad Gateway</title>');
        return true;
      },
    }
  );
});

test('cancelling beforeunload gives the Reload button back (Chromium)', async ({ browser }) => {
  test.setTimeout(120_000);
  await withChromiumDeployment(browser, async (page, deploy) => {
    await deployToOpenPage(page, 'cancel-reload', deploy);
    await expect(reloadButton(page)).toBeEnabled({ timeout: 30_000 });
    await page.evaluate(() => {
      window.addEventListener('beforeunload', (event) => event.preventDefault(), { once: true });
    });
    const dismissed = page.waitForEvent('dialog').then(async (dialog) => {
      await dialog.dismiss();
      return dialog.type();
    });
    await reloadButton(page).click({ noWaitAfter: true });
    expect(await dismissed).toBe('beforeunload');
    expect(await runningEntry(page)).toBe(entryOf(FIRST!));
    await expect(reloadButton(page)).toBeEnabled({ timeout: 9_000 });
    expect(page.url()).not.toContain('new-version-navigation');
    await reloadsIntoSecondBuild(page);
  });
});

test('a page the previous worker serves after a deployment offers the next build at once (WebKit phone)', async () => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  test.setTimeout(240_000);
  await withDeployment((origin, deploy) =>
    onWebKitPhone(origin, (page) => reloadAfterDeployment(page, 'webkit-reload', deploy))
  );
});

test('a long-open tab offers the next build within five minutes (WebKit phone)', async () => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  test.setTimeout(240_000);
  await withDeployment((origin, deploy) =>
    onWebKitPhone(origin, (page) => longOpenTab(page, 'webkit-open', deploy))
  );
});
