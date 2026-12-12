import { expect, test, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import {
  attachBrowserDiagnostics,
  expectNoUnexpectedBrowserDiagnostics,
} from '../helpers/browserDiagnostics';
import { createPrivateRoom, loginToMatrix, sendRoomMessage } from '../helpers/matrix';

/**
 * History landing above a reader banks a correction until WebKit's wheel quiet window ends.
 * A real wheel arriving just as that settle timer is due must still move the viewport. Run
 * the due timer just after dispatch, unless the core has already replaced it for the new wheel.
 * Read the offset around the timer callback to verify that the correction actually settles.
 */

const hasCredentials = !!process.env.E2E_USERNAME;
const REPLY_COUNT = 250;
const WHEEL_PX = 300;

const replyHtml = (index: number): string =>
  `<p>Wheel settle reply <strong>${index}</strong></p>` +
  `<pre><code>function step${index}() {\n  return ${index};\n}</code></pre>` +
  `<ul><li>first point ${index}</li><li>second point ${index}</li></ul>`;

type SettleHarness = {
  hold: () => boolean;
  arrivedWithSettleDue: boolean;
  correction: number;
};

type SettleWindow = Window & { __wheelSettle: SettleHarness };

const installHarness = (page: Page) =>
  page.evaluate(() => {
    const inner = document.querySelector<HTMLElement>('[data-thread-count]')!;
    let scroller = inner.parentElement!;
    while (!/^(auto|scroll)$/.test(window.getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement!;
    }
    const schedule = window.setTimeout;
    const cancel = window.clearTimeout;
    const harness: SettleHarness = {
      arrivedWithSettleDue: false,
      correction: 0,
      hold() {
        harness.arrivedWithSettleDue = false;
        harness.correction = 0;
        let due: { id: number; run: () => void } | undefined;
        const capture = (pause: boolean): typeof window.setTimeout =>
          ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
            if (delay !== 150 || typeof handler !== 'function') {
              return schedule(handler, delay, ...args);
            }
            const run = () => {
              const before = scroller.scrollTop;
              (handler as (...a: unknown[]) => void)(...args);
              harness.correction = Math.max(harness.correction, scroller.scrollTop - before);
            };
            const id = schedule(run, pause ? 60_000 : delay);
            if (pause) due = { id, run };
            return id;
          }) as typeof window.setTimeout;

        // Open the core's wheel hold without moving the reader. Pause that timer until the
        // real wheel arrives; if the core cancels it meanwhile, there is no longer a race.
        window.clearTimeout = (id) => {
          if (id === due?.id) due = undefined;
          cancel(id);
        };
        window.setTimeout = capture(true);
        scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -1 }));
        window.setTimeout = schedule;
        if (!due) {
          window.clearTimeout = cancel;
          return false;
        }

        window.addEventListener(
          'wheel',
          () => {
            harness.arrivedWithSettleDue = due !== undefined;
            window.setTimeout = capture(false);
            const channel = new MessageChannel();
            channel.port1.onmessage = () => {
              window.setTimeout = schedule;
              window.clearTimeout = cancel;
              if (due) {
                cancel(due.id);
                due.run();
              }
              channel.port1.close();
              channel.port2.close();
            };
            channel.port2.postMessage(null);
          },
          { capture: true, once: true, passive: true }
        );
        return true;
      },
    };
    (window as unknown as SettleWindow).__wheelSettle = harness;
  });

// Route interception must see continuation requests instead of a service worker.
test.use({ serviceWorkers: 'block' });

test.describe('a wheel right as a ledger settle runs', { tag: '@webkit' }, () => {
  test.skip(!hasCredentials, 'E2E_USERNAME / E2E_PASSWORD not set');
  test.setTimeout(240_000);

  test('moves the view while older history lands above the reader', async ({ page }) => {
    const diagnostics = attachBrowserDiagnostics(page);
    const homeserver = getHomeserver();
    const { username, password } = getPrimaryCredentials();
    const session = await loginToMatrix(homeserver, username, password);
    const roomId = await createPrivateRoom(homeserver, session.accessToken, {
      name: `Wheel settle ${Date.now()}`,
      topic: 'Ledger settle wheel fixture',
    });
    const rootId = await sendRoomMessage(homeserver, session.accessToken, roomId, {
      msgtype: 'm.text',
      body: 'Wheel settle root',
    });
    let latestReplyId = '';
    for (let index = 1; index <= REPLY_COUNT; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      latestReplyId = await sendRoomMessage(homeserver, session.accessToken, roomId, {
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
    }

    // Older pages wait here and land one at a time.
    const held: Array<() => void> = [];
    await page.route(
      (url) => url.pathname.includes('/relations/') && url.searchParams.has('from'),
      async (route) => {
        await new Promise<void>((resolve) => {
          held.push(resolve);
        });
        await route.continue().catch(() => undefined);
      }
    );
    await loginWithPassword(page, { homeserver, username, password });
    await page.goto(`/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(rootId)}`);
    const latestReply = page.locator(`[data-message-id="${latestReplyId}"]`);
    await expect(latestReply).toBeInViewport({ ratio: 1, timeout: 60_000 });
    await expect(
      page.getByRole('button', { name: 'Load Older Messages', exact: true })
    ).toBeAttached({ timeout: 30_000 });

    // A real gesture lets the opening pin go, so landed pages fold.
    await latestReply.hover();
    await page.mouse.wheel(0, -400);
    let lastScrollTop = Number.NaN;
    await expect
      .poll(async () => {
        const { scrollTop } = await readViewportTop(page);
        const still = scrollTop === lastScrollTop;
        lastScrollTop = scrollTop;
        return still;
      })
      .toBe(true);
    await installHarness(page);

    for (let landing = 1; landing <= 2; landing += 1) {
      // eslint-disable-next-line no-await-in-loop
      const before = await readViewportTop(page);
      expect(before.eventId).not.toBe('');
      // eslint-disable-next-line no-await-in-loop
      const holdArmed = await page.evaluate(() =>
        (window as unknown as SettleWindow).__wheelSettle.hold()
      );
      expect(holdArmed, 'WebKit armed its wheel settle timer').toBe(true);
      // Grow above the reader under the wheel hold, without a scrollTop write yet.
      // eslint-disable-next-line no-await-in-loop
      await expect
        .poll(
          async () => {
            const view = await readViewportTop(page, before.eventId);
            if (view.threadCount > before.threadCount) return view.scrollTop === before.scrollTop;
            held.shift()?.();
            return false;
          },
          { timeout: 60_000, intervals: [1_500] }
        )
        .toBe(true);
      // eslint-disable-next-line no-await-in-loop
      await page.mouse.wheel(0, -WHEEL_PX);
      // eslint-disable-next-line no-await-in-loop
      const arrivedWithSettleDue = await page.evaluate(
        () => (window as unknown as SettleWindow).__wheelSettle.arrivedWithSettleDue
      );
      expect(arrivedWithSettleDue, 'the wheel arrived with the settle due').toBe(true);
      // eslint-disable-next-line no-await-in-loop
      await expect
        .poll(
          () => page.evaluate(() => (window as unknown as SettleWindow).__wheelSettle.correction),
          {
            message: 'the wheel settle wrote the held correction',
          }
        )
        .toBeGreaterThan(1);
      // eslint-disable-next-line no-await-in-loop
      await expect
        .poll(async () => (await readViewportTop(page, before.eventId)).rowTop - before.rowTop, {
          message: `landing ${landing}: the wheel moved the view`,
        })
        .toBeGreaterThan(WHEEL_PX / 2);
    }
    while (held.length) held.shift()!();
    await expectNoUnexpectedBrowserDiagnostics(diagnostics, 'thread-wheel-at-settle');
  });
});

// The reply nearest the middle of the view, or the given reply, and its top.
const readViewportTop = (
  page: Page,
  eventId?: string
): Promise<{ eventId: string; rowTop: number; scrollTop: number; threadCount: number }> =>
  page.evaluate((id) => {
    const inner = document.querySelector<HTMLElement>('[data-thread-count]')!;
    let scroller = inner.parentElement!;
    while (!/^(auto|scroll)$/.test(window.getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement!;
    }
    const box = scroller.getBoundingClientRect();
    const middle = box.top + box.height / 2;
    const rows = Array.from(scroller.querySelectorAll<HTMLElement>('[data-message-id]'));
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
      threadCount: Number(inner.dataset.threadCount),
    };
  }, eventId);
