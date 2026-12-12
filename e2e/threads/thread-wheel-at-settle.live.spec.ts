import { expect, test, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import {
  attachBrowserDiagnostics,
  expectNoUnexpectedBrowserDiagnostics,
} from '../helpers/browserDiagnostics';
import { createPrivateRoom, loginToMatrix, sendRoomMessage } from '../helpers/matrix';

const hasCredentials = !!process.env.E2E_USERNAME;
const REPLY_COUNT = 250;
const OPENING_REPLY_COUNT = 32;
const OLDER_PAGE_SIZE = 100;
const LANDING_COUNT = 2;
const WHEEL_PX = 300;
const THREAD_ROWS = '[data-timeline-rows][data-thread-count]';

const replyHtml = (index: number): string =>
  `<p>Wheel settle reply <strong>${index}</strong></p>` +
  `<pre><code>function step${index}() {\n  return ${index};\n}</code></pre>` +
  `<ul><li>first point ${index}</li><li>second point ${index}</li></ul>`;

const readViewportTop = (page: Page, eventId?: string) =>
  page.locator(THREAD_ROWS).evaluate((inner, id) => {
    let scroller = inner.parentElement!;
    while (!/^(auto|scroll)$/.test(window.getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement!;
    }
    const box = scroller.getBoundingClientRect();
    const middle = box.top + box.height / 2;
    const rows = Array.from(inner.querySelectorAll<HTMLElement>('[data-message-id]'));
    const row = id
      ? rows.find((item) => item.dataset.messageId === id)
      : rows.find((item) => {
          const rect = item.getBoundingClientRect();
          return rect.top <= middle && rect.bottom >= middle;
        });
    return {
      eventId: row?.dataset.messageId ?? '',
      rowTop: row?.getBoundingClientRect().top ?? Number.NaN,
      scrollTop: scroller.scrollTop,
      threadCount: Number(inner.getAttribute('data-thread-count')),
      wheelX: box.right - 24,
      wheelY: middle,
    };
  }, eventId);

const waitForViewportRest = async (page: Page, eventId?: string) => {
  let previous: Awaited<ReturnType<typeof readViewportTop>> | undefined;
  await expect
    .poll(
      async () => {
        const view = await readViewportTop(page, eventId);
        const settled =
          view.scrollTop === previous?.scrollTop &&
          view.threadCount === previous.threadCount &&
          (!eventId || view.rowTop === previous.rowTop);
        previous = view;
        return settled;
      },
      { intervals: [200] }
    )
    .toBe(true);
  return previous!;
};

// Route interception must see continuation requests instead of a service worker.
test.use({ serviceWorkers: 'block' });

test.describe('wheel movement after older thread history lands', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'Chromium regression guard');
  test.skip(!hasCredentials, 'E2E_USERNAME / E2E_PASSWORD not set');
  test.setTimeout(240_000);

  let drainHistory = () => {};
  test.afterEach(async ({ page }) => {
    drainHistory();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test('keeps the reader anchored and still scrolls after each prepend', async ({ page }) => {
    const diagnostics = attachBrowserDiagnostics(page);
    const homeserver = getHomeserver();
    const { username, password } = getPrimaryCredentials();
    const session = await loginToMatrix(homeserver, username, password);
    const roomId = await createPrivateRoom(homeserver, session.accessToken, {
      name: `Wheel settle ${Date.now()}`,
    });
    const rootId = await sendRoomMessage(homeserver, session.accessToken, roomId, {
      msgtype: 'm.text',
      body: 'Wheel settle root',
    });
    const replyIds: string[] = [];
    for (let index = 1; index <= REPLY_COUNT; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      const replyId = await sendRoomMessage(homeserver, session.accessToken, roomId, {
        msgtype: 'm.text',
        body: `Wheel settle reply ${index}`,
        format: 'org.matrix.custom.html',
        formatted_body: replyHtml(index),
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: rootId,
          is_falling_back: true,
          'm.in_reply_to': { event_id: rootId },
        },
      });
      replyIds.push(replyId);
    }

    // Only relations continuations can deliver the older fixture replies. Otherwise a room
    // sync, context lookup, or prewarm may fill the window before the wheel test starts.
    const olderReplyIds = new Set(replyIds.slice(0, -OPENING_REPLY_COUNT));
    await page.route(
      /\/_matrix\/client\/.*\/(sync|messages|context|threads)([/?]|$)/,
      async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith('/sync')) url.searchParams.set('timeout', '500');
        const response = await route.fetch({ url: url.href });
        const json = JSON.parse(
          JSON.stringify(await response.json(), (_, value: unknown) =>
            Array.isArray(value)
              ? value.filter(
                  (event: unknown) =>
                    !(
                      event &&
                      typeof event === 'object' &&
                      'event_id' in event &&
                      typeof event.event_id === 'string' &&
                      olderReplyIds.has(event.event_id)
                    )
                )
              : value
          )
        ) as unknown;
        await route.fulfill({ response, json });
      }
    );

    // Gate cursor depth, not request order. The SDK and the reconciler may fetch the same
    // page, but neither may see a later page until that landing's wheel check has finished.
    const targetRelations = `/rooms/${roomId}/relations/${rootId}`;
    const continuationDepths = new Map<string, number>();
    const pageGates = Array.from({ length: LANDING_COUNT + 1 }, () => {
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { ready, release };
    });
    drainHistory = () => {
      for (const gate of pageGates) gate.release();
    };
    await page.route(
      (url) => {
        const path = decodeURIComponent(url.pathname);
        return path.endsWith(targetRelations) || path.endsWith(`${targetRelations}/m.thread`);
      },
      async (route) => {
        const url = new URL(route.request().url());
        const from = url.searchParams.get('from');
        const depth = from === null ? 0 : continuationDepths.get(from);
        if (depth === undefined) throw new Error(`Unrecognized fixture relations cursor: ${from}`);
        if (depth > 0) await pageGates[Math.min(depth - 1, LANDING_COUNT)]!.ready;

        url.searchParams.set('limit', String(depth === 0 ? OPENING_REPLY_COUNT : OLDER_PAGE_SIZE));
        const response = await route.fetch({ url: url.href });
        if (response.ok()) {
          const { next_batch: next } = (await response.json()) as { next_batch?: string };
          if (next) continuationDepths.set(next, depth + 1);
        }
        await route.fulfill({ response });
      }
    );
    await loginWithPassword(page, { homeserver, username, password });
    await page.goto(`/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(rootId)}`);
    const timeline = page.locator(THREAD_ROWS);
    const latestReply = timeline.locator(`[data-message-id="${replyIds.at(-1)!}"]`);
    await expect(latestReply).toBeInViewport({ ratio: 1, timeout: 60_000 });
    await expect(timeline).toHaveAttribute('data-thread-count', String(OPENING_REPLY_COUNT + 1));
    await expect(
      timeline.getByRole('button', { name: /^(Loading…|Loading\.\.\.|Load Older Messages)$/ })
    ).toBeAttached({ timeout: 30_000 });

    // A real gesture releases the opening pin before older history lands.
    const initial = await readViewportTop(page);
    // Aim at the scroller rather than a code block inside a reply.
    await page.mouse.move(initial.wheelX, initial.wheelY);
    await page.mouse.wheel(0, -400);
    await expect
      .poll(async () => (await readViewportTop(page)).scrollTop)
      .toBeLessThan(initial.scrollTop);
    const rested = await waitForViewportRest(page);
    expect(rested.threadCount).toBe(OPENING_REPLY_COUNT + 1);

    for (const [index, gate] of pageGates.slice(0, LANDING_COUNT).entries()) {
      const landing = index + 1;
      // eslint-disable-next-line no-await-in-loop
      await test.step(`older history landing ${landing}`, async () => {
        const anchor = await readViewportTop(page);
        expect(anchor.eventId, 'visible anchor reply').not.toBe('');
        const anchorRow = timeline.locator(`[data-message-id="${anchor.eventId}"]`);
        await expect(anchorRow).toBeInViewport();

        const expectedCount = OPENING_REPLY_COUNT + 1 + landing * OLDER_PAGE_SIZE;
        gate.release();
        await expect(timeline).toHaveAttribute('data-thread-count', String(expectedCount), {
          timeout: 60_000,
        });
        const beforeWheel = await waitForViewportRest(page, anchor.eventId);
        expect(
          Math.abs(beforeWheel.rowTop - anchor.rowTop),
          'prepend kept the anchor pinned'
        ).toBeLessThanOrEqual(1);
        expect(beforeWheel.scrollTop, `landing ${landing}: history landed above`).toBeGreaterThan(anchor.scrollTop);
        expect(beforeWheel.scrollTop, 'there is room for the wheel to move up').toBeGreaterThan(
          WHEEL_PX
        );

        await page.mouse.wheel(0, -WHEEL_PX);
        await expect
          .poll(async () => (await readViewportTop(page, anchor.eventId)).scrollTop)
          .toBeLessThan(beforeWheel.scrollTop);
        const after = await waitForViewportRest(page, anchor.eventId);
        expect(after.threadCount, 'the next page is still held').toBe(expectedCount);
        expect(after.rowTop - beforeWheel.rowTop, 'native wheel moved the view').toBeGreaterThan(
          WHEEL_PX / 2
        );
      });
    }
    await expectNoUnexpectedBrowserDiagnostics(diagnostics, 'thread-wheel-at-settle');
  });
});
