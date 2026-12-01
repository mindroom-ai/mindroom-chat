import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createThreadFixture,
  joinRoom,
  registerAgentAccount,
  sendRoomMessage,
} from '../helpers/matrix';
import { closePanel, openPanel, panelLocator } from '../helpers/sidePanels';
import { serveBuild } from '../helpers/staticBuildServer';
import { onWebKitPage, WEBKIT_EXECUTABLE } from '../helpers/webkit';

const DESKTOP = { viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference' } as const;
const COMPUTER_API = 'http://127.0.0.1:28179';
const ITEM = 'https://example.org/panel-items/tide-chart';
const TOLERANCE = 5;
const NOTE =
  'Check the tide marks along the wooden pilings before launching the survey boat. Record the direction of the wind, the height of the waves at the stone breakwater, and the color of the marker at each channel entrance.';
const paragraphs = (label: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${label} ${i + 1}: ${NOTE}`);
const message = (id: string) => `[data-message-id="${id}"]`;
const CASES = ['unmeasured thread', 'tall message', 'latest message', 'Classic history'] as const;
type Scenario = (typeof CASES)[number] | 'message link';

const seed = async (scenario: Scenario) => {
  const viewer = await registerDisposableUser(`tide_${randomUUID().slice(0, 8)}`, randomUUID());
  const agent = await registerAgentAccount(HOMESERVER, 'tide');
  const room = await createThreadFixture(HOMESERVER, viewer.accessToken, {
    name: 'Tide survey',
    rootBody: 'Survey the south inlet',
    replyBody: 'The survey boat is ready.',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, room.roomId);
  const send = (body: string, own = false, html?: string) =>
    sendRoomMessage(HOMESERVER, (own ? viewer : agent).accessToken, room.roomId, {
      msgtype: 'm.text',
      body,
      ...(html ? { format: 'org.matrix.custom.html', formatted_body: html } : {}),
      ...(scenario === 'Classic history'
        ? {}
        : { 'm.relates_to': { rel_type: 'm.thread', event_id: room.rootId } }),
    });
  const fill = async (label: string, count: number) => {
    let first: string | undefined;
    for (let i = 1; i <= count; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const id = await send(paragraphs(`${label} ${i}`, 3).join('\n\n'), i % 2 === 0);
      first ??= id;
    }
    return first;
  };
  const history =
    scenario === 'unmeasured thread' ||
    scenario === 'Classic history' ||
    scenario === 'latest message';
  const oldest = history ? await fill('Survey entry', 35) : undefined;
  const guide = paragraphs('Inlet guide', 24);
  let linkEvent: string | undefined;
  if (scenario === 'tall message') {
    const ending = ['Return to the dock.', 'Tie off the boat.', 'Check the mooring.'];
    await send([...guide, ...ending].join('\n\n'));
  } else if (scenario === 'message link') {
    const link = `<p><a href="${ITEM}">View the tide chart</a></p><ul><li>Pack a dry bag.</li></ul>`;
    const html = guide.map((p) => `<p>${p}</p>`).join('') + link;
    linkEvent = await send([...guide, ITEM, 'Pack a dry bag.'].join('\n\n'), false, html);
  }
  const target = await send('The north marker is blue.', true);
  await fill('Follow-up', 8); // Keep the target well above latest without having to page back.
  const latest = scenario === 'latest message' ? `${NOTE} ${NOTE} ${NOTE}` : 'Log complete.';
  const newest = await send(latest, true);
  return { ...room, viewer, agent, oldest, target, newest, linkEvent };
};

const placeNearTop = async (scroller: Locator, selector: string, inset: number) => {
  // End the opening pin before positioning the reading line, as in the phone regression spec.
  await scroller.dispatchEvent('pointerdown');
  await scroller.dispatchEvent('pointerup');
  const position = () =>
    scroller.evaluate(
      (area, { match, offset }) => {
        const box = area.querySelector(match)?.getBoundingClientRect();
        if (!box) return Number.POSITIVE_INFINITY;
        const padding = Number.parseFloat(getComputedStyle(area).scrollPaddingTop) || 0;
        const delta = box.top - area.getBoundingClientRect().top - padding - offset;
        if (Math.abs(delta) > 1) area.scrollTop += delta;
        return Math.abs(delta);
      },
      { match: selector, offset: inset }
    );
  await expect.poll(position).toBeLessThanOrEqual(1);
};

type Sample = { width: number; gap: number; y: number | null };
const measureMotion = async (
  scroller: Locator,
  { selector, pinned, label }: { selector: string; pinned: boolean; label: string },
  action: () => Promise<void>
) => {
  const probe = await scroller.evaluateHandle(
    (area, { match, latest }) => {
      const samples: Sample[] = [];
      const read = () => {
        const box = area.querySelector(match)?.getBoundingClientRect();
        const view = area.getBoundingClientRect();
        const style = getComputedStyle(area);
        const bottom = view.bottom - (Number.parseFloat(style.scrollPaddingBottom) || 0);
        const top = view.top + (Number.parseFloat(style.scrollPaddingTop) || 0);
        const visible = box && box.bottom > top && box.top < bottom;
        samples.push({
          width: view.width,
          gap: area.scrollHeight - area.clientHeight - area.scrollTop,
          y: visible ? (latest ? bottom - box.bottom : box.top - view.top) : null,
        });
      };
      read();
      let frame = requestAnimationFrame(function sample() {
        // Read after ResizeObserver callbacks, not before the timeline sees the rewrap.
        window.setTimeout(read, 0);
        frame = requestAnimationFrame(sample);
      });
      return async () => {
        // The final width report can arrive after the panel's motion attribute clears.
        // Keep sampling through both settle frames and their ResizeObserver callbacks.
        await new Promise<void>((done) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 0)));
          });
        });
        cancelAnimationFrame(frame);
        read();
        return samples;
      };
    },
    { match: selector, latest: pinned }
  );
  await action();
  const samples = await probe.evaluate((finish) => finish());
  await probe.dispose();
  const before = samples[0]!;
  const after = samples.at(-1)!;
  const delta = (y: number | null) => (y === null || before.y === null ? NaN : y - before.y);
  const peak = Math.max(0, ...samples.map(({ y }) => Math.abs(delta(y))).filter(Number.isFinite));
  const missing = samples.filter(({ y }) => y === null).length;
  // eslint-disable-next-line no-console
  console.log(
    `[${label}] drift=${delta(after.y).toFixed(2)}px peak=${peak.toFixed(2)}px missing=${missing}`
  );
  expect.soft(missing, `${label}: target stayed mounted and in view`).toBe(0);
  expect.soft(peak, `${label}: peak vertical drift (px)`).toBeLessThanOrEqual(TOLERANCE);
  const [low, high] = [Math.min(before.width, after.width), Math.max(before.width, after.width)];
  expect.soft(high - low, `${label}: conversation resized`).toBeGreaterThan(100);
  const animated = samples.some(({ width }) => width > low + 1 && width < high - 1);
  expect.soft(animated, `${label}: intermediate panel width`).toBe(true);
  if (pinned) {
    // A held-height pass may expose a temporary spacer; the message above the composer is
    // the per-frame invariant. The actual end also has to match once the panel settles.
    const gap = Math.max(Math.abs(before.gap), Math.abs(after.gap));
    expect.soft(gap, `${label}: distance from latest (px)`).toBeLessThanOrEqual(TOLERANCE);
  } else expect.soft(before.gap, `${label}: away from the latest`).toBeGreaterThan(300);
};

const check = async (page: Page, engine: string, scenario: Scenario, origin?: string) => {
  const room = await seed(scenario);
  const classic = scenario === 'Classic history';
  const pinned = scenario === 'latest message';
  // Members has a header button before it has been shown; Computer starts in the room menu.
  const core = pinned ? 'members' : 'computer';
  const errors: string[] = [];
  page.on('pageerror', ({ message: text }) => {
    if (/ResizeObserver loop/.test(text)) errors.push(text);
  });
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const loops: string[] = [];
    Object.assign(window, { resizeLoops: loops });
    window.addEventListener('error', (event) => {
      if (/ResizeObserver loop/.test(event.message)) loops.push(event.message);
    });
    localStorage.setItem('settings', JSON.stringify({ isPeopleDrawer: false }));
  });
  await page.route(`${COMPUTER_API}/**`, (route) => route.fulfill({ status: 400, json: {} }));
  await page.route('**/config.json', async (route) => {
    const config = await (await route.fetch()).json();
    const mindroom = { ...config.mindroom, computers: { apiUrl: COMPUTER_API } };
    await route.fulfill({ json: { ...config, mindroom } });
  });
  if (room.linkEvent)
    await page.context().route('https://example.org/**', (route) => route.abort());
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    ...room.viewer,
    baseUrl: origin,
    showToolCalls: false,
  });
  if (classic) {
    await page.evaluate(
      (id) => localStorage.setItem(`roomViewMode:${id}`, '"classic"'),
      room.roomId
    );
  }
  const query = classic ? '' : `?threadId=${encodeURIComponent(room.rootId)}`;
  const path = `/home/${encodeURIComponent(room.roomId)}${query}`;
  await page.goto(origin ? new URL(path, origin).href : path);
  const scroller = classic
    ? page.getByTestId('room-virtual-inner').locator('xpath=../..')
    : page.locator('[data-testid="thread-column"] [data-thread-header-scroller]');
  await expect(scroller.locator(message(room.newest))).toBeVisible({ timeout: 60_000 });
  const selector = room.linkEvent
    ? `${message(room.linkEvent)} a[href="${ITEM}"]`
    : message(pinned ? room.newest : room.target);
  if (pinned) {
    await expect
      .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeLessThanOrEqual(TOLERANCE);
  } else {
    // In the tall case, leave only the guide's short ending in view just above the target.
    await placeNearTop(scroller, selector, scenario === 'tall message' ? 60 : 6);
  }
  if (room.oldest) await expect(scroller.locator(message(room.oldest))).toHaveCount(0);

  const panel = panelLocator(page, room.linkEvent ? 'plugin' : core);
  const title = `${engine} ${scenario}`;
  await measureMotion(scroller, { selector, pinned, label: `${title} open` }, async () => {
    if (room.linkEvent) {
      await scroller.locator(selector).click();
      await expect(panel.getByTestId('example-panel-item')).toHaveText(
        'Example panel item tide-chart'
      );
    } else await openPanel(page, room, core);
    await expect(panel).not.toHaveAttribute('data-panel-motion', 'enter');
  });
  await measureMotion(scroller, { selector, pinned, label: `${title} close` }, async () => {
    // The link's second click follows its URL; close from the panel and track the link's geometry.
    if (room.linkEvent) {
      await panel.getByRole('button', { name: 'Close Example panel', exact: true }).click();
      await expect(panel).toHaveCount(0);
    } else await closePanel(page, core);
  });
  const loops = await page.evaluate(
    () => (window as unknown as { resizeLoops: string[] }).resizeLoops
  );
  expect([...loops, ...errors], `${title}: ResizeObserver loop errors`).toEqual([]);
};

const onDesktop = (scenario: Scenario, origin?: () => string) => {
  test(`${scenario} keeps its place beside an animated panel (Chromium)`, ({ page }) =>
    check(page, 'Chromium', scenario, origin?.()));
  test(`${scenario} keeps its place beside an animated panel (WebKit)`, async ({ baseURL }) => {
    test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
    await onWebKitPage({ ...DESKTOP, baseURL }, (page) =>
      check(page, 'WebKit', scenario, origin?.())
    );
  });
};

test.use({ ...DESKTOP, serviceWorkers: 'block' });
test.describe.configure({ timeout: 120_000 });
test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});
for (const scenario of CASES) onDesktop(scenario);

test.describe('example client plugin', () => {
  let server: Awaited<ReturnType<typeof serveBuild>> | undefined;
  test.beforeAll(async () => {
    if (!(await disposableHomeserverIsUp())) return;
    test.setTimeout(10 * 60_000);
    const build = join(test.info().project.outputDir, `side-panel-plugin-${randomUUID()}`);
    const plugin = resolve('src/app/plugins/__fixtures__/example-plugin');
    const result = spawnSync('npx', ['vite', 'build', '--outDir', build, '--emptyOutDir'], {
      env: { ...process.env, MINDROOM_CLIENT_PLUGINS: plugin },
      encoding: 'utf8',
      timeout: 9 * 60_000,
    });
    if (result.status !== 0) {
      throw new Error(
        `Example plugin build failed: ${(result.stderr || result.stdout).slice(-3000)}`
      );
    }
    server = await serveBuild(build);
  });
  test.afterAll(() => server?.close());
  onDesktop('message link', () => {
    if (!server) throw new Error('Example plugin server did not start');
    return server.origin;
  });
});
