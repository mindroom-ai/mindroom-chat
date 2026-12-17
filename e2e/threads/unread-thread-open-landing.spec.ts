import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import {
  joinRoom,
  postReadReceipt,
  registerAgentAccount,
  sendRoomMessage,
  type MatrixSession,
} from '../helpers/matrix';
import { deferred, threadPath } from '../helpers/threadHistory';
import { onWebKitPage, WEBKIT_EXECUTABLE } from '../helpers/webkit';

// First useful frames and real receipt requests for bare thread links, on desktop and phone.
// The reader has already read the roots so the reply boundary is independent of the main timeline.
const PASSWORD = 'unread-thread-open-landing-password';
const RUN = Date.now().toString(36);
const SHOTS = process.env.THREAD_READ_RELOAD_SHOTS;
const THEME = process.env.THREAD_READ_RELOAD_THEME ?? 'light-theme';
const REPLIES = 12;
/** How far from the bottom a landed view may stay: subpixel rounding only. */
const LANDED_PX = 4;

test.use({
  viewport: { width: 1440, height: 900 },
  launchOptions: CHROMIUM_WITH_SCROLLBARS,
  serviceWorkers: 'block',
});

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

const toolTrace = (calls: number) => ({
  version: 2,
  events: [
    ['run_shell_command', 'command=ls -la /srv', 'total 12'],
    ['web_search', 'query=release notes', '6 results'],
    ['read_file', 'path=README.md', '120 lines'],
  ]
    .slice(0, calls)
    .map(([name, args, result]) => ({
      type: 'tool_call_completed',
      tool_name: name,
      args_preview: args,
      result_preview: result,
    })),
});

const aiRun = () => ({
  version: 1,
  run_id: `run-${Math.random().toString(36).slice(2)}`,
  session_id: `session-${Math.random().toString(36).slice(2)}`,
  status: 'completed',
  model: { config: 'default', display_name: 'Fast', id: 'fast-model', provider: 'openai' },
});

const inThread = (rootId: string, lastId: string) => ({
  rel_type: 'm.thread',
  event_id: rootId,
  is_falling_back: true,
  'm.in_reply_to': { event_id: lastId },
});

/** A thread of REPLIES replies, agent and people in turn; the newest mentions the reader. */
const seedThread = async (
  roomId: string,
  topic: string,
  [starter, colleague]: [MatrixSession, MatrixSession],
  agent: MatrixSession,
  reader: DisposableUser
): Promise<{ rootId: string; firstId: string; newestId: string }> => {
  const rootId = await sendRoomMessage(HOMESERVER, starter.accessToken, roomId, {
    msgtype: 'm.text',
    body: `${topic}. Can you take a look?`,
  });
  let last = rootId;
  let firstId = rootId;
  for (let index = 0; index < REPLIES; index += 1) {
    const newest = index === REPLIES - 1;
    let content: Record<string, unknown>;
    if (newest) {
      content = {
        msgtype: 'm.text',
        body: `${reader.username}: please confirm the ${topic.toLowerCase()} today.`,
        format: 'org.matrix.custom.html',
        formatted_body: `<a href="https://matrix.to/#/${reader.userId}">${
          reader.username
        }</a>: please confirm the ${topic.toLowerCase()} today.`,
        'm.mentions': { user_ids: [reader.userId] },
      };
    } else if (index % 2 === 0) {
      const calls = index % 4 === 0 ? 1 + (index % 3) : 0;
      content = {
        msgtype: 'm.text',
        body: `Reply ${
          index + 1
        } on "${topic}": checked the logs and the open tickets, noted the next step and who owns it.`,
        'io.mindroom.stream_status': 'completed',
        'io.mindroom.ai_run': aiRun(),
        ...(calls > 0 && { 'io.mindroom.tool_trace': toolTrace(calls) }),
        ...(index % 6 === 0 && {
          'io.mindroom.reasoning': {
            text: 'Checked the previous replies first. Then compared the numbers and picked the shortest answer.',
            duration_ms: 4200,
          },
        }),
      };
    } else {
      content = {
        msgtype: 'm.text',
        body: `Follow-up ${
          index + 1
        }: thanks, please also check the edge case where the job retries twice.`,
      };
    }
    let sender = agent;
    if (newest) sender = starter;
    else if (index % 2 === 1) sender = colleague;
    // eslint-disable-next-line no-await-in-loop
    last = await sendRoomMessage(HOMESERVER, sender.accessToken, roomId, {
      ...content,
      'm.relates_to': inThread(rootId, last),
    });
    if (!index) firstId = last;
  }
  return { rootId, firstId, newestId: last };
};

type Opening = {
  rootId: string;
  firstId: string;
  newestId: string;
  finishId?: string;
  lastParagraph?: string;
};
type Frame = {
  threadCount: number;
  gap: number;
  firstShown: boolean;
  newestShown: boolean;
  dividerTop: number | null;
  wholeAnswerLoaded: boolean;
};
type Receipt = { id: string; rootId?: string; status: number };
const TARGETS_KEY = 'e2e-opening-targets';

const recordFrames = (key: string) => {
  const json = localStorage.getItem(key);
  if (!json) return;
  const ids = JSON.parse(json) as Opening;
  const frames: Frame[] = [];
  let afterCount = -1;
  const readThreadFrame = (receiptId?: string): Frame | null => {
    const inner = document.querySelector<HTMLElement>('[data-thread-count]');
    let scroller = inner?.parentElement;
    while (scroller && !/^(auto|scroll)$/.test(getComputedStyle(scroller).overflowY))
      scroller = scroller.parentElement;
    if (
      !scroller ||
      !inner?.querySelector('[data-message-id]') ||
      getComputedStyle(inner).visibility === 'hidden'
    )
      return null;
    const rect = scroller.getBoundingClientRect();
    const padding = getComputedStyle(scroller);
    const top = rect.top + (Number.parseFloat(padding.scrollPaddingTop) || 0);
    const bottom = rect.bottom - (Number.parseFloat(padding.scrollPaddingBottom) || 0);
    const row = (id: string) => inner.querySelector(`[data-message-id="${id}"]`);
    const first = row(ids.firstId)?.getBoundingClientRect();
    const newest = row(
      !receiptId || receiptId === ids.finishId ? ids.newestId : receiptId
    )?.getBoundingClientRect();
    const divider = inner
      .querySelector('[role="separator"][aria-label="New Messages"]')
      ?.getBoundingClientRect();
    return {
      threadCount: Number(inner.getAttribute('data-thread-count')),
      gap: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
      firstShown: !!first && first.top >= top - 2 && first.top < bottom,
      newestShown: !!newest && newest.bottom <= bottom + 2 && newest.bottom > top,
      dividerTop: divider ? Math.round(divider.top - top) : null,
      wholeAnswerLoaded:
        !ids.lastParagraph || !!row(ids.firstId)?.textContent?.includes(ids.lastParagraph),
    };
  };
  const recordAfterArrival = () => {
    const before = readThreadFrame();
    if (!before) throw new Error('Missing the open thread before arrival');
    frames.length = 0;
    afterCount = before.threadCount;
    return afterCount;
  };
  Object.assign(window, { landingFrames: frames, readThreadFrame, recordAfterArrival });
  const sample = () => {
    const frame = readThreadFrame();
    if (frame && frame.threadCount > afterCount && frames.length < 1200) frames.push(frame);
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
};

const readFrames = (page: Page) =>
  page.evaluate(() => (Reflect.get(window, 'landingFrames') ?? []) as Frame[]);

const threadOpenLandings = async (page: Page, browserName: string) => {
  const reader = await registerDisposableUser(`utol_reader_${browserName}_${RUN}`, PASSWORD);
  const people: [DisposableUser, DisposableUser] = [
    await registerDisposableUser(`utol_dana_${browserName}_${RUN}`, PASSWORD),
    await registerDisposableUser(`utol_omar_${browserName}_${RUN}`, PASSWORD),
  ];
  const agent = await registerAgentAccount(HOMESERVER, 'writer');
  const roomName = `Engineering ops ${browserName} ${RUN}`;
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: roomName,
    invite: [...people.map((person) => person.userId), agent.userId],
  });
  for (let i = 0; i < 24; i += 1) {
    // Keep the busy sidebar from the original cold-link regression.
    // eslint-disable-next-line no-await-in-loop
    await createRoom(HOMESERVER, reader.accessToken, { name: `Workspace ${i + 1}` });
  }
  await Promise.all(
    [...people, agent].map((member) => joinRoom(HOMESERVER, member.accessToken, roomId))
  );
  const send = (sender: MatrixSession, content: Record<string, unknown>) =>
    sendRoomMessage(HOMESERVER, sender.accessToken, roomId, { msgtype: 'm.text', ...content });
  const backlog = await seedThread(roomId, 'Release checklist', people, agent, reader);
  const shortRoot = await send(reader, { body: 'Quick confirmation' });
  const shortId = await send(people[0], {
    body: 'The checklist is signed.',
    'm.relates_to': inThread(shortRoot, shortRoot),
  });
  const tallRoot = await send(reader, { body: 'Walk me through the verification' });
  const answer = await send(agent, {
    body: 'Checking the evidence.',
    'io.mindroom.stream_status': 'streaming',
    'm.relates_to': inThread(tallRoot, tallRoot),
  });
  const firstParagraph = 'First, inspect the entry for the release candidate.';
  const lastParagraph = 'Finally, record the decision in the handoff.';
  const paragraphs = [
    firstParagraph,
    ...Array.from(
      { length: 52 },
      (_, i) =>
        `Step ${i + 1}. Compare this result against the independent record before moving on.`
    ),
    lastParagraph,
  ];
  const fullAnswer = {
    body: paragraphs.join('\n\n'),
    format: 'org.matrix.custom.html',
    formatted_body: paragraphs.map((text) => `<p>${text}</p>`).join(''),
    msgtype: 'm.text',
    'io.mindroom.stream_status': 'completed',
  };
  const bytes = Buffer.from(JSON.stringify(fullAnswer));
  const upload = await fetch(`${HOMESERVER}/_matrix/media/v3/upload?filename=verification.json`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${agent.accessToken}`, 'Content-Type': 'application/json' },
    body: bytes,
  });
  expect(upload.ok).toBe(true);
  const { content_uri: url } = (await upload.json()) as { content_uri: string };
  const preview = {
    msgtype: 'm.file',
    body: firstParagraph,
    filename: 'verification.json',
    info: { mimetype: 'application/json', size: bytes.length },
    url,
    'io.mindroom.stream_status': 'completed',
    'io.mindroom.long_text': {
      version: 2,
      encoding: 'matrix_event_content_json',
      original_event_size: bytes.length,
      preview_size: firstParagraph.length,
      is_complete_content: true,
    },
  };
  const finishId = await send(agent, {
    ...preview,
    'm.new_content': preview,
    'm.relates_to': { rel_type: 'm.replace', event_id: answer },
  });
  const tall = { rootId: tallRoot, firstId: answer, newestId: answer, finishId, lastParagraph };
  const short = { rootId: shortRoot, firstId: shortId, newestId: shortId };
  // Use a real main-scoped receipt, which must not read any replies.
  await postReadReceipt(HOMESERVER, reader.accessToken, roomId, tallRoot, 'main');

  const { promise: sidecar, resolve: releaseSidecar } = deferred<void>();
  let sidecarRequested = false;
  await page.route(
    (requestUrl) => requestUrl.pathname.endsWith(`/download/${url.slice(6)}`),
    async (route) => {
      sidecarRequested = true;
      await sidecar;
      await route.continue();
    }
  );
  await page.addInitScript(recordFrames, TARGETS_KEY);
  await page.addInitScript((themeId) => {
    localStorage.setItem('settings', JSON.stringify({ useSystemTheme: false, themeId }));
  }, THEME);
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await expect(page.getByRole('link', { name: roomName }).first()).toBeVisible({ timeout: 60_000 });

  const receipts: Receipt[] = [];
  page.on('response', (response) => {
    const request = response.request();
    const target = /\/receipt\/[^/]+\/([^/?]+)/.exec(request.url())?.[1];
    if (!target || request.method() !== 'POST') return;
    const { thread_id: rootId } = (request.postDataJSON() ?? {}) as { thread_id?: string };
    receipts.push({
      id: decodeURIComponent(target),
      ...(rootId && { rootId }),
      status: response.status(),
    });
  });
  // The browser's fetch probe samples geometry at dispatch, not after the server responds.
  await page.addInitScript(() => {
    const sendRequest = window.fetch.bind(window);
    const dispatched: Array<{ id: string; view: Frame | null }> = [];
    Object.assign(window, { dispatched });
    window.fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const target = /\/receipt\/[^/]+\/([^/?]+)/.exec(url)?.[1];
      const read = Reflect.get(window, 'readThreadFrame') as
        ((receiptId: string) => Frame | null) | undefined;
      if (target) {
        const id = decodeURIComponent(target);
        dispatched.push({ id, view: read?.(id) ?? null });
      }
      return sendRequest(input, init);
    };
  });
  const forThread = (thread: Opening) =>
    receipts.filter((receipt) => receipt.rootId === thread.rootId);
  const open = async (thread: Opening) => {
    await page.evaluate(({ key, thread }) => localStorage.setItem(key, JSON.stringify(thread)), {
      key: TARGETS_KEY,
      thread,
    });
    await page.goto(threadPath(roomId, thread.rootId));
  };
  const frames = async (label: string) => {
    await expect
      .poll(async () => (await readFrames(page)).length, { timeout: 20_000 })
      .toBeGreaterThan(8);
    const data = await readFrames(page);
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      writeFileSync(`${SHOTS}/landing-${browserName}-${label}.json`, JSON.stringify(data));
      await page.screenshot({ path: `${SHOTS}/unread-thread-open-${browserName}-${label}.png` });
    }
    await test.info().attach(`landing-${label}.json`, {
      body: JSON.stringify(data),
      contentType: 'application/json',
    });
    return data;
  };
  const checkStart = async (label: string) => {
    await expect
      .poll(async () => (await readFrames(page)).some((f) => f.wholeAnswerLoaded))
      .toBe(true);
    const data = await frames(label);
    const whole = data.filter((frame) => frame.wholeAnswerLoaded);
    expect(whole[0]).toMatchObject({ firstShown: true, newestShown: false });
    for (const frame of data) {
      if (frame.wholeAnswerLoaded) expect(frame.gap).toBeGreaterThan(LANDED_PX);
      expect(frame.firstShown).toBe(true);
      expect(frame.dividerTop).not.toBeNull();
      expect(frame.dividerTop).toBeGreaterThanOrEqual(-2);
      if (frame.wholeAnswerLoaded) expect(frame.dividerTop).toBeLessThan(96);
    }
    return data;
  };
  const waitForEndReceipt = async (thread: Opening) => {
    const id = thread.finishId ?? thread.newestId;
    await expect.poll(() => forThread(thread).map((r) => [r.id, r.status])).toEqual([[id, 200]]);
    const dispatches = await page.evaluate(
      () => Reflect.get(window, 'dispatched') as Array<{ id: string; view: Frame | null }>
    );
    expect(dispatches.filter((r) => r.id === id)).toMatchObject([
      { view: { newestShown: true, wholeAnswerLoaded: true } },
    ]);
  };
  const scroller = page
    .locator('[data-thread-header-scroller]')
    .filter({ has: page.locator('[data-thread-count]') });
  const phone = browserName === 'phone' || browserName === 'chromium-phone';
  // Playwright's wheel API rejects mobile WebKit. Pair phone scroll movement with touch input.
  const touchScroll = (distance: number | 'end') =>
    scroller.evaluate((node, distance) => {
      const box = node.getBoundingClientRect();
      const startY = box.top + box.height * 0.7;
      const endY = box.top + box.height * 0.3;
      const touch = (type: string, clientY: number) => {
        const finger = { identifier: 0, target: node, clientX: box.left + box.width / 2, clientY };
        const touches = type === 'touchend' ? [] : [finger];
        node.dispatchEvent(
          Object.assign(new Event(type, { bubbles: true }), {
            touches,
            targetTouches: touches,
            changedTouches: [finger],
          })
        );
      };
      touch('touchstart', startY);
      touch('touchmove', endY);
      node.scrollBy({ top: distance === 'end' ? node.scrollHeight : distance });
      touch('touchend', endY);
    }, distance);

  await test.step('a backlog lands on the first unread, without reading the mention at the end', async () => {
    await open(backlog);
    await checkStart('backlog');
    // Arm before sending so the first frame that includes the arrival is sampled, too.
    const previousCount = await page.evaluate(() =>
      (Reflect.get(window, 'recordAfterArrival') as () => number)()
    );
    const newestId = await send(people[1], {
      body: 'One more note arrived while you were reading.',
      'm.relates_to': inThread(backlog.rootId, backlog.newestId),
    });
    const postArrivalFrames = await checkStart('backlog-new-arrival');
    expect(Math.min(...postArrivalFrames.map((frame) => frame.threadCount))).toBeGreaterThan(
      previousCount
    );
    expect(forThread(backlog)).toEqual([]);
    await page.getByRole('button', { name: 'Jump to Latest', exact: true }).click();
    await waitForEndReceipt({ ...backlog, newestId });
  });
  await test.step('a finished long answer stays unread on reopen until its end is reached', async () => {
    try {
      await open(tall);
      await expect.poll(() => sidecarRequested).toBe(true);
      const answerRow = page.locator(`[data-message-id="${answer}"]`);
      await expect(answerRow).toContainText(firstParagraph);
      await expect(answerRow).toBeVisible();
      expect(forThread(tall)).toEqual([]);
    } finally {
      releaseSidecar();
    }
    await expect(page.getByText(firstParagraph, { exact: true })).toBeInViewport();
    await expect(page.getByText(lastParagraph, { exact: true })).toBeAttached();
    await checkStart('long-answer');
    expect(forThread(tall)).toEqual([]);
    await page.reload();
    await checkStart('long-answer-reopen');
    expect(forThread(tall)).toEqual([]);
    const position = () => scroller.evaluate((node) => node.scrollTop);
    const start = await position();
    if (phone) await touchScroll(450);
    else {
      const view = await scroller.boundingBox();
      if (!view) throw new Error('Missing thread scroller');
      await page.mouse.move(view.x + view.width / 2, view.y + view.height / 2);
      await page.mouse.wheel(0, 450);
    }
    await expect.poll(position).toBeGreaterThan(start + 200);
    await expect(page.getByText(lastParagraph, { exact: true })).not.toBeInViewport();
    expect(forThread(tall)).toEqual([]);
    if (phone) await touchScroll('end');
    else {
      await scroller.hover();
      await page.mouse.wheel(0, 10_000);
      await expect
        .poll(() =>
          scroller.evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop)
        )
        .toBeLessThanOrEqual(2);
    }
    await expect(page.getByText(lastParagraph, { exact: true })).toBeInViewport();
    await waitForEndReceipt(tall);
  });
  await test.step('a short unread fits with the divider, and a caught-up reload shows Latest', async () => {
    await open(short);
    for (const frame of await frames('short')) {
      expect(frame).toMatchObject({ firstShown: true, newestShown: true });
      expect(frame.dividerTop).not.toBeNull();
      expect(frame.gap).toBeLessThanOrEqual(LANDED_PX);
    }
    await waitForEndReceipt(short);
    await page.reload();
    for (const frame of await frames('caught-up')) {
      expect(frame).toMatchObject({ newestShown: true, dividerTop: null });
      expect(frame.gap).toBeLessThanOrEqual(LANDED_PX);
    }
    expect(forThread(short)).toHaveLength(1);
  });
};

test('a bare thread link places the unread boundary before acknowledging replies (Chromium)', async ({
  page,
  browserName,
}) => {
  test.setTimeout(300_000);
  await threadOpenLandings(page, browserName);
});

test('a bare thread link places the unread boundary before acknowledging replies (WebKit)', async ({
  baseURL,
}) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  test.setTimeout(300_000);
  await onWebKitPage({ viewport: { width: 1440, height: 900 }, baseURL }, (page) =>
    threadOpenLandings(page, 'webkit')
  );
});

test('a bare thread link places the unread boundary before acknowledging replies (phone, WebKit)', async ({
  baseURL,
}) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  test.setTimeout(300_000);
  await onWebKitPage(
    { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, baseURL },
    (page) => threadOpenLandings(page, 'phone')
  );
});

test('a bare thread link places the unread boundary before acknowledging replies (phone, Chromium)', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(300_000);
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    serviceWorkers: 'block',
    baseURL,
  });
  try {
    await threadOpenLandings(await context.newPage(), 'chromium-phone');
  } finally {
    await context.close();
  }
});
