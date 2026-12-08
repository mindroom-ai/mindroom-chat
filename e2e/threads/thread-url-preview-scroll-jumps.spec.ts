import { expect, test, type Page } from '@playwright/test';
import { startMockMatrixServer, type MatrixEventJson } from '../helpers/mockMatrixServer';
import { onWebKitPage, WEBKIT_EXECUTABLE } from '../helpers/webkit';

const ROOM = '!preview-scroll:localhost';
const USER = '@e2e:localhost';
const AGENT = '@mindroom_agent:localhost';
const ROOT = '$prev_root';
const TAIL = 'Bottom anchor message ready.';
const PREVIEW_DELAY_MS = 150;
const PHONE = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
};

test.use(PHONE);

const mxc = (id: string) => `mxc://media.example/${id}`;
const previews: Record<string, unknown> = {
  'x.com': {
    'io.mindroom.preview': {
      version: 1,
      kind: 'post',
      platform: 'x',
      text: 'Field note from the trail after rain. Two photos from the ridge overlook plus a quoted note.',
      author: { name: 'Sample Author', handle: 'sample', avatar: mxc('avatar'), verified: true },
      created_at: '2026-06-01T14:00:00Z',
      media: [
        { kind: 'image', url: mxc('bend'), alt: 'Bend', width: 960, height: 540 },
        { kind: 'image', url: mxc('ridge'), alt: 'Ridge', width: 960, height: 540 },
      ],
      quote: {
        author: { name: 'Quoted Scout', handle: 'scout' },
        url: 'https://social.example/notes/1',
        text: 'Trail markers were updated along the lower creek.',
        media_thumbnail: mxc('ridge'),
      },
    },
  },
  'youtu.be': {
    'og:title': 'Trail walk video preview',
    'og:site_name': 'YouTube',
    'og:description': 'A short walk from the bridge to the ridge overlook.',
    'og:image': mxc('ridge'),
  },
  'articles.example': {
    'og:title': 'Reserve pocket guide and trail conditions',
    'og:site_name': 'Sample Journal',
    'og:image': mxc('bend'),
    'og:image:width': 960,
    'og:image:height': 540,
    'og:description': 'Detailed overview of footpath routes, bridge closures, and seasonal notes.',
  },
  'empty.example': {},
};

const replyBody = (i: number) => {
  const video = `https://youtu.be/ExAmplE_${String(i).padStart(3, '0')}`;
  return [
    `Plain note ${i} with https://empty.example/${i}`,
    `https://x.com/sample/status/${1000 + i}`,
    video,
    `https://articles.example/post/${i}`,
    `https://articles.example/a/${i} ${video}`,
  ][i % 5]!;
};

const eventId = (i: number) => (i === 0 ? ROOT : `$p_${i}`);
const bodies = [
  'Trail notes and photos.',
  ...Array.from({ length: 24 }, (_, i) => replyBody(i + 1)),
  TAIL,
];
const threadEvents = (): MatrixEventJson[] =>
  bodies.map((body, i) => ({
    type: 'm.room.message',
    event_id: eventId(i),
    sender: i !== 0 && i % 5 === 0 ? AGENT : USER,
    origin_server_ts: Date.UTC(2026, 9, 20, 9, i * 2),
    room_id: ROOM,
    content: {
      msgtype: 'm.text',
      body,
      ...(i > 0 && {
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: ROOT,
          is_falling_back: true,
          'm.in_reply_to': { event_id: eventId(i - 1) },
        },
      }),
    },
  }));

type Pass = 'up' | 'down';
type ProbeWindow = Window & { previewResizeObserverLoops?: number };
const scrollPass = (page: Page, pass: Pass) =>
  page.evaluate(async (direction) => {
    const rows = document.querySelector<HTMLElement>('[data-thread-count]');
    const scroller = rows?.closest<HTMLElement>('[data-thread-header-scroller]');
    if (!rows || !scroller) throw new Error('Thread scroll pane not mounted');

    const maxTop = () => scroller.scrollHeight - scroller.clientHeight;
    const atEdge = (top: boolean) => Math.abs(scroller.scrollTop - (top ? 0 : maxTop())) <= 1;
    const moveTo = (top: number) => {
      scroller.scrollTop = top;
      scroller.dispatchEvent(new Event('scroll'));
    };
    const stepFrame = () => new Promise((resolve) => setTimeout(resolve, 90));
    const up = direction !== 'down';
    // Cold growth above the viewport can settle at a positive scrollTop without moving visible rows.
    if (!up && !atEdge(true)) {
      moveTo(0);
      await stepFrame();
    }
    const startedAtEdge = atEdge(!up);
    const roLoops = () => (window as ProbeWindow).previewResizeObserverLoops ?? NaN;
    const loopsBefore = roLoops();

    const visibleTops = () => {
      const viewport = scroller.getBoundingClientRect();
      const tops = new Map<string, number>();
      rows.querySelectorAll<HTMLElement>(':scope > [data-flow-row]').forEach((row) => {
        const rect = row.getBoundingClientRect();
        if (rect.bottom > viewport.top && rect.top < viewport.bottom) {
          tops.set(row.dataset.flowRow!, rect.top - viewport.top);
        }
      });
      return tops;
    };
    const visibleJumps: Array<{ step: number | 'settle'; drift: number }> = [];
    const recordDrift = (before: Map<string, number>, delta: number, step: number | 'settle') => {
      const deltas = [...visibleTops()].flatMap(([index, top]) => {
        const previous = before.get(index);
        return previous === undefined ? [] : [top - previous + delta];
      });
      deltas.sort((a, b) => a - b);
      const drift = deltas[Math.floor(deltas.length / 2)] ?? 0;
      if (Math.abs(drift) >= 20) visibleJumps.push({ step, drift });
    };

    scroller.dispatchEvent(new Event('touchstart', { bubbles: true }));
    for (let step = 0; step < 65 && !atEdge(up); step += 1) {
      const before = visibleTops();
      const oldTop = scroller.scrollTop;
      const nextTop = up ? Math.max(0, oldTop - 260) : Math.min(maxTop(), oldTop + 260);
      moveTo(nextTop);
      // eslint-disable-next-line no-await-in-loop
      await stepFrame();
      recordDrift(before, nextTop - oldTop, step);
    }
    const reachedEdge = atEdge(up);
    const beforeSettle = visibleTops();
    scroller.dispatchEvent(new Event('touchend', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 600));
    recordDrift(beforeSettle, 0, 'settle');
    return { startedAtEdge, reachedEdge, visibleJumps, roLoops: roLoops() - loopsBefore };
  }, pass);

const checkPreviewScroll = async (page: Page) => {
  // Hold an older preview so its real height arrives while the reader is away from latest.
  let releaseOlder!: () => void;
  const older = new Promise<void>((resolve) => {
    releaseOlder = resolve;
  });
  const heldUrl = replyBody(1);
  const mock = await startMockMatrixServer(threadEvents(), {
    roomId: ROOM,
    roomName: 'Preview Scroll Room',
    handleRequest: (_req, res, url, cors) => {
      const target = url.searchParams.get('url');
      if (url.pathname.endsWith('/preview_url') && target) {
        const body = JSON.stringify(previews[new URL(target).hostname] ?? {});
        const respond = () => {
          setTimeout(() => {
            if (res.destroyed) return;
            res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
            res.end(body);
          }, PREVIEW_DELAY_MS);
        };
        if (target === heldUrl) void older.then(respond);
        else respond();
        return true;
      }
      if (!url.pathname.includes('/media/')) return false;
      res.writeHead(200, { ...cors, 'Content-Type': 'image/svg+xml' });
      res.end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540"><rect width="960" height="540" fill="#a9dfd0"/></svg>'
      );
      return true;
    },
  });
  try {
    const setup = page.getByRole('dialog').filter({ hasText: 'Set up your recovery password' });
    await page.addLocatorHandler(setup, () =>
      setup.getByRole('button', { name: 'Not now' }).click()
    );
    await page.addLocatorHandler(page.locator('[data-tour-offer-action="dismiss"]'), (l) =>
      l.click()
    );
    const sessionId = `${mock.baseUrl}|${USER}`;
    const session = {
      sessionId,
      baseUrl: mock.baseUrl,
      userId: USER,
      deviceId: 'E2EDEVICE',
      accessToken: 'fake-token',
      lastUsedAt: Date.now(),
    };
    await page.addInitScript(
      (store) => {
        const probe = Object.assign(window, { previewResizeObserverLoops: 0 });
        window.addEventListener('error', (event) => {
          if (/ResizeObserver loop/i.test(event.message)) probe.previewResizeObserverLoops += 1;
        });
        localStorage.setItem('mindroom_multi_account_store', store);
      },
      JSON.stringify({ version: 1, activeSessionId: sessionId, sessions: [session] })
    );

    await page.goto(`/home/${encodeURIComponent(ROOM)}?threadId=${encodeURIComponent(ROOT)}`);
    await expect(page.getByText(TAIL, { exact: true }).first()).toBeVisible({ timeout: 30_000 });
    const photo = page.locator('[data-message-id="$p_21"] img[alt="Bend"]');
    await expect(photo).toHaveJSProperty('complete', true);
    await expect(photo).not.toHaveJSProperty('naturalWidth', 0);
    const earliest = page.locator('[data-message-id="$p_1"]');
    const reader = page.locator('[data-message-id="$p_15"]');
    await expect(earliest).toBeAttached();
    await expect(earliest).not.toBeInViewport();
    const scroller = page.locator('[data-thread-header-scroller]');
    const readGap = () =>
      scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    await expect.poll(readGap).toBeLessThanOrEqual(1);
    await reader.evaluate((row) => {
      const scroller = row.closest('[data-thread-header-scroller]')!;
      scroller.dispatchEvent(new Event('touchstart'));
      scroller.dispatchEvent(new Event('touchmove'));
      row.scrollIntoView({ block: 'center', behavior: 'instant' });
    });
    await expect(reader).toBeInViewport();
    const position = () => reader.evaluate((row) => row.getBoundingClientRect().top);
    const before = await position();
    const beforeHeight = await scroller.evaluate((el) => el.scrollHeight);
    releaseOlder();
    const earlierPhoto = earliest.getByRole('img', { name: 'Bend' });
    await expect(earlierPhoto).toHaveJSProperty('complete', true);
    await expect(earlierPhoto).not.toHaveJSProperty('naturalWidth', 0);
    await expect.poll(() => scroller.evaluate((el) => el.scrollHeight)).toBeGreaterThan(beforeHeight);
    await expect.poll(async () => Math.abs((await position()) - before)).toBeLessThanOrEqual(1);
    await scroller.dispatchEvent('touchend');
    await page.getByRole('button', { name: 'Jump to Latest' }).click();
    await expect.poll(readGap).toBeLessThanOrEqual(1);

    for (const pass of ['up', 'down'] as const) {
      // eslint-disable-next-line no-await-in-loop
      const stats = await scrollPass(page, pass);
      expect(stats, pass).toMatchObject({
        startedAtEdge: true,
        reachedEdge: true,
        roLoops: 0,
        visibleJumps: [],
      });
    }
  } finally {
    releaseOlder();
    await mock.close();
  }
};

test('phone thread scroll stays stable with URL previews in Chromium', ({ page }) =>
  checkPreviewScroll(page));

if (WEBKIT_EXECUTABLE) {
  test('phone thread scroll stays stable with URL previews in WebKit', ({ baseURL }) =>
    onWebKitPage({ ...PHONE, baseURL }, checkPreviewScroll));
}
