import { expect, test, type Page } from '@playwright/test';
import { startMockMatrixServer, type MatrixEventJson } from '../helpers/mockMatrixServer';

const ROOM = '!calibration:localhost';
const USER = '@e2e:localhost';
const AGENT = '@mindroom_agent:localhost';
const ROOT = '$cal_root';
const RICH_IDS = ['$cal_prose', '$cal_report', '$cal_code40', '$cal_table', '$cal_question'];

test.use({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
});

const DONE = {
  'io.mindroom.ai_run': {
    version: 1,
    status: 'completed',
    model: { config: 'sonnet', id: 'claude-sonnet-4', provider: 'anthropic' },
  },
  'io.mindroom.stream_status': 'completed',
};
const seq = (n: number, fn: (i: number) => string, sep = '') =>
  Array.from({ length: n }, (_, i) => fn(i)).join(sep);
const html = (formatted: string, body = 'rich', extra?: Record<string, unknown>) => ({
  msgtype: 'm.text',
  body,
  format: 'org.matrix.custom.html',
  formatted_body: formatted,
  ...DONE,
  ...extra,
});

const buildCalibrationEvents = (): MatrixEventJson[] => {
  const events: MatrixEventJson[] = [];
  let prev = ROOT;
  let ts = new Date(2026, 9, 20, 9, 0, 0).getTime();
  const push = (id: string, stepMin: number, content: Record<string, unknown>, sender = AGENT) => {
    ts += stepMin * 60_000;
    const rel = {
      rel_type: 'm.thread',
      event_id: ROOT,
      is_falling_back: true,
      'm.in_reply_to': { event_id: prev },
    };
    const merged =
      id === ROOT || content['m.relates_to'] ? content : { ...content, 'm.relates_to': rel };
    events.push({
      type: 'm.room.message',
      event_id: id,
      sender,
      origin_server_ts: ts,
      room_id: ROOM,
      content: merged,
    });
    if (!content['m.relates_to']) prev = id;
  };
  const addPairs = (tag: string, n: number) => {
    for (let i = 1; i <= n; i += 1) {
      push(
        `$cal_${tag}_h_${i}`,
        2,
        { msgtype: 'm.text', body: `Check ${i}: confirm Service X.` },
        USER
      );
      push(`$cal_${tag}_a_${i}`, 2, {
        msgtype: 'm.text',
        body: `Wave ${i} verified: Service X ok.`,
        ...DONE,
      });
    }
  };

  push(ROOT, 0, { msgtype: 'm.text', body: 'Review rollout plan for Service X.' }, USER);
  addPairs('lead', 4);

  const pLine = (i: number) => `Step ${i + 1}: verify Service X drains staging shards cleanly.`;
  const pHtml = seq(5, (i) => `<p><strong>Phase ${i + 1}:</strong> ${pLine(i)}</p>`);
  push('$cal_prose', 2, html(pHtml, seq(5, pLine, '\n\n')));
  push('$cal_mid_h', 3, { msgtype: 'm.text', body: 'List rollout checks and a snippet.' }, USER);

  const lis = seq(8, (i) => `<li>Item ${i + 1}: confirm Service ${i + 1} passes probes.</li>`);
  push('$cal_report', 2, html(`<h2>Rollout</h2><ul>${lis}</ul><p>Proceed.</p>`));

  const c10 = seq(10, (i) => `const step${i + 1} = verifyHealth("svc-${i + 1}", timeout);`, '\n');
  push('$cal_code10', 3, html(`<p>Helper:</p><pre><code>${c10}</code></pre>`, c10));

  const c40 = seq(40, (i) => `export const step_${i + 1} = runStage("stage_${i + 1}", cfg);`, '\n');
  push('$cal_code40', 2, html(`<p>Template:</p><pre><code>${c40}</code></pre>`, c40));

  const tr = (i: number) =>
    `<tr><td>Svc ${i + 1}</td><td>Active</td><td>Handles routing and retries for shard ${i + 1}.</td></tr>`;
  const tableHtml = `<p>Matrix:</p><table><thead><tr><th>Svc</th><th>State</th><th>Role</th></tr></thead><tbody>${seq(6, tr)}</tbody></table>`;
  push('$cal_table', 3, html(tableHtml));

  const qText = 'Which rollout track should we schedule for the first canary batch?';
  const qInstr = 'React with an emoji or type the number to respond.';
  const qHtml = `<p>${qText}</p><ol><li>1️⃣ Alpha</li><li>2️⃣ Beta</li><li>3️⃣ Staging</li></ol><p>${qInstr}</p>`;
  const qMeta = {
    'io.mindroom.interactive': {
      version: 1,
      question_text: qText,
      options: { '1️⃣': 'alpha', '2️⃣': 'beta', '3️⃣': 'staging' },
      option_labels: { '1️⃣': 'Alpha', '2️⃣': 'Beta', '3️⃣': 'Staging' },
    },
  };
  push('$cal_question', 24 * 60, html(qHtml, `${qText}\n${qInstr}`, qMeta));

  const head = seq(12, (i) => `<p>Check ${i + 1}: inspecting Service X shard ${i + 1}.</p>`);
  const workHtml = `${head}<p>🔧 <code>shell</code> [1]</p><p>All passed.</p>`;
  const workMeta = {
    'io.mindroom.reasoning': { text: 'Evaluating readiness.', duration_ms: 4200 },
    'io.mindroom.tool_trace': {
      version: 2,
      events: [{ type: 'tool_call_started', tool_name: 'shell' }],
    },
  };
  push('$cal_work', 4, html(workHtml, 'Checks.\n\n🔧 `shell` [1]\n\nAll passed.', workMeta));

  push('$cal_edited', 4, {
    msgtype: 'm.text',
    body: 'Thinking...',
    'io.mindroom.stream_status': 'streaming',
  });
  const rLine = (i: number) => `Summary ${i + 1}: Region Alpha and Beta completed verification.`;
  const nc = html(
    seq(3, (i) => `<p>${rLine(i)}</p>`),
    seq(3, rLine, '\n\n')
  );
  push('$cal_edited_replace', 1, {
    msgtype: 'm.text',
    body: `* ${nc.body}`,
    'm.new_content': nc,
    'm.relates_to': { rel_type: 'm.replace', event_id: '$cal_edited' },
    ...DONE,
  });

  addPairs('tail', 10);
  return events;
};

const openThread = async (page: Page, baseUrl: string, waitForTail = true) => {
  const setup = page.getByRole('dialog').filter({ hasText: 'Set up your recovery password' });
  await page.addLocatorHandler(setup, () => setup.getByRole('button', { name: 'Not now' }).click());
  await page.addLocatorHandler(page.locator('[data-tour-offer-action="dismiss"]'), (l) =>
    l.click()
  );
  const sid = `${baseUrl}|${USER}`;
  const session = {
    sessionId: sid,
    baseUrl,
    userId: USER,
    deviceId: 'E2EDEVICE',
    accessToken: 'fake-token',
    lastUsedAt: Date.now(),
  };
  await page.addInitScript(
    (j: string) => localStorage.setItem('mindroom_multi_account_store', j),
    JSON.stringify({ version: 1, activeSessionId: sid, sessions: [session] })
  );

  await page.goto(`/home/${encodeURIComponent(ROOM)}?threadId=${encodeURIComponent(ROOT)}`);
  if (waitForTail)
    await expect(page.getByText('Wave 10 verified: Service X ok.').first()).toBeVisible({
      timeout: 30_000,
    });
};

const mockThread = () =>
  startMockMatrixServer(buildCalibrationEvents(), {
    roomId: ROOM,
    roomName: 'Calibration Room',
    userId: USER,
    otherUserId: AGENT,
    otherDisplayName: 'Agent',
  });

const settleFlow = () =>
  new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));

test('shows available SDK rows while a cold thread bootstrap is still pending', async ({
  page,
}) => {
  const events = buildCalibrationEvents();
  const newest = events.at(-1)!;
  const root = {
    ...events[0]!,
    unsigned: {
      'm.relations': {
        'm.thread': {
          count: events.length - 1,
          latest_event: newest,
          current_user_participated: true,
        },
      },
    },
  };
  let fetchingHistory = false;
  const mock = await startMockMatrixServer([root, newest], {
    roomId: ROOM,
    userId: USER,
    otherUserId: AGENT,
    handleRequest: (_req, _res, url) => {
      if (!decodeURIComponent(url.pathname).includes(`/relations/${ROOT}`)) return false;
      // Leave the request pending until the mock server closes.
      fetchingHistory = true;
      return true;
    },
  });
  try {
    await openThread(page, mock.baseUrl, false);
    await expect.poll(() => fetchingHistory).toBe(true);
    await expect(page.locator('[data-flow-row="$cal_tail_a_10"]')).toBeVisible();
  } finally {
    await mock.close();
  }
});

test('keeps the live end above growing composer padding without moving a history reader', async ({
  page,
}) => {
  const mock = await mockThread();
  try {
    await openThread(page, mock.baseUrl);
    const scroller = page.locator('[data-thread-header-scroller]');
    const result = await scroller.evaluate(async (el) => {
      const content = el.querySelector('[data-timeline-rows]')!.parentElement!;
      const settle = () =>
        new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const gap = () => el.scrollHeight - el.clientHeight - el.scrollTop;
      const grow = () => {
        const padding = Number.parseFloat(getComputedStyle(content).paddingBottom);
        content.style.paddingBottom = `${padding + 120}px`;
      };
      const initialGap = gap();
      grow();
      await settle();
      const liveGap = gap();

      el.dispatchEvent(new WheelEvent('wheel', { deltaY: -400 }));
      el.scrollTop -= 400;
      await settle();
      const readingTop = el.scrollTop;
      grow();
      await settle();
      return { initialGap, liveGap, readingDrift: el.scrollTop - readingTop };
    });
    expect(Math.abs(result.initialGap)).toBeLessThanOrEqual(1);
    expect(Math.abs(result.liveGap)).toBeLessThanOrEqual(1);
    expect(Math.abs(result.readingDrift)).toBeLessThanOrEqual(1);
  } finally {
    await mock.close();
  }
});

test.describe('desktop scroll input', () => {
  test.use({ isMobile: false, hasTouch: false, viewport: { width: 1040, height: 800 } });

  for (const input of ['PageUp', 'wheel up']) {
    test(`${input} leaves the live end after native scrolling settles`, async ({ page }) => {
      const mock = await mockThread();
      try {
        await openThread(page, mock.baseUrl);
        const scroller = page.locator('[data-thread-header-scroller]');
        await scroller.focus();
        await expect(scroller).toBeFocused();
        if (input === 'wheel up') await scroller.hover();
        await page.evaluate(settleFlow);
        const gap = () =>
          scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
        await expect.poll(gap).toBeLessThanOrEqual(1);
        await scroller.evaluate((el) => {
          el.addEventListener('scrollend', () => el.setAttribute('data-test-scroll-settled', ''), {
            once: true,
          });
        });

        if (input === 'PageUp') await page.keyboard.press('PageUp');
        else await page.mouse.wheel(0, -240);

        await expect(scroller).toHaveAttribute('data-test-scroll-settled', '');
        await page.evaluate(settleFlow);
        expect(await gap()).toBeGreaterThan(80);
      } finally {
        await mock.close();
      }
    });
  }

  test('wheel over an inline frame leaves the live end and holds through tail growth', async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'Exercises Chromium iframe scroll chaining');
    const mock = await mockThread();
    try {
      await openThread(page, mock.baseUrl);
      const scroller = page.locator('[data-thread-header-scroller]');
      const tail = scroller.locator('[data-flow-row="$cal_tail_a_10"]');
      await tail.evaluate((el) => {
        const frame = document.createElement('iframe');
        frame.title = 'Inline canvas wheel target';
        frame.srcdoc = '<p>Inline canvas</p>';
        frame.style.cssText = 'display:block; width:240px; height:72px; border:0';
        el.prepend(frame);
      });
      const frame = tail.locator('iframe');
      await expect(frame.contentFrame().getByText('Inline canvas')).toBeVisible();
      await frame.hover();
      await page.evaluate(settleFlow);
      const gap = () => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
      await expect.poll(gap).toBeLessThanOrEqual(1);
      await scroller.evaluate((el) => {
        el.addEventListener('wheel', () => el.setAttribute('data-test-pane-wheel', ''), {
          once: true,
        });
        el.addEventListener('scrollend', () => el.setAttribute('data-test-scroll-settled', ''), {
          once: true,
        });
      });

      await page.mouse.wheel(0, -240);
      await expect(scroller).toHaveAttribute('data-test-scroll-settled', '');
      await page.evaluate(settleFlow);
      await expect(scroller).not.toHaveAttribute('data-test-pane-wheel', '');
      const readingGap = await gap();
      expect(readingGap).toBeGreaterThan(80);

      const readingTop = await scroller.evaluate((el) => el.scrollTop);
      await tail.evaluate((el) => {
        el.style.paddingBottom = '280px';
      });
      await page.evaluate(settleFlow);
      expect(await gap()).toBeGreaterThan(readingGap + 250);
      expect(
        Math.abs((await scroller.evaluate((el) => el.scrollTop)) - readingTop)
      ).toBeLessThanOrEqual(1);
    } finally {
      await mock.close();
    }
  });
});

test('a mouse click on a row control anchors it before it expands at latest', async ({ page }) => {
  const mock = await mockThread();
  try {
    await openThread(page, mock.baseUrl);
    const row = page.locator('[data-flow-row="$cal_tail_a_10"]');
    await row.evaluate((el) => {
      const toggle = document.createElement('button');
      toggle.textContent = 'Expand row';
      toggle.onclick = () => {
        el.style.paddingBottom = '500px';
      };
      el.prepend(toggle);
    });
    const toggle = row.getByRole('button', { name: 'Expand row' });
    await expect(toggle).toBeInViewport();
    await page.evaluate(settleFlow);
    const before = (await toggle.boundingBox())!.y;
    await toggle.click();
    await page.evaluate(settleFlow);
    expect(Math.abs((await toggle.boundingBox())!.y - before)).toBeLessThanOrEqual(1);
    expect(await row.evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThan(500);
  } finally {
    await mock.close();
  }
});

test('phone thread renders rich rows in chronological flow and compensates only visible drift @webkit', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const mock = await mockThread();

  try {
    await openThread(page, mock.baseUrl);
    const rows = page.locator('[data-thread-count]');
    await expect(rows.locator('[data-flow-row]').last()).toBeInViewport();
    const geometry = await rows.evaluate((inner, richIds) => {
      const tiles = Array.from(inner.querySelectorAll<HTMLElement>(':scope > [data-flow-row]'));
      const boxes = tiles.map((tile) => tile.getBoundingClientRect());
      return {
        count: tiles.length,
        natural: tiles.every((tile) => getComputedStyle(tile).position !== 'absolute'),
        ordered: boxes.every((box, i) => i === 0 || box.top >= boxes[i - 1]!.bottom - 1),
        rich: richIds.map((id) => {
          const tile = tiles.find((row) => row.dataset.flowRow === id);
          return tile?.getBoundingClientRect().height ?? 0;
        }),
      };
    }, RICH_IDS);
    expect(geometry.count).toBeGreaterThanOrEqual(26);
    expect(geometry.natural).toBe(true);
    expect(geometry.ordered).toBe(true);
    geometry.rich.forEach((height) => expect(height).toBeGreaterThan(0));

    const drift = await rows.evaluate(async (inner) => {
      const tiles = Array.from(inner.querySelectorAll<HTMLElement>(':scope > [data-flow-row]'));
      const scroller = inner.parentElement!.parentElement!;
      const frames = async () => {
        for (let i = 0; i < 3; i += 1) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise(requestAnimationFrame);
        }
      };
      const reader = tiles[Math.floor(tiles.length / 2)]!;
      const el = tiles[0]!;
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
      const view = scroller.getBoundingClientRect();
      const topInset = Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0;
      scroller.scrollTop += reader.getBoundingClientRect().top - view.top - topInset - 5;
      await frames();
      const before = reader.getBoundingClientRect().top;
      el.style.paddingBottom = '800px';
      await frames();
      const residual = reader.getBoundingClientRect().top - before;
      const beforeTail = scroller.scrollTop;
      tiles.at(-1)!.style.paddingBottom = '400px';
      await frames();
      return { residual, tailShift: scroller.scrollTop - beforeTail };
    });
    expect(Math.abs(drift.residual)).toBeLessThanOrEqual(1);
    expect(drift.tailShift).toBe(0);
  } finally {
    await mock.close();
  }
});

for (const { key, beforeIndex } of [
  { key: 'Tab', beforeIndex: 1 },
  { key: 'Shift+Tab', beforeIndex: 3 },
]) {
  test(`${key} lets the browser reveal a focused row while following latest`, async ({ page }) => {
    const mock = await mockThread();
    try {
      await openThread(page, mock.baseUrl);
      const rows = page.locator('[data-thread-count]');
      await expect(rows.locator('[data-flow-row]').last()).toBeInViewport();
      // Positive tab order isolates one keyboard move from outside the pane into an older row.
      await rows.locator('[data-flow-row="$cal_prose"]').evaluate((row, index) => {
        const older = document.createElement('button');
        older.textContent = 'Older row focus target';
        older.tabIndex = 2;
        row.append(older);
        const before = document.createElement('button');
        before.tabIndex = index;
        before.style.position = 'fixed';
        document.body.append(before);
        before.focus();
      }, beforeIndex);
      const older = rows.getByRole('button', { name: 'Older row focus target' });
      await expect(older).not.toBeInViewport();
      await page.keyboard.press(key);
      await expect(older).toBeFocused();
      // Check after the scroll owner has had a frame to reconcile the native scroll.
      await page.evaluate(settleFlow);
      await expect(older).toBeInViewport();
    } finally {
      await mock.close();
    }
  });
}
