import { expect, test, type Locator, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { loginWithPassword, waitForLoggedInShell } from '../helpers/auth';
import {
  createDefaultThreadFilterState,
  createPrivateRoom,
  loginToMatrix,
  seedRoomOverviewState,
  sendRoomMessage,
} from '../helpers/matrix';
import {
  holdNextPanelMotion,
  setPanelPlaybackRate,
  watchPanelMotion,
  type PanelMotionWindow,
} from '../helpers/panelMotion';
import { blockWebKitServiceWorkers } from '../helpers/webkit';

// Panels beside the content (the page navigation and the room's members panel) open and close in
// one motion: their width changes frame by frame, never in a jump, and the conversation beside
// them keeps its place. Reduced motion switches at once.
//
// Each motion is checked twice. Held: the panel's animation is paused as it starts and stepped
// through six rendered frames, which no busy machine can skip. Live: every frame is sampled while
// it runs at a quarter of its speed, counting React's commits meanwhile:
// the browser moves the panel, React renders a few times per toggle, not once per frame. Long
// tasks are read from a Chrome trace in thread CPU time, which a busy machine does not stretch, and
// count only in a production build (`e2e-slot --preview`).

test.skip(!hasPrimaryCredentials(), 'Requires a local Matrix test account.');
test.use({ viewport: { width: 1280, height: 900 }, video: 'off', ...blockWebKitServiceWorkers });

const NAV = '[data-testid="resizable-page-nav"]';
const MEMBERS = '[data-testid="resizable-members-panel"]';

test.beforeEach(async ({ page }) => {
  // The local Matrix fixture has no provisioning service.
  await page.route('**/v1/local-mindroom/connections', (route) =>
    route.fulfill({ json: { connections: [] } })
  );
  await watchPanelMotion(page);
  // Counts React's commits through the hook React DevTools uses (also in production builds).
  await page.addInitScript(() => {
    const commits = { count: 0 };
    Object.assign(window, {
      panelCommits: commits,
      __REACT_DEVTOOLS_GLOBAL_HOOK__: {
        supportsFiber: true,
        isDisabled: false,
        renderers: new Map(),
        inject: () => 1,
        checkDCE: () => undefined,
        onScheduleFiberRoot: () => undefined,
        onCommitFiberUnmount: () => undefined,
        onPostCommitFiberRoot: () => undefined,
        onCommitFiberRoot: () => {
          commits.count += 1;
        },
      },
    });
  });
});

type Sampling = {
  widths: number[];
  contentWidths: number[];
  /** React commits while the widths were sampled. */
  commits: number;
};

/**
 * The width of the panel (0 once it is gone) and of its content on every animation frame for
 * `ms` after `action` starts, and how many times React committed meanwhile.
 */
const sample = async (
  page: Page,
  selector: string,
  action: () => Promise<unknown>,
  ms = 1_600
): Promise<Sampling> => {
  await page.evaluate(
    ({ selector: panelSelector, ms: duration }) => {
      const widths: number[] = [];
      const contentWidths: number[] = [];
      const start = performance.now();
      const { panelCommits } = window as unknown as { panelCommits: { count: number } };
      const commitsBefore = panelCommits.count;
      Object.assign(window, {
        panelSampling: new Promise<Sampling>((resolve) => {
          const frame = () => {
            const panel = document.querySelector(panelSelector);
            widths.push(panel ? panel.getBoundingClientRect().width : 0);
            const content = panel?.querySelector(':scope > :first-child > *');
            contentWidths.push(content ? content.getBoundingClientRect().width : 0);
            if (performance.now() - start < duration) requestAnimationFrame(frame);
            else resolve({ widths, contentWidths, commits: panelCommits.count - commitsBefore });
          };
          requestAnimationFrame(frame);
        }),
      });
    },
    { selector, ms }
  );
  await action();
  return page.evaluate(
    () => (window as unknown as { panelSampling: Promise<Sampling> }).panelSampling
  );
};

type TraceEvent = {
  name: string;
  ph: string;
  pid: number;
  tid: number;
  ts: number;
  dur?: number;
  tdur?: number;
  args?: { name?: string; data?: { type?: string } };
};

type TaskTime = { wall: number; cpu: number };

/**
 * The page's main-thread work while `action` clicks and `ms` after: the task that handled the
 * click (React showing or hiding a panel, as before panels moved) and the longest of the others
 * (the motion's frames), each in wall time and in the thread CPU time it took (ms).
 */
const traceToggle = async (page: Page, action: () => Promise<unknown>, ms = 600) => {
  const browser = page.context().browser();
  if (!browser) throw new Error('No browser to trace.');
  await browser.startTracing(page, { categories: ['toplevel', 'devtools.timeline'] });
  await action();
  await page.waitForTimeout(ms);
  const { traceEvents } = JSON.parse((await browser.stopTracing()).toString()) as {
    traceEvents: TraceEvent[];
  };
  const on = (thread: TraceEvent) => (event: TraceEvent) =>
    event.pid === thread.pid && event.tid === thread.tid && event.ph === 'X';
  // Older Chrome names a task RunTask, newer ThreadControllerImpl::RunTask.
  const tasks = (thread: TraceEvent) =>
    traceEvents.filter(on(thread)).filter((event) => /(^|::)RunTask$/.test(event.name));
  const main = traceEvents
    .filter((event) => event.name === 'thread_name' && event.args?.name === 'CrRendererMain')
    .sort((a, b) => tasks(b).length - tasks(a).length)[0];
  if (!main) throw new Error('No renderer main thread in the trace.');
  const clicks = traceEvents
    .filter(on(main))
    .filter((event) => event.name === 'EventDispatch' && event.args?.data?.type === 'click');
  const handlesClick = (task: TraceEvent) =>
    clicks.some((click) => click.ts >= task.ts && click.ts <= task.ts + (task.dur ?? 0));
  const time = (task: TraceEvent | undefined): TaskTime => ({
    wall: Math.round((task?.dur ?? 0) / 1000),
    cpu: Math.round((task?.tdur ?? 0) / 1000),
  });
  const longestFirst = tasks(main).sort((a, b) => (b.dur ?? 0) - (a.dur ?? 0));
  const click = longestFirst.find(handlesClick);
  if (!click) throw new Error('No task handled the click in the trace.');
  return { click: time(click), motion: time(longestFirst.find((task) => !handlesClick(task))) };
};

type Stepped = { widths: number[]; contentWidths: number[]; duration: number };

/**
 * Holds the animation `action` starts on the panel, and reads the panel's width (and its
 * content's) on six rendered frames from its start to five sixths of it, before letting it end.
 */
const stepMotion = async (
  page: Page,
  selector: string,
  action: () => Promise<unknown>
): Promise<Stepped> => {
  await holdNextPanelMotion(page, selector);
  await action();
  await page.waitForFunction(
    () => !!(window as unknown as PanelMotionWindow).panelHeld,
    undefined,
    { timeout: 10_000 }
  );
  return page.evaluate(async (panelSelector) => {
    const { panelHeld: animation } = window as unknown as PanelMotionWindow;
    if (!animation) throw new Error('No CSS panel animation to step.');
    const panel = document.querySelector(panelSelector);
    if (!panel) throw new Error(`No ${panelSelector} to step.`);
    const duration = Number(animation.effect?.getComputedTiming().duration);
    const widths: number[] = [];
    const contentWidths: number[] = [];
    for (let step = 0; step < 6; step += 1) {
      animation.currentTime = (duration * step) / 6;
      await new Promise(requestAnimationFrame);
      widths.push(panel.getBoundingClientRect().width);
      const content = panel.querySelector(':scope > :first-child > *');
      contentWidths.push(content ? content.getBoundingClientRect().width : 0);
    }
    animation.play();
    return { widths, contentWidths, duration };
  }, selector);
};

/**
 * A held motion lasts 200 to 250 ms and moves from `from` toward `to` without turning back,
 * through at least three frames strictly between the two; the panel then ends at `to`.
 */
const expectStepped = async (
  page: Page,
  selector: string,
  stepped: Stepped,
  from: number,
  to: number
) => {
  expect(stepped.duration).toBeGreaterThanOrEqual(200);
  expect(stepped.duration).toBeLessThanOrEqual(250);
  const panel = page.locator(selector);
  if (to === 0) await expect(panel).toHaveCount(0);
  else await expect.poll(() => widthOf(panel)).toBe(to);
  expectSmooth([...stepped.widths, to], from, to);
};

/**
 * The widths move from `from` to `to` without turning back, through at least `between` frames
 * strictly between the two.
 */
const expectSmooth = (widths: number[], from: number, to: number, between = 3) => {
  const direction = Math.sign(to - from);
  expect(widths[0]).toBeCloseTo(from, 0);
  expect(widths[widths.length - 1]).toBeCloseTo(to, 0);
  widths.slice(1).forEach((width, index) => {
    expect((width - widths[index]!) * direction, `frame ${index + 1} of ${widths}`).toBeGreaterThan(
      -0.5
    );
  });
  const moving = widths.filter(
    (width) => (width - from) * direction > 1 && (to - width) * direction > 1
  );
  expect(new Set(moving.map(Math.round)).size, `widths ${widths}`).toBeGreaterThanOrEqual(between);
};

/** The widths jump from `from` to `to` with nothing in between. */
const expectInstant = (widths: number[], from: number, to: number) => {
  expect(widths[0]).toBeCloseTo(from, 0);
  expect(widths[widths.length - 1]).toBeCloseTo(to, 0);
  const between = widths.filter((width) => Math.abs(width - from) > 1 && Math.abs(width - to) > 1);
  expect(between, `widths ${widths}`).toEqual([]);
};

const widthOf = async (panel: Locator) => Math.round((await panel.boundingBox())?.width ?? 0);

const ANCHOR_TOLERANCE = 3;
type RowBox = { top: number; height: number };
type TimelineFrame = {
  time: number;
  width: number;
  scrollTop: number;
  scrollHeight: number;
  gap: number;
  readingLine: number;
  viewportHeight: number;
  rows: (RowBox | null)[];
};
type TimelineProbeWindow = Window & { afterTimelineResize?: () => void };

const watchTimelineResize = (page: Page) =>
  page.addInitScript(() => {
    const win: TimelineProbeWindow = window;
    const Native = window.ResizeObserver;
    window.ResizeObserver = class extends Native {
      constructor(callback: ResizeObserverCallback) {
        super((entries, observer) => {
          callback(entries, observer);
          queueMicrotask(() => win.afterTimelineResize?.());
        });
      }
    };
  });

const sampleTimeline = async (
  scroller: Locator,
  label: string,
  latestKey: string | null,
  action: () => Promise<void>,
  originalKey?: string
) => {
  const trackedKeys = { latest: latestKey, original: originalKey };
  const probe = await scroller.evaluateHandle((area, { latest, original }) => {
    const readViewport = () => {
      const view = area.getBoundingClientRect();
      const readingLine = Number.parseFloat(getComputedStyle(area).scrollPaddingTop) || 0;
      return { view, readingLine };
    };
    const initial = readViewport();
    const candidates = Array.from(area.querySelectorAll('[data-message-item][data-message-id]'));
    const first = candidates.findIndex(
      (row) => row.getBoundingClientRect().bottom > initial.view.top + initial.readingLine
    );
    const keys = latest
      ? [latest]
      : candidates.slice(first, first + 2).map((row) => row.getAttribute('data-message-id')!);
    if (!latest && (first < 0 || keys.length !== 2)) throw new Error('No two reading rows');
    if (original && !keys.includes(original)) keys.push(original);
    const selectors = keys.map((key) => `[data-message-id="${CSS.escape(key)}"]`);
    const start = performance.now();
    const read = (): TimelineFrame => {
      const { view, readingLine } = readViewport();
      return {
        time: performance.now() - start,
        width: view.width,
        scrollTop: area.scrollTop,
        scrollHeight: area.scrollHeight,
        gap: area.scrollHeight - area.clientHeight - area.scrollTop,
        readingLine,
        viewportHeight: view.height,
        rows: selectors.map((selector) => {
          const row = area.querySelector(selector);
          const box = row?.getBoundingClientRect();
          return box && box.height > 0 ? { top: box.top - view.top, height: box.height } : null;
        }),
      };
    };
    const before = read();
    const frames: { raf: TimelineFrame; paint: TimelineFrame }[] = [];
    const win: TimelineProbeWindow = window;
    // rAF can see the new width before ResizeObserver has corrected the scroll position.
    // Keep both reads so pre-paint correction is not mistaken for visible lag.
    win.afterTimelineResize = () => {
      const frame = frames.at(-1);
      if (frame) frame.paint = read();
    };
    const observer = new ResizeObserver(() => {});
    observer.observe(area);
    let frame = requestAnimationFrame(function sampleFrame() {
      const raf = read();
      frames.push({ raf, paint: raf });
      frame = requestAnimationFrame(sampleFrame);
    });
    return async () => {
      await new Promise<void>((done) => {
        requestAnimationFrame(() =>
          requestAnimationFrame(() => requestAnimationFrame(() => done()))
        );
      });
      const settled = read();
      await new Promise((done) => window.setTimeout(done, 1_000));
      cancelAnimationFrame(frame);
      observer.disconnect();
      win.afterTimelineResize = undefined;
      return { keys, before, frames, settled, after: read() };
    };
  }, trackedKeys);
  let evidence;
  try {
    await action();
  } finally {
    evidence = await probe.evaluate((finish) => finish());
    await probe.dispose();
    await test.info().attach(`${label}.json`, {
      body: JSON.stringify(evidence),
      contentType: 'application/json',
    });
  }
  return evidence;
};

const timelinePosition = (frame: TimelineFrame, index: number, latest: boolean) => {
  const row = frame.rows[index];
  if (!row) return NaN;
  // The newest bubble must stay above the composer, even if the list holds extra space.
  return latest ? frame.viewportHeight - row.top - row.height : row.top;
};

const expectTimelineMotion = (
  { keys, before, frames, settled, after }: Awaited<ReturnType<typeof sampleTimeline>>,
  label: string,
  phase: 'close' | 'open'
) => {
  const latest = keys.length === 1;
  const missing = [before, ...frames.map(({ paint }) => paint), settled, after].filter(({ rows }) =>
    rows.slice(0, latest ? 1 : 2).some((row) => row === null)
  );
  expect.soft(missing.length, `${label}: keyed rows are measured throughout`).toBe(0);
  const direction = phase === 'close' ? 1 : -1;
  expect
    .soft((settled.width - before.width) * direction, `${label}: timeline resized`)
    .toBeGreaterThan(100);
  const intermediate = frames
    .map(({ paint }) => paint.width)
    .filter(
      (width) => (width - before.width) * direction > 1 && (settled.width - width) * direction > 1
    );
  expect
    .soft(new Set(intermediate.map(Math.round)).size, `${label}: intermediate widths`)
    .toBeGreaterThanOrEqual(2);

  // The top of a clipped row can move as it unwraps while the next readable row stays put.
  // Choose from pre-motion geometry, never from which key moved least.
  const clipped = !latest && (before.rows[0]?.top ?? NaN) < before.readingLine - 2;
  if (clipped) {
    const upperHalf = (before.viewportHeight + before.readingLine) / 2;
    expect
      .soft(before.rows[1]?.top ?? NaN, `${label}: next row starts in the readable upper half`)
      .toBeLessThan(upperHalf);
  }
  const anchor = clipped ? 1 : 0;
  const position = (frame: TimelineFrame) => timelinePosition(frame, anchor, latest);
  const drift = (frame: TimelineFrame) => Math.abs(position(frame) - position(before));
  const peak = Math.max(...frames.map(({ paint }) => drift(paint)));
  const atSettle = position(settled);
  const lateDrift = Math.max(
    0,
    ...frames
      .filter(({ paint }) => paint.time >= settled.time)
      .map(({ paint }) => Math.abs(position(paint) - atSettle))
  );
  const contract = `${label}: ${latest ? 'latest row bottom' : clipped ? 'next readable row' : 'first row'}`;
  expect.soft(peak, `${contract}: peak painted-frame drift (px)`).toBeLessThan(ANCHOR_TOLERANCE);
  expect.soft(drift(settled), `${contract}: settled drift (px)`).toBeLessThan(ANCHOR_TOLERANCE);
  expect.soft(drift(after), `${contract}: drift after 1 s (px)`).toBeLessThan(ANCHOR_TOLERANCE);
  expect
    .soft(
      Math.max(lateDrift, Math.abs(position(after) - atSettle)),
      `${contract}: no late jump (px)`
    )
    .toBeLessThan(1);
  if (latest) {
    expect
      .soft(
        Math.max(...[before, settled, after].map(({ gap }) => Math.abs(gap))),
        `${label}: settled latest gap (px)`
      )
      .toBeLessThan(ANCHOR_TOLERANCE);
  } else expect.soft(before.gap, `${label}: away from latest`).toBeGreaterThan(300);
  return { key: keys[anchor]!, offset: position(before) };
};

const openRoom = async (page: Page, messages = 0) => {
  const homeserver = getHomeserver();
  const credentials = getPrimaryCredentials();
  const session = await loginToMatrix(homeserver, credentials.username, credentials.password);
  const roomId = await createPrivateRoom(homeserver, session.accessToken, {
    name: `Panel motion ${Date.now()}`,
    topic: 'A room whose panels move',
  });
  const messageKeys: string[] = [];
  for (let index = 0; index < messages; index += 1) {
    // Leave enough history below Message 23 to position it above the viewport without clamping.
    const tail = messages === 30 && index >= 23 ? 12 : 0;
    messageKeys.push(
      await sendRoomMessage(homeserver, session.accessToken, roomId, {
        msgtype: 'm.text',
        // Long and short messages, so a wider conversation wraps them into fewer lines.
        body: `Message ${index + 1}: ${'a panel that moves keeps the reader in place '.repeat(
          1 + (index % 4) * 3 + tail
        )}`,
      })
    );
  }
  await loginWithPassword(page, { homeserver, ...credentials });
  await seedRoomOverviewState({
    page,
    roomId,
    userId: session.userId,
    viewMode: 'classic',
    filterState: createDefaultThreadFilterState(),
  });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  await waitForLoggedInShell(page);
  await expect(
    page.locator('[data-footer-of="room"] [data-editable-name="RoomInput"]')
  ).toBeVisible();
  return messageKeys;
};

test('the page navigation and the members panel open and close in one motion @webkit', async ({
  page,
}) => {
  test.setTimeout(240_000);
  await openRoom(page);
  const nav = page.locator(NAV);
  const members = page.locator(MEMBERS);
  const showMembers = page.getByRole('button', { name: 'Show Members', exact: true });
  const hideMembers = page.getByRole('button', { name: 'Hide Members', exact: true });
  if (await showMembers.isVisible()) await showMembers.click();
  await expect.poll(() => widthOf(members)).toBe(266);
  await expect.poll(() => widthOf(nav)).toBe(256);
  const toggles = [
    { selector: MEMBERS, button: hideMembers, from: 266, to: 0 },
    { selector: MEMBERS, button: showMembers, from: 0, to: 266 },
    {
      selector: NAV,
      button: page.getByRole('button', { name: 'Collapse navigation panel' }),
      from: 256,
      to: 0,
    },
    {
      selector: NAV,
      button: page.getByRole('button', { name: 'Expand navigation panel' }),
      from: 0,
      to: 256,
    },
  ];

  // Under reduced motion every toggle switches at once; its React commits are the toggle's own.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const instantCommits: number[] = [];
  for (const { selector, button, from, to } of toggles) {
    const instant = await sample(page, selector, () => button.click());
    expectInstant(instant.widths, from, to);
    instantCommits.push(instant.commits);
  }

  // Otherwise each one moves the width through the frames between, and React commits about as
  // often as for the instant switch: the browser moves the panel, React does not render per frame.
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  for (const { selector, button, from, to } of toggles) {
    await expectStepped(
      page,
      selector,
      await stepMotion(page, selector, () => button.click()),
      from,
      to
    );
  }
  await setPanelPlaybackRate(page, 0.25);
  for (const [index, { selector, button, from, to }] of toggles.entries()) {
    const moved = await sample(page, selector, () => button.click());
    expectSmooth(moved.widths, from, to, 1);
    expect(moved.commits, `commits moving, ${instantCommits[index]} at once`).toBeLessThanOrEqual(
      instantCommits[index]! + 3
    );
    // Closing, the content keeps its own width while the panel narrows around it.
    if (to === 0) {
      moved.contentWidths
        .filter((width) => width > 0)
        .forEach((width) => expect(Math.round(width)).toBe(from));
      await expect(page.locator(selector)).toHaveCount(0);
    }
  }

  // Right to left mirrors the motion: the members panel still closes toward its own edge.
  await setPanelPlaybackRate(page);
  await page.evaluate(() => document.documentElement.setAttribute('dir', 'rtl'));
  await expectStepped(
    page,
    MEMBERS,
    await stepMotion(page, MEMBERS, () => hideMembers.click()),
    266,
    0
  );
  await expectStepped(
    page,
    MEMBERS,
    await stepMotion(page, MEMBERS, () => showMembers.click()),
    0,
    266
  );
  const box = await members.boundingBox();
  expect(Math.round(box?.x ?? -1)).toBeLessThan(400);
  await page.screenshot({ path: test.info().outputPath('panels-rtl.png') });
});

test('a drag below the smallest width holds while charging and glides out or settles @webkit', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await openRoom(page);
  const members = page.locator(MEMBERS);
  const showMembers = page.getByRole('button', { name: 'Show Members', exact: true });
  if (await showMembers.isVisible()) await showMembers.click();
  await expect.poll(() => widthOf(members)).toBe(266);
  const handle = page.getByRole('separator', { name: 'Resize member panel' });
  const bounds = await handle.boundingBox();
  if (!bounds) throw new Error('Missing member resize handle');
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + 240;

  // Toward the window's edge the panel holds at its smallest width while pointer travel past it
  // charges collapse and arms the fold chip.
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (const offset of [40, 80, 120, 150, 180, 200]) {
    await page.mouse.move(x + offset, y);
    const held = Math.max(200, 266 - offset);
    await expect.poll(() => widthOf(members)).toBe(held);
    const content = members.locator(':scope > :first-child > *');
    expect(await widthOf(content)).toBe(held);
    if (offset === 80) {
      await expect(members).toHaveAttribute('data-collapse-charging', 'true');
      await expect(members).not.toHaveAttribute('data-collapse-preview', 'true');
    }
  }
  await expect(members).toHaveAttribute('data-collapse-charging', 'true');
  await expect(members).toHaveAttribute('data-collapse-preview', 'true');
  await expect(members.locator('[data-panel-collapse-badge]')).toHaveText('Hide Members');
  // Released past the threshold, it glides smoothly out from minWidth to 0.
  const release = await stepMotion(page, MEMBERS, () => page.mouse.up());
  await expectStepped(page, MEMBERS, release, 200, 0);
  // The content kept its smallest width all the way out.
  release.contentWidths.forEach((width) => expect(Math.round(width)).toBe(200));
  await expect(showMembers).toBeVisible();

  // Opened again it has its old width; a drag released short of the threshold settles at minWidth.
  await showMembers.click();
  await expect.poll(() => widthOf(members)).toBe(266);
  const again = await handle.boundingBox();
  if (!again) throw new Error('Missing member resize handle');
  const start = { x: again.x + again.width / 2, y: again.y + 240 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 90, start.y, { steps: 6 });
  await expect.poll(() => widthOf(members)).toBe(200);
  await expect(members).toHaveAttribute('data-collapse-charging', 'true');
  await expect(members).not.toHaveAttribute('data-collapse-preview', 'true');
  await expect(members.locator('[data-panel-collapse-badge]')).toHaveCount(0);
  await page.mouse.up();
  await expect.poll(() => widthOf(members)).toBe(200);
  await expect(members).not.toHaveAttribute('data-collapse-charging', 'true');
  await expect(showMembers).toHaveCount(0);
});

for (const count of [30, 60]) {
  test(`the conversation keeps its place while a panel moves (${count} messages) @webkit`, async ({
    page,
    browserName,
  }) => {
    test.setTimeout(240_000);
    const resizeLoops: string[] = [];
    page.on('pageerror', ({ message }) => {
      if (/ResizeObserver loop/.test(message)) resizeLoops.push(message);
    });
    await watchTimelineResize(page);
    const keys = await openRoom(page, count);
    const latestKey = keys.at(-1)!;
    const scroller = page.getByTestId('room-virtual-inner').locator('xpath=../..');
    const members = page.locator(MEMBERS);
    const showMembers = page.getByRole('button', { name: 'Show Members', exact: true });
    const hideMembers = page.getByRole('button', { name: 'Hide Members', exact: true });
    if (await showMembers.isVisible()) await showMembers.click();
    await expect.poll(() => widthOf(members)).toBe(266);
    await expect(scroller.locator(`[data-message-id="${latestKey}"]`)).toBeVisible();
    const gap = () =>
      scroller.evaluate((area) => area.scrollHeight - area.clientHeight - area.scrollTop);
    await expect.poll(gap).toBeLessThan(ANCHOR_TOLERANCE);

    const traceTasks: Awaited<ReturnType<typeof traceToggle>>[] = [];
    const trace = async (button: Locator) => {
      if (count === 60 && browserName === 'chromium') {
        traceTasks.push(await traceToggle(page, () => button.click()));
      } else await button.click();
    };
    const check = async (position: 'latest' | 'history') => {
      let original: ReturnType<typeof expectTimelineMotion> | undefined;
      for (const phase of ['close', 'open'] as const) {
        const label = `${count} messages ${position} ${phase}`;
        const evidence = await sampleTimeline(
          scroller,
          label,
          position === 'latest' ? latestKey : null,
          async () => {
            const button = phase === 'close' ? hideMembers : showMembers;
            if (position === 'latest') await trace(button);
            else await button.click();
            if (phase === 'close') await expect(members).toHaveCount(0);
            else {
              await expect.poll(() => widthOf(members)).toBe(266);
              await expect(members).not.toHaveAttribute('data-panel-motion', 'enter');
            }
          },
          original?.key
        );
        const anchor = expectTimelineMotion(evidence, label, phase);
        if (original) {
          // Each motion can pass on its own while two small shifts add up.
          const index = evidence.keys.indexOf(original.key);
          const { offset } = original;
          for (const [when, frame] of [
            ['settled', evidence.settled],
            ['after 1 s', evidence.after],
          ] as const) {
            const reopened = timelinePosition(frame, index, position === 'latest');
            expect
              .soft(Math.abs(reopened - offset), `${label}: round-trip drift ${when} (px)`)
              .toBeLessThan(ANCHOR_TOLERANCE);
          }
        } else original = anchor;
        if (count === 30 && position === 'history') {
          expect(evidence.keys).toEqual(keys.slice(22, 24));
          expect(evidence.before.rows[0]!.top).toBeLessThan(evidence.before.readingLine - 2);
          const change = evidence.settled.rows[0]!.height - evidence.before.rows[0]!.height;
          expect(phase === 'close' ? -change : change).toBeGreaterThan(ANCHOR_TOLERANCE);
        }
      }
    };
    await check('latest');

    if (count === 60) {
      const nav = page.locator(NAV);
      await trace(page.getByRole('button', { name: 'Collapse navigation panel' }));
      await expect(nav).toHaveCount(0);
      await trace(page.getByRole('button', { name: 'Expand navigation panel' }));
      await expect.poll(() => widthOf(nav)).toBe(256);
      await expect(nav).not.toHaveAttribute('data-panel-motion', 'enter');
      await expect.poll(gap).toBeLessThan(ANCHOR_TOLERANCE);
      if (browserName === 'chromium') {
        const listed = (key: 'click' | 'motion') =>
          traceTasks.map(({ [key]: { wall, cpu } }) => `${wall} ms (${cpu} ms CPU)`).join(', ');
        test
          .info()
          .annotations.push(
            { type: 'click task of each toggle', description: listed('click') },
            { type: 'longest motion task of each toggle', description: listed('motion') }
          );
        const production = await page.evaluate(
          () => !document.querySelector('script[src*="/@vite/client"]')
        );
        if (production) {
          const long = traceTasks.filter(({ motion }) => motion.cpu >= 50);
          expect.soft(long, `motion tasks: ${listed('motion')}`).toEqual([]);
        }
      }
    }

    // Release the opening pin before positioning history. In the 30-message repro, Message 23
    // starts 31 px above the viewport; keep the existing midpoint setup for 60 messages.
    await scroller.dispatchEvent('pointerdown');
    await scroller.dispatchEvent('pointerup');
    if (count === 30) {
      const first = `[data-message-id="${keys[22]!}"]`;
      await scroller.evaluate((area) => {
        area.scrollTop -= 800;
      });
      await expect
        .poll(() =>
          scroller.evaluate((area, selector) => {
            const row = area.querySelector(selector);
            if (!row) return Number.POSITIVE_INFINITY;
            const delta = row.getBoundingClientRect().top - area.getBoundingClientRect().top + 31;
            if (Math.abs(delta) > 1) area.scrollTop += delta;
            return Math.abs(delta);
          }, first)
        )
        .toBeLessThanOrEqual(1);
    } else {
      await scroller.evaluate((area) => {
        area.scrollTop = (area.scrollHeight - area.clientHeight) / 2;
      });
    }
    await expect.poll(gap).toBeGreaterThan(300);
    await page.evaluate(
      () =>
        new Promise<void>((done) => {
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(() => done()))
          );
        })
    );
    await check('history');
    expect(resizeLoops, 'no ResizeObserver loop while changing panel width').toEqual([]);
  });
}
