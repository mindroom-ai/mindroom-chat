import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { createPrivateRoom } from '../helpers/matrix';
import { roomHeader } from '../helpers/roomMenu';
import { defined } from '../../src/test/utils/defined';

// The floating call window when it is small. A one-to-one voice call in a short window (the
// fixture of e2e/calls/call-window-transcript.spec.ts: the app's own window and call view around a
// stand-in call) keeps the other person's face whole in sight: the face shrinks to the room the
// stage has, without the transcript and above the transcript's subtitle. And a call view whose
// code could not load keeps the window's title bar, which moves the window, and its minimized line
// with Expand and Close (against the disposable homeserver, with the call view's code dropped).

test.use({
  viewport: { width: 1280, height: 800 },
  video: 'off',
});

type Box = { x: number; y: number; width: number; height: number };

const boxOf = async (locator: Locator): Promise<Box> =>
  defined(await locator.boundingBox(), 'a box on the page');

/** The fixture's window at `width` by `height` px, with its live transcript on or off. */
const openVoiceCall = async (
  page: Page,
  width: number,
  height: number,
  transcript: boolean,
  group = false,
  subtitleLines?: 'two'
) => {
  await page.goto(
    `/e2e/fixtures/call-window-transcript.html?width=${width}&height=${height}&group=${group}&subtitle=${subtitleLines ?? ''}`
  );
  await page.locator('body[data-fixture-ready]').waitFor({ state: 'attached' });
  const callWindow = page.getByTestId('call-window');
  const subtitle = callWindow.locator('[data-call-window-subtitle]');
  if (transcript) {
    await expect(subtitle).toBeVisible();
  } else {
    await callWindow.getByRole('button', { name: 'Live transcript', exact: true }).click();
    await expect(subtitle).toHaveCount(0);
  }
  return callWindow;
};

/**
 * Where the face of the other person lies against what shows of the stage: the stage's content
 * box (above the subtitle's room), the call view's body that shows it, and whether either of the
 * body and the voice stage scrolls.
 */
const faceLayout = (callWindow: Locator) =>
  callWindow.locator('[data-call-stage="voice"]').evaluate((stage) => {
    const face = stage.querySelector('[data-call-tile="@avery:matrix.localhost"] > span');
    const body = stage.closest('[data-testid="call-panel"] > div');
    const voice = stage.firstElementChild;
    if (!face || !body || !voice) throw new Error('no face, body or voice stage');
    const style = getComputedStyle(stage);
    const stageBox = stage.getBoundingClientRect();
    const faceBox = face.getBoundingClientRect();
    const bodyBox = body.getBoundingClientRect();
    return {
      size: faceBox.height,
      overTop:
        Math.max(stageBox.top + parseFloat(style.paddingBlockStart), bodyBox.top) - faceBox.top,
      overBottom:
        faceBox.bottom -
        Math.min(stageBox.bottom - parseFloat(style.paddingBlockEnd), bodyBox.bottom),
      bodyScrolls: body.scrollHeight > body.clientHeight,
      voiceScrolls:
        /^(auto|scroll)$/.test(getComputedStyle(voice).overflowY) &&
        voice.scrollHeight > voice.clientHeight,
    };
  });

const subtitleLayout = (callWindow: Locator) =>
  callWindow.locator('[data-call-window-subtitle]').evaluate((subtitle) => {
    const body = subtitle.closest('[data-testid="call-panel"] > div');
    const text = subtitle.lastElementChild;
    if (!body || !text) throw new Error('no body or subtitle text');
    const bodyBox = body.getBoundingClientRect();
    const subtitleBox = subtitle.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(text);
    const lines = [...range.getClientRects()];
    return {
      lines: new Set(lines.map((line) => line.top)).size,
      clipped: lines.some(
        ({ top, bottom }) =>
          top < Math.max(subtitleBox.top, bodyBox.top) ||
          bottom > Math.min(subtitleBox.bottom, bodyBox.bottom)
      ),
      scrolls: body.scrollHeight > body.clientHeight,
    };
  });

const bodyOf = (callWindow: Locator) =>
  callWindow.locator('[data-testid="call-panel"] > div:has([data-call-stage])');

const avatar = (callWindow: Locator) =>
  callWindow.locator('[data-call-stage] [data-call-tile="@avery:matrix.localhost"] > span').first();

const expectWholeFace = async (callWindow: Locator, size: { min: number; max: number }) => {
  const layout = await faceLayout(callWindow);
  expect(layout.overTop).toBeLessThanOrEqual(0.5);
  expect(layout.overBottom).toBeLessThanOrEqual(0.5);
  expect(layout.bodyScrolls).toBe(false);
  expect(layout.voiceScrolls).toBe(false);
  expect(layout.size).toBeGreaterThanOrEqual(size.min);
  expect(layout.size).toBeLessThanOrEqual(size.max);
};

test.describe("a voice call's face in a short window", () => {
  test('stays whole, smaller, without the transcript in a 340 by 260 px window', async ({
    page,
  }) => {
    const callWindow = await openVoiceCall(page, 340, 260, false);
    await expectWholeFace(callWindow, { min: 24, max: 63 });
  });

  test("stays whole above the transcript's subtitle in a 340 by 320 px window", async ({
    page,
  }) => {
    const callWindow = await openVoiceCall(page, 340, 320, true);
    await expectWholeFace(callWindow, { min: 24, max: 63 });
  });

  test('keeps its 64 px in a window tall enough for it', async ({ page }) => {
    const callWindow = await openVoiceCall(page, 340, 300, false);
    await expectWholeFace(callWindow, { min: 64, max: 64 });
  });

  for (const group of [false, true]) {
    test(`fits the whole ${group ? 'group' : 'solo'} face and the two-line subtitle at 340×260`, async ({
      page,
    }) => {
      const callWindow = await openVoiceCall(page, 340, 260, true, group, 'two');
      const face = avatar(callWindow);
      const subtitle = callWindow.locator('[data-call-window-subtitle]');
      await expect(face).toBeInViewport({ ratio: 1 });
      await expect(subtitle).toBeInViewport({ ratio: 1 });
      expect(await subtitleLayout(callWindow)).toEqual({
        clipped: false,
        lines: 2,
        scrolls: false,
      });
      const faceBox = await boxOf(face);
      expect(faceBox.height).toBeGreaterThanOrEqual(24);
      expect(faceBox.y + faceBox.height).toBeLessThanOrEqual((await boxOf(subtitle)).y);
      const initials = face.getByText('A', { exact: true });
      await expect(initials).toBeInViewport({ ratio: 1 });
      expect((await boxOf(initials)).height).toBeGreaterThanOrEqual(12);
    });
  }

  test('Tab reaches the body and End keeps changing subtitles readable', async ({ page }) => {
    const callWindow = await openVoiceCall(page, 340, 240, true, false, 'two');
    const body = bodyOf(callWindow);
    const subtitle = callWindow.locator('[data-call-window-subtitle]');
    const tabToEnd = async () => {
      await callWindow.getByRole('button', { name: 'Close call view' }).focus();
      await page.keyboard.press('Tab');
      await expect(body).toBeFocused();
      await page.keyboard.press('End');
    };
    const expectWholeSubtitle = () =>
      expect
        .poll(() => subtitleLayout(callWindow))
        .toEqual({ clipped: false, lines: 2, scrolls: true });
    const appendLine = async (text: string) => {
      await page.evaluate((line) => window.appendCallTranscriptLine(line), text);
      await expect(subtitle).toContainText(text);
    };

    expect((await subtitleLayout(callWindow)).clipped).toBe(true);
    await tabToEnd();
    await expectWholeSubtitle();
    await appendLine('Ready.');
    await expect.poll(() => subtitleLayout(callWindow)).toMatchObject({ clipped: false, lines: 1 });
    await appendLine('The poster is ready. Bring the proofs next Monday.');
    await expectWholeSubtitle();
    await expect(body).toBeFocused();

    await page.keyboard.press('Home');
    await expect(avatar(callWindow)).toBeInViewport({ ratio: 1 });

    await page.goto(
      '/e2e/fixtures/call-window-transcript.html?width=340&height=240&notices=true&subtitle=empty'
    );
    await expect(callWindow.getByRole('button', { name: 'Play sound' })).toBeVisible();
    await expect(subtitle).toHaveCount(0);
    await tabToEnd();
    await expect
      .poll(() => body.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBe(0);
    await appendLine('The poster is ready. Bring the proofs tomorrow.');
    await expectWholeSubtitle();
    await expect(body).toBeFocused();
  });
});

test('the compact stage and subtitle remain keyboard reachable below stacked call notices', async ({
  page,
}) => {
  await page.goto(
    '/e2e/fixtures/call-window-transcript.html?width=340&height=260&notices=true&subtitle=two'
  );
  const callWindow = page.getByTestId('call-window');
  const body = bodyOf(callWindow);
  const subtitle = callWindow.locator('[data-call-window-subtitle]');
  await expect(callWindow.getByRole('button', { name: 'Play sound' })).toBeVisible();
  await expect(callWindow.getByRole('button', { name: 'Turn back on' })).toHaveCount(2);
  expect((await subtitleLayout(callWindow)).clipped).toBe(true);

  await callWindow.getByRole('button', { name: 'Close call view' }).focus();
  await page.keyboard.press('Tab');
  await expect(body).toBeFocused();
  await page.keyboard.press('End');
  await expect(subtitle).toBeInViewport({ ratio: 1 });
  expect(await subtitleLayout(callWindow)).toEqual({ clipped: false, lines: 2, scrolls: true });
  await expect(avatar(callWindow)).toBeInViewport({ ratio: 1 });

  await page.goto(
    '/e2e/fixtures/call-window-transcript.html?width=340&height=220&notices=true&subtitle=two'
  );
  await page.locator('body[data-fixture-ready]').waitFor({ state: 'attached' });
  await page.mouse.move(700, 400);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -2500);
  await page.keyboard.up('Control');
  await expect(page.locator('html')).toHaveCSS('font-size', '24px');
  expect(await boxOf(callWindow)).toMatchObject({ width: 340, height: 220 });
  await expect.poll(() => body.evaluate((element) => element.clientHeight)).toBe(36);

  await callWindow.getByRole('button', { name: 'Close call view' }).focus();
  await page.keyboard.press('Tab');
  await expect(body).toBeFocused();
  await page.keyboard.press('Tab');
  const playSound = callWindow.getByRole('button', { name: 'Play sound' });
  await expect(playSound).toBeFocused();
  expect(
    await playSound.evaluate((button) => {
      const { x, y, width, height } = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })
  ).toBe(true);
});

test('a roomier window keeps overlay room and lets each stacked input notice be dismissed', async ({
  page,
}) => {
  await page.goto(
    '/e2e/fixtures/call-window-transcript.html?width=340&height=320&notices=true&subtitle=two'
  );
  const callWindow = page.getByTestId('call-window');
  const face = avatar(callWindow);
  const subtitle = callWindow.locator('[data-call-window-subtitle]');
  await expect(subtitle).toHaveCSS('position', 'absolute');
  await face.scrollIntoViewIfNeeded();
  await expect(face).toBeInViewport({ ratio: 1 });
  await expect(subtitle).toBeInViewport({ ratio: 1 });
  const faceBox = await boxOf(face);
  expect(faceBox.y + faceBox.height).toBeLessThanOrEqual((await boxOf(subtitle)).y);

  const stopped = callWindow.getByRole('button', { name: 'Dismiss notice' });
  await expect(stopped).toHaveCount(2);
  await stopped.first().click();
  await expect(callWindow.getByText('Your microphone stopped.')).toHaveCount(0);
  await expect(callWindow.getByText('Your camera stopped.')).toBeVisible();
  await stopped.click();
  await expect(stopped).toHaveCount(0);
  await expect(callWindow.getByRole('button', { name: 'Play sound' })).toBeVisible();
});

test('a short group stage fits one row and lets the keyboard reach the remaining faces', async ({
  page,
}) => {
  const callWindow = await openVoiceCall(page, 340, 259, true, true);
  const list = callWindow.getByRole('list', { name: 'People in the call' });
  const first = list.getByRole('listitem', { name: 'Avery Quinn' });
  const last = list.getByRole('listitem', { name: 'Quinn Ellis' });
  const initials = first.getByText('A', { exact: true });
  await expect(initials).toBeVisible();
  const layout = await faceLayout(callWindow);
  expect(layout.size).toBe(24);
  expect(layout.voiceScrolls).toBe(false);
  const face = first.locator('span').first();
  await expect(face).toBeInViewport({ ratio: 1 });
  const faceBox = await boxOf(face);
  const subtitle = await boxOf(callWindow.locator('[data-call-window-subtitle]'));
  expect(faceBox.y + faceBox.height).toBeLessThanOrEqual(subtitle.y);
  expect((await boxOf(first)).y).toBeCloseTo((await boxOf(last)).y, 0);
  const initialsBox = await boxOf(initials);
  expect(initialsBox.width).toBeLessThan(24);
  expect(initialsBox.height).toBeLessThan(24);

  await expect(last).not.toBeInViewport();
  await callWindow.getByRole('button', { name: 'Close call view' }).focus();
  await page.keyboard.press('Tab');
  await expect(list).toBeFocused();
  // The row can be read without a pointing device.
  for (let step = 0; step < 8; step += 1) await page.keyboard.press('ArrowRight');
  await expect(last).toBeInViewport();
});

const scrollbar = (list: Locator) =>
  list.evaluate((row) => {
    const { x, y, height } = row.getBoundingClientRect();
    return {
      x: x + row.clientWidth / 4,
      y: y + (row.clientHeight + height) / 2,
      travel: row.clientWidth / 2,
      thickness: height - row.clientHeight,
    };
  });

const classicScrollbarTest = test.extend({
  launchOptions: [
    {
      ...CHROMIUM_WITH_SCROLLBARS,
      args: [
        '--disable-features=IsolateSandboxedIframes,OverlayScrollbar,OverlayScrollbars,FluentOverlayScrollbar',
      ],
    },
    { scope: 'worker' },
  ],
});

classicScrollbarTest(
  'the native group scrollbar thumb can be dragged at the face floor',
  async ({ page }) => {
    const callWindow = await openVoiceCall(page, 340, 259, true, true, 'two');
    const list = callWindow.getByRole('list', { name: 'People in the call' });
    const last = list.getByRole('listitem', { name: 'Quinn Ellis' });
    await expect(last).not.toBeInViewport();
    const rail = await scrollbar(list);
    // Drag from the starting thumb, without a track click or wheel that could bypass clipping.
    expect(rail.thickness).toBe(8);
    const stage = await boxOf(callWindow.locator('[data-call-stage="voice"]'));
    expect(rail.y + rail.thickness / 2).toBeLessThanOrEqual(stage.y + stage.height);
    await page.mouse.move(rail.x, rail.y);
    await page.mouse.down();
    expect(await list.evaluate((row) => row.scrollLeft)).toBe(0);
    await page.mouse.move(rail.x + rail.travel, rail.y, { steps: 12 });
    await page.mouse.up();
    await expect(last).toBeInViewport({ ratio: 1, timeout: 1500 });
  }
);

classicScrollbarTest(
  'the full native thumb stays draggable at 50% page zoom without a transcript',
  async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 200 });
    await page.goto(
      '/e2e/fixtures/call-window-transcript.html?width=340&height=220&group=true&crowded=true&notices=true&zoom=50'
    );
    await expect(page.locator('html')).toHaveCSS('font-size', '8px');
    const callWindow = page.getByTestId('call-window');
    await callWindow.getByRole('button', { name: 'Live transcript', exact: true }).click();
    await expect(callWindow.locator('[data-call-window-subtitle]')).toHaveCount(0);
    const list = callWindow.getByRole('list', { name: 'People in the call' });
    const last = list.getByRole('listitem', { name: 'Guest 12' });
    const stage = callWindow.locator('[data-call-stage="voice"]');
    // Scroll the body past the notices without programmatically scrolling the stage itself.
    const stageTop = (await boxOf(stage)).y;
    await bodyOf(callWindow).evaluate((body, top) => {
      body.scrollTop += top - body.getBoundingClientRect().top;
    }, stageTop);
    await expect(last).not.toBeInViewport();
    const rail = await scrollbar(list);
    expect(rail.thickness).toBe(8);
    // Grab near the bottom, where a clipped track could still have a draggable centre.
    const y = rail.y + rail.thickness / 2 - 1;
    await page.mouse.move(rail.x, y);
    await page.mouse.down();
    expect(await list.evaluate((row) => row.scrollLeft)).toBe(0);
    await page.mouse.move(rail.x + rail.travel * 1.25, y, { steps: 12 });
    await page.mouse.up();
    await expect(last).toBeInViewport({ ratio: 1, timeout: 1500 });
  }
);

/** The call view's code: its chunk in the production build, its module on the dev server. */
const CALL_PANEL_CODE = /\/(assets\/CallPanel-[^/]*\.js|src\/app\/calls\/CallPanel\.tsx)(\?|$)/;

test('a call view that could not load keeps the window that moves, minimizes and expands', async ({
  context,
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Needs the disposable homeserver.');
  test.setTimeout(3 * 60_000);
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const user = await registerDisposableUser(`callsmall_${suffix}`, randomUUID());
  const callRoom = `Small window ${suffix}`;
  const roomId = await createPrivateRoom(HOMESERVER, user.accessToken, {
    name: callRoom,
    topic: 'The call view that could not load',
  });
  await context.route(
    `${HOMESERVER}/_matrix/client/unstable/org.matrix.msc4143/rtc/transports`,
    (route) =>
      route.fulfill({
        json: {
          rtc_transports: [{ type: 'livekit', livekit_service_url: 'http://127.0.0.1:9/livekit' }],
        },
      })
  );
  // The network drops the call view's code the moment it is first needed.
  await context.route(CALL_PANEL_CODE, (route) => route.abort('internetdisconnected'));
  await loginWithPassword(page, { homeserver: HOMESERVER, ...user });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  await roomHeader(page)
    .getByRole('button', { name: 'Start a call', exact: true })
    .click({ timeout: 60_000 });

  const callWindow = page.getByTestId('call-window');
  await expect(callWindow.locator('[data-part-unavailable]')).toContainText("This couldn't load", {
    timeout: 60_000,
  });
  await expect(page.getByRole('region', { name: callRoom })).toBeVisible();

  // Its title bar moves the window by as much as the pointer went.
  const titleBar = callWindow.getByRole('group', { name: 'Move call window' });
  const before = await boxOf(callWindow);
  const grip = await boxOf(titleBar);
  await page.mouse.move(grip.x + 40, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + 40 - 120, grip.y + grip.height / 2 - 90, { steps: 10 });
  await page.mouse.up();
  await expect
    .poll(async () => {
      const { x, y } = await boxOf(callWindow);
      return { x: Math.round(x), y: Math.round(y) };
    })
    .toEqual({ x: Math.round(before.x - 120), y: Math.round(before.y - 90) });

  // Minimized, it is the window's line with Expand and Close; Expand gives the view back.
  await titleBar.getByRole('button', { name: 'Minimize', exact: true }).click();
  await expect(callWindow).toHaveAttribute('data-bar', 'true');
  const bar = callWindow.getByRole('group', { name: 'Move minimized call window' });
  await expect(bar.getByRole('button', { name: 'Close call view', exact: true })).toBeVisible();
  await bar.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(callWindow).not.toHaveAttribute('data-bar');
  await expect(callWindow.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();

  // The shortcut to the call view takes the focus to the window's handle, as it does from a
  // loaded call view.
  await page.locator('body').click({ position: { x: 600, y: 300 } });
  await expect(titleBar).not.toBeFocused();
  await page.keyboard.press('ControlOrMeta+Shift+L');
  await expect(titleBar).toBeFocused();

  // Close closes the window.
  await titleBar.getByRole('button', { name: 'Close call view', exact: true }).click();
  await expect(callWindow).toHaveCount(0);

  // Docking the failure view puts keyboard focus on Dismiss, even without a panel title bar.
  await roomHeader(page).getByRole('button', { name: 'Start a call', exact: true }).click();
  await titleBar.getByRole('button', { name: 'Dock to the side' }).press('Enter');
  const sidePanel = page.getByTestId('resizable-call-panel');
  await expect(callWindow).toHaveCount(0);
  await expect(sidePanel.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(sidePanel).toHaveCount(0);
});
