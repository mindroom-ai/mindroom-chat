import { writeFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { startMockMatrixServer, type MatrixEventJson } from '../helpers/mockMatrixServer';
import {
  installObserverGate,
  installOverlapProbe,
  type OverlapWindow,
} from './threadRowOverlapProbe';

const ROOM = '!notebook:localhost';
const READER = '@reader:localhost';
const AGENT = '@mindroom_scout:localhost';
const ROOT = '$notebook';
const TARGET = '$reply_10_1';
const TAIL = '$reply_14_1';
const EPOCH = Date.UTC(2026, 5, 1);
const TIMING = process.env.OVERLAP_TIMING;

function makeEvents(lateEdits: boolean) {
  const events: MatrixEventJson[] = [];
  const add = (
    event_id: string,
    sender: string,
    content: MatrixEventJson['content'],
    type = 'm.room.message'
  ) => {
    events.push({
      event_id,
      sender,
      content,
      type,
      room_id: ROOM,
      origin_server_ts: EPOCH + events.length * 1_000,
    });
  };
  let previous = ROOT;
  const reply = (id: string, sender: string, content: MatrixEventJson['content']) => {
    add(id, sender, {
      msgtype: 'm.text',
      ...content,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: ROOT,
        is_falling_back: true,
        'm.in_reply_to': { event_id: previous },
      },
    });
    previous = id;
  };
  add(ROOT, READER, { msgtype: 'm.text', body: 'Notebook for the trail survey' });
  for (let turn = 0; turn < 15; turn++) {
    reply(`$prompt_${turn}`, READER, { body: `Check trail marker ${turn + 1}.` });
    const replies = turn === 4 || turn === 11 ? 4 : 1;
    for (let part = 1; part <= replies; part++) {
      const id = `$reply_${turn}_${part}`;
      reply(id, AGENT, { body: 'Surveying the path…', 'io.mindroom.stream_status': 'streaming' });
      const lines = Array.from(
        { length: 8 + (turn % 7) + part },
        (_, line) =>
          `Marker ${line + 1}: the gravel path bends beside a shallow pool, then a blue stake marks the boardwalk.`
      );
      for (let revision = 1; revision <= 6; revision++) {
        const contentLines = lines.slice(0, Math.ceil((lines.length * revision) / 6));
        const title = `Survey leg ${turn + 1}, note ${part}`;
        const body = `${title}\n\n${contentLines.map((line) => `- ${line}`).join('\n')}`;
        add(`$edit_${turn}_${part}_${revision}`, AGENT, {
          msgtype: 'm.text',
          body: `* ${body}`,
          'm.new_content': {
            msgtype: 'm.text',
            body,
            format: 'org.matrix.custom.html',
            formatted_body: `<p>${title}</p><ul>${contentLines.map((line) => `<li>${line}</li>`).join('')}</ul>`,
            'io.mindroom.stream_status': revision === 6 ? 'completed' : 'streaming',
            ...(part === replies && revision === 6
              ? { 'io.mindroom.ai_run': { version: 1, status: 'completed' } }
              : {}),
          },
          'm.relates_to': { rel_type: 'm.replace', event_id: id },
        });
      }
    }
    if (turn === 11) {
      const at = EPOCH + events.length * 1_000;
      add(
        '$silent',
        AGENT,
        {
          'm.relates_to': { rel_type: 'm.reference', event_id: ROOT },
          'io.mindroom.scheduled_run': {
            version: 1,
            task_id: 'trail-check',
            trigger_event_id: '$trail-trigger',
            agent_name: 'scout',
            outcome: 'no_report',
            started_at_ms: at - 5_000,
            ended_at_ms: at,
          },
        },
        'io.mindroom.scheduled.run'
      );
    }
  }
  if (lateEdits) {
    // The editors revise older survey notes after the last prompt. Keep one superseded
    // edit before the fold; compacting it shifts the adjacent real tiles by one index.
    const earlyEdits = new Set(['$edit_11_1_1']);
    const later = events.filter(
      ({ event_id }) => event_id.startsWith('$edit_') && !earlyEdits.has(event_id)
    );
    later.forEach((event, i) => {
      event.origin_server_ts = EPOCH + (events.length + i) * 1_000;
    });
    const breakTs = events.find(({ event_id }) => event_id === '$reply_11_1')!.origin_server_ts;
    events
      .filter(({ event_id }) => earlyEdits.has(event_id))
      .forEach((event, i) => {
        event.origin_server_ts = breakTs - 500 + i;
      });
    const gap = events.find(({ event_id }) => event_id === '$reply_13_1')!.origin_server_ts;
    later
      .filter(({ event_id }) => !event_id.endsWith('_6'))
      .slice(0, 28)
      .forEach((event, i) => {
        event.origin_server_ts = gap + i + 1;
      });
    events.sort((a, b) => a.origin_server_ts - b.origin_server_ts);
  }
  return events;
}

test.use({ viewport: { width: 440, height: 956 }, hasTouch: true, isMobile: true });

test('settled thread tiles are contiguous after a same-thread Jump to Latest', async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  test.skip(!TIMING, 'Opt in with OVERLAP_TIMING=controlled, control, or natural');
  const timing = TIMING ?? 'controlled';
  const full = makeEvents(timing !== 'natural');
  const sdk = full.filter(
    ({ event_id: id }) =>
      id === ROOT || /^\$(prompt|reply|edit)_(10|12|13|14)_/.test(`${id}_`) || id === '$prompt_10'
  );
  let allowSupplement!: () => void;
  const supplement = new Promise<void>((resolve) => {
    allowSupplement = resolve;
  });
  const requests: string[] = [];
  const mock = await startMockMatrixServer(
    [full[0]!, sdk.find((event) => event.event_id === TARGET)!],
    {
      roomId: ROOM,
      userId: READER,
      otherUserId: AGENT,
      roomName: 'Trail Notebook',
      otherDisplayName: 'Scout',
      handleRequest: (_req, res, url, cors) => {
        const path = decodeURIComponent(url.pathname);
        const json = (value: unknown) => {
          res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
          res.end(JSON.stringify(value));
        };
        if (path.includes('/event/')) {
          const found = full.find((event) => path.endsWith(`/event/${event.event_id}`));
          if (found) {
            json(found);
            return true;
          }
        }
        if (!path.includes(`/relations/${ROOT}`)) return false;
        requests.push(`${path.slice(path.indexOf('/relations/'))}${url.search}`);
        const rootRelations = path.endsWith(`/relations/${ROOT}`);
        const reconcile =
          rootRelations && url.searchParams.has('limit') && !url.searchParams.has('from');
        const send = (events: MatrixEventJson[]) =>
          json({
            chunk: events.filter(({ event_id }) => event_id !== ROOT).reverse(),
            recursion_depth: 2,
          });
        if (reconcile) void supplement.then(() => send(full));
        else if (rootRelations || path.endsWith(`/relations/${ROOT}/m.thread`)) send(sdk);
        else
          json({
            chunk: full.filter(
              (event) => event.event_id === '$silent' && path.endsWith('/m.reference')
            ),
          });
        return true;
      },
    }
  );
  try {
    const setup = page.getByRole('dialog').filter({ hasText: 'Set up your recovery password' });
    await page.addLocatorHandler(setup, () =>
      setup.getByRole('button', { name: 'Not now' }).click()
    );
    await page.addLocatorHandler(page.locator('[data-tour-offer-action=dismiss]'), (button) =>
      button.click()
    );
    await page.addInitScript(
      ({ baseUrl, userId }) => {
        const sessionId = `${baseUrl}|${userId}`;
        const session = {
          sessionId,
          baseUrl,
          userId,
          deviceId: 'E2EDEVICE',
          accessToken: 'fake-token',
          lastUsedAt: Date.now(),
        };
        localStorage.setItem(
          'mindroom_multi_account_store',
          JSON.stringify({ version: 1, activeSessionId: sessionId, sessions: [session] })
        );
        localStorage.setItem('mindroom.debug.timeline', '1');
      },
      { baseUrl: mock.baseUrl, userId: READER }
    );
    const consoleTrace: string[] = [];
    page.on('console', (message) => {
      if (message.text().startsWith('[timeline-debug] thread-open'))
        consoleTrace.push(message.text());
    });
    page.on('pageerror', (error) => consoleTrace.push(String(error)));
    await page.addInitScript(installObserverGate);
    await page.goto(
      `/home/${encodeURIComponent(ROOM)}/${encodeURIComponent(TARGET)}?threadId=${encodeURIComponent(ROOT)}`
    );
    const rows = page.locator('[data-timeline-rows][data-thread-count]');
    await expect(rows).toBeVisible({ timeout: 30_000 });
    await page.evaluate(installOverlapProbe, timing);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
    try {
      allowSupplement();
      await expect
        .poll(async () => Number(await rows.getAttribute('data-thread-count')), { timeout: 25_000 })
        .toBeGreaterThan(145);
      // Warm the end before the swipe to keep the same reply elements mounted across the jump.
      await page.evaluate(() => (window as OverlapWindow).overlapProbe.warmEnd());
      await expect(page.locator(`[data-message-id="${TAIL}"]`)).toBeVisible();
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: 210, y: 240 }],
      });
      for (let y = 300; y <= 540; y += 60) {
        // eslint-disable-next-line no-await-in-loop
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: 210, y }],
        });
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const jump = page.getByRole('button', { name: 'Jump to Latest' });
      await expect(jump).toBeVisible();
      await page.evaluate(() => (window as OverlapWindow).overlapProbe.arm());
      await jump.tap();
      await expect(page).not.toHaveURL(/reply_10_1/);
      await expect(page.locator(`[data-message-id="${TAIL}"]`)).toBeVisible();
      await expect
        .poll(
          () =>
            consoleTrace.filter((entry) => entry.includes('thread-cache-hydrate-applied')).length,
          { timeout: 25_000 }
        )
        .toBe(2);
      const settled = await page.evaluate(() => (window as OverlapWindow).overlapProbe.settle());
      expect(settled.mounted).toBe(true);
      expect(settled.tiles.length).toBeGreaterThan(2);
      expect(settled.overlaps).toEqual([]);
    } finally {
      const probe = await page
        .evaluate(() => (window as OverlapWindow).overlapProbe.result())
        .catch(() => null);
      const path = info.outputPath('overlap-trace.json');
      writeFileSync(path, JSON.stringify({ requests, consoleTrace, probe }, null, 2));
      await info.attach('overlap-trace', {
        path,
        contentType: 'application/json',
      });
    }
  } finally {
    await mock.close();
  }
});
