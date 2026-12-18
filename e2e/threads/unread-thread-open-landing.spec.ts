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
  threadRelation,
  type MatrixSession,
} from '../helpers/matrix';
import { readJoinedRoomFromSavedSync } from '../helpers/storage';
import * as threadHistory from '../helpers/threadHistory';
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
  screenshot: 'off',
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
      ...threadRelation(rootId, last),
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
  firstMounted: boolean;
  firstShown: boolean;
  newestShown: boolean;
  dividerTop: number | null;
  wholeAnswerLoaded: boolean;
};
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
      firstMounted: !!first,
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
  // Sample the geometry at dispatch, not after the server responds.
  const dispatched: Array<{ id: string; view: Frame | null }> = [];
  Object.assign(window, { landingFrames: frames, dispatched, recordAfterArrival });
  const sendRequest = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const target = /\/receipt\/[^/]+\/([^/?]+)/.exec(url)?.[1];
    if (target) {
      const id = decodeURIComponent(target);
      dispatched.push({ id, view: readThreadFrame(id) });
    }
    return sendRequest(input, init);
  };
  const sample = () => {
    const frame = readThreadFrame();
    if (frame && frame.threadCount > afterCount && frames.length < 1200) frames.push(frame);
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
};

const readFrames = (page: Page) =>
  page.evaluate(() => (Reflect.get(window, 'landingFrames') ?? []) as Frame[]);

const firstParagraph = 'First, inspect the entry for the release candidate.';
const lastParagraph = 'Finally, record the decision in the handoff.';
const paragraphs = [
  firstParagraph,
  ...Array.from(
    { length: 52 },
    (_, i) => `Step ${i + 1}. Compare this result against the independent record before moving on.`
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

const seedSidecar = async (room: string, reader: MatrixSession, agent: MatrixSession) => {
  const send = (sender: MatrixSession, content: Record<string, unknown>) =>
    sendRoomMessage(HOMESERVER, sender.accessToken, room, { msgtype: 'm.text', ...content });
  const tallRoot = await send(reader, { body: 'Walk me through the verification' });
  const answer = await send(agent, {
    body: 'Checking the evidence.',
    'io.mindroom.stream_status': 'streaming',
    ...threadRelation(tallRoot),
  });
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
  return {
    tall: { rootId: tallRoot, firstId: answer, newestId: answer, finishId, lastParagraph },
    url,
  };
};

const holdSidecar = async (page: Page, url: string) => {
  const { promise: sidecar, resolve: releaseSidecar } = threadHistory.deferred<void>();
  let sidecarRequested = false;
  await page.route(
    (requestUrl) => requestUrl.pathname.endsWith(`/download/${url.slice(6)}`),
    async (route) => {
      sidecarRequested = true;
      await sidecar;
      await route.continue();
    }
  );
  return { requested: () => sidecarRequested, release: releaseSidecar };
};

const openThread = async (page: Page, room: string, thread: Opening) => {
  await page.evaluate(({ key, thread }) => localStorage.setItem(key, JSON.stringify(thread)), {
    key: TARGETS_KEY,
    thread,
  });
  await page.goto(threadHistory.threadPath(room, thread.rootId));
};

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const recoverFinish = async (page: Page, wasRead: boolean, returnToEdge: boolean) => {
  const reader = await registerDisposableUser(
    `repair_reader_${RUN}_${wasRead}_${returnToEdge}`,
    PASSWORD
  );
  const agent = await registerAgentAccount(HOMESERVER, 'reviewer');
  const name = `Answer recovery ${RUN} ${wasRead} ${returnToEdge}`;
  const room = await createRoom(HOMESERVER, reader.accessToken, { name, invite: [agent.userId] });
  await joinRoom(HOMESERVER, agent.accessToken, room);
  const root = await sendRoomMessage(HOMESERVER, reader.accessToken, room, {
    msgtype: 'm.text',
    body: 'Explain the review process',
  });
  if (returnToEdge) {
    for (let i = 0; i < 16; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await sendRoomMessage(HOMESERVER, reader.accessToken, room, {
        msgtype: 'm.text',
        body: `Earlier step ${i}\n\nCheck the record and confirm the date.`,
        ...threadRelation(root),
      });
    }
  }
  const reply = await sendRoomMessage(HOMESERVER, agent.accessToken, room, {
    msgtype: 'm.text',
    body: 'Thinking…',
    'io.mindroom.stream_status': 'streaming',
    ...threadRelation(root),
  });
  await postReadReceipt(HOMESERVER, reader.accessToken, room, root, 'main');
  if (wasRead) await postReadReceipt(HOMESERVER, reader.accessToken, room, reply, root);
  const finish = await sendRoomMessage(HOMESERVER, agent.accessToken, room, {
    ...fullAnswer,
    'm.new_content': fullAnswer,
    'm.relates_to': { rel_type: 'm.replace', event_id: reply },
  });

  const hide = threadHistory.withholdEvents(new Set([finish]));
  await page.route(threadHistory.withheldEventPaths, hide);
  const held = threadHistory.deferred<void>();
  let backfillReady = false;
  await page.route(/\/(event|relations)\//, async (route) => {
    const url = new URL(route.request().url());
    const path = decodeURIComponent(url.pathname);
    if (path.endsWith(`/event/${finish}`)) return route.fulfill({ status: 404, json: {} });
    if (!path.includes(`/relations/${reply}/m.replace`) || url.searchParams.get('limit') !== '100')
      return hide(route);
    const response = await route.fetch();
    backfillReady = (await response.text()).includes(finish);
    await held.promise;
    await route.fulfill({ response });
  });
  const { dispatched, acknowledged } = threadHistory.trackReads(page)(root);
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await expect(page.getByRole('link', { name }).first()).toBeVisible();
  await page.goto(threadHistory.threadPath(room, root));
  const box = threadHistory.scrollBox(page);
  const placeholder = box.locator(`[data-message-id="${reply}"]`);
  await expect.poll(() => backfillReady).toBe(true);
  await expect(placeholder).toContainText('Thinking…');
  await expect(placeholder).toBeVisible();
  // Keep the relations response held beyond the opening budget, even on a fast machine.
  const visibleSince = await page.evaluate(() => performance.now());
  await expect
    .poll(() => page.evaluate(() => performance.now()))
    .toBeGreaterThan(visibleSince + 1500);
  if (returnToEdge) {
    await threadHistory.pointAtScroller(page);
    await page.mouse.wheel(0, -450);
    await expect.poll(() => threadHistory.gapBelow(page)).toBeGreaterThan(200);
    await page.mouse.wheel(0, 1000);
    await expect.poll(() => threadHistory.gapBelow(page)).toBeLessThanOrEqual(2);
  }
  const initialReads = wasRead ? [] : [reply];
  await expect.poll(() => acknowledged).toEqual(initialReads);
  held.resolve();
  if (returnToEdge) {
    await expect(box.getByText(lastParagraph)).toBeInViewport();
    await expect.poll(() => acknowledged).toEqual([...initialReads, finish]);
    return;
  }
  await expect(box.getByText(lastParagraph)).toBeAttached();
  await expect(page.getByRole('button', { name: 'Jump to Latest', exact: true })).toBeVisible();
  await threadHistory.settlePaint(page);
  await expect(box.getByText(firstParagraph)).toBeInViewport();
  await expect(box.getByText(lastParagraph)).not.toBeInViewport();
  expect(dispatched).toEqual(initialReads);
  await threadHistory.pointAtScroller(page);
  await page.mouse.wheel(0, 450);
  await expect(box.getByText(firstParagraph)).not.toBeInViewport();
  expect(dispatched).toEqual(initialReads);
  await page
    .getByTestId('thread-column')
    .getByRole('button', { name: 'Thread options', exact: true })
    .click();
  await page.getByRole('menuitem', { name: 'Keep on the side', exact: true }).click();
  const side = page.getByTestId('second-thread-panel');
  const sideBox = side.locator('[data-thread-header-scroller]');
  await expect(sideBox.getByText(lastParagraph)).toBeAttached();
  await expect(sideBox.getByText(lastParagraph)).not.toBeInViewport();
  await threadHistory.settlePaint(page);
  expect(dispatched).toEqual(initialReads);
  await side.getByRole('button', { name: 'Jump to Latest', exact: true }).click();
  await expect(sideBox.getByText(lastParagraph)).toBeInViewport();
  await expect.poll(() => acknowledged).toEqual([...initialReads, finish]);
};

for (const wasRead of [true, false]) {
  const placeholder = wasRead ? 'read' : 'unread';
  test(`recovery keeps the start of the answer at an automatically opened ${placeholder} placeholder`, async ({
    page,
  }) => recoverFinish(page, wasRead, false));

  test(`recovery follows Latest after a reader returns past a ${placeholder} placeholder`, async ({
    page,
  }) => recoverFinish(page, wasRead, true));
}

test('a caught-up thread follows Latest when a held answer expands', async ({ page }) => {
  const reader = await registerDisposableUser(`caught_up_sidecar_${RUN}`, PASSWORD);
  const agent = await registerAgentAccount(HOMESERVER, 'writer');
  const name = `Answer already read ${RUN}`;
  const room = await createRoom(HOMESERVER, reader.accessToken, { name, invite: [agent.userId] });
  await joinRoom(HOMESERVER, agent.accessToken, room);
  const { tall, url } = await seedSidecar(room, reader, agent);
  await postReadReceipt(HOMESERVER, reader.accessToken, room, tall.rootId, 'main');
  await postReadReceipt(HOMESERVER, reader.accessToken, room, tall.finishId, tall.rootId);
  const sidecar = await holdSidecar(page, url);
  const reads = threadHistory.trackReads(page);
  const box = threadHistory.scrollBox(page);
  const last = box.getByText(lastParagraph, { exact: true });
  const jump = page.getByRole('button', { name: 'Jump to Latest', exact: true });
  const divider = page.getByRole('separator', { name: 'New Messages' });
  await page.addInitScript(recordFrames, TARGETS_KEY);
  try {
    await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
    await expect(page.getByRole('link', { name }).first()).toBeVisible();
    await page.bringToFront();
    await openThread(page, room, tall);
    await expect.poll(sidecar.requested).toBe(true);
    await expect(box.getByText(firstParagraph, { exact: true })).toBeInViewport();
    await expect
      .poll(async () => (await readFrames(page)).at(-1))
      .toMatchObject({
        firstShown: true,
        newestShown: true,
        wholeAnswerLoaded: false,
        dividerTop: null,
      });
    await expect(jump).toHaveCount(0);
  } finally {
    sidecar.release();
  }
  await expect(last).toBeInViewport({ ratio: 0.9 });
  await expect.poll(() => threadHistory.gapBelow(page, box)).toBeLessThanOrEqual(LANDED_PX);
  await expect(jump).toHaveCount(0);
  await expect(divider).toHaveCount(0);
  expect(reads(tall.rootId).dispatched).toEqual([]);
  expect(reads('main').dispatched).toEqual([]);
});

const threadOpenLandings = async (page: Page, browserName: string, holdSync = false) => {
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
    ...threadRelation(shortRoot),
  });
  const { tall, url } = await seedSidecar(roomId, reader, agent);
  const short = { rootId: shortRoot, firstId: shortId, newestId: shortId };
  // Use a real main-scoped receipt, which must not read any replies.
  await postReadReceipt(HOMESERVER, reader.accessToken, roomId, tall.rootId, 'main');
  const terminalId = holdSync
    ? await send(people[0], { body: 'End of room for Mark as Read' })
    : undefined;
  const sidecar = await holdSidecar(page, url);
  await page.addInitScript(recordFrames, TARGETS_KEY);
  await page.addInitScript(() => {
    if (!localStorage.getItem('e2e-unfocused-opening')) return;
    const realHasFocus = document.hasFocus.bind(document);
    document.hasFocus = () => !localStorage.getItem('e2e-unfocused-opening') && realHasFocus();
  });
  await page.addInitScript((themeId) => {
    localStorage.setItem('settings', JSON.stringify({ useSystemTheme: false, themeId }));
  }, THEME);
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await expect(page.getByRole('link', { name: roomName }).first()).toBeVisible({ timeout: 60_000 });

  const receipts = threadHistory.trackReads(page);
  const open = (thread: Opening) => openThread(page, roomId, thread);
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
  if (terminalId) {
    await expect.poll(() => readJoinedRoomFromSavedSync(page, roomId)).toBeDefined();
    const sync = threadHistory.deferred<void>();
    let incremental = 0;
    await page.route(/\/_matrix\/client\/.*\/sync(?:\?|$)/, async (route) => {
      if (new URL(route.request().url()).searchParams.has('since')) incremental += 1;
      await sync.promise;
      await route.continue().catch(() => undefined);
    });
    const read = receipts(backlog.rootId);
    let failReceipt = true;
    await page.route(/\/receipt\//, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const { thread_id: scope } = route.request().postDataJSON() as { thread_id?: string };
      if (scope === backlog.rootId && failReceipt) {
        await route.fulfill({
          status: 403,
          headers: { 'access-control-allow-origin': '*' },
          json: { errcode: 'M_FORBIDDEN' },
        });
      } else await route.continue();
    });
    try {
      await page.bringToFront();
      await open(backlog);
      await expect.poll(() => incremental).toBeGreaterThan(0);
      await checkStart('held-sync');
      expect(await page.evaluate(() => document.hasFocus())).toBe(true);
      await expect.poll(() => read.dispatched).toEqual([backlog.newestId]);
      await expect.poll(() => read.responses).toEqual([[backlog.newestId, 403]]);
      await page.evaluate(() => localStorage.setItem('e2e-unfocused-opening', 'true'));
      await page.reload();
      await checkStart('failed-receipt-reload');
      expect(read.dispatched).toEqual([backlog.newestId]);
      await page.evaluate(() => localStorage.removeItem('e2e-unfocused-opening'));
      await page.reload();
      await checkStart('second-rejected-opening');
      await expect
        .poll(() => read.responses)
        .toEqual([
          [backlog.newestId, 403],
          [backlog.newestId, 403],
        ]);
      failReceipt = false;
      await page.getByRole('button', { name: 'Jump to Latest', exact: true }).click();
      await expect.poll(() => read.acknowledged).toEqual([backlog.newestId]);
      // Wait for the browser to consume the successful response, not for saved sync to flush.
      await threadHistory.settlePaint(page);
      await page.reload();
      for (const frame of await frames('stale-sync-after-jump')) {
        expect(frame).toMatchObject({ newestShown: true, dividerTop: null });
      }
      expect(read.dispatched).toEqual(Array<string>(3).fill(backlog.newestId));
      await test.step('an accepted room read covers a different thread before sync', async () => {
        const response = page.waitForResponse((response) => {
          const path = decodeURIComponent(new URL(response.url()).pathname);
          const request = response.request();
          return (
            request.method() === 'POST' &&
            path.includes(`/rooms/${roomId}/receipt/`) &&
            path.endsWith(`/${terminalId}`) &&
            (request.postDataJSON() as { thread_id?: string }).thread_id === undefined
          );
        });
        await page.getByRole('link', { name: roomName }).first().click({ button: 'right' });
        await page.getByRole('menuitem', { name: 'Mark as Read', exact: true }).click();
        const accepted = await response;
        expect(accepted.ok()).toBe(true);
        await accepted.finished();
        await threadHistory.settlePaint(page);
        await open(short);
        for (const frame of await frames('stale-sync-after-room-read')) {
          expect(frame).toMatchObject({ newestShown: true, dividerTop: null });
        }
        expect(receipts(short.rootId).dispatched).toEqual([]);
      });
    } finally {
      sync.resolve();
    }
    return;
  }
  if (browserName === 'chromium') {
    await test.step('focus regained halfway through an opening does not acknowledge it', async () => {
      await page.evaluate(() => localStorage.setItem('e2e-unfocused-opening', 'true'));
      await open(backlog);
      await checkStart('unfocused');
      await page.evaluate(() => {
        localStorage.removeItem('e2e-unfocused-opening');
        window.dispatchEvent(new FocusEvent('focus'));
      });
      await threadHistory.settlePaint(page);
      expect(receipts(backlog.rootId).dispatched).toEqual([]);
    });
  }
  await test.step('a backlog lands on first unread and acknowledges only the opening snapshot', async () => {
    await open(backlog);
    await checkStart('backlog');
    const reads = receipts(backlog.rootId);
    await expect.poll(() => reads.responses).toEqual([[backlog.newestId, 200]]);
    const dispatches = await page.evaluate(
      () => Reflect.get(window, 'dispatched') as Array<{ id: string; view: Frame | null }>
    );
    expect(dispatches.filter(({ id }) => id === backlog.newestId)).toMatchObject([
      { view: { firstShown: true, newestShown: false, dividerTop: expect.any(Number) } },
    ]);
    // Arm before sending so the first frame that includes the arrival is sampled, too.
    const previousCount = await page.evaluate(() =>
      (Reflect.get(window, 'recordAfterArrival') as () => number)()
    );
    const newestId = await send(people[1], {
      body: 'One more note arrived while you were reading.',
      ...threadRelation(backlog.rootId, backlog.newestId),
    });
    const postArrivalFrames = await checkStart('backlog-new-arrival');
    expect(Math.min(...postArrivalFrames.map((frame) => frame.threadCount))).toBeGreaterThan(
      previousCount
    );
    expect(reads.dispatched).toEqual([backlog.newestId]);
    await page.getByRole('button', { name: 'Jump to Latest', exact: true }).click();
    await expect
      .poll(() => reads.responses)
      .toEqual([
        [backlog.newestId, 200],
        [newestId, 200],
      ]);
    await open({ ...backlog, newestId });
    for (const frame of await frames('backlog-reopen')) {
      expect(frame).toMatchObject({ newestShown: true, dividerTop: null });
    }
    expect(reads.dispatched).toEqual([backlog.newestId, newestId]);
  });
  if (browserName === 'chromium') {
    await test.step('a permalink does not acknowledge the tail, and Jump replaces it with Latest', async () => {
      const newestId = await send(people[0], {
        body: 'A later update for the release checklist.',
        ...threadRelation(backlog.rootId),
      });
      const scope = receipts(backlog.rootId);
      const previous = scope.dispatched.slice();
      await page.goto(threadHistory.threadPath(roomId, backlog.rootId, backlog.firstId));
      const row = (id: string) => page.locator(`[data-message-id="${id}"]`);
      await expect(row(backlog.firstId)).toBeInViewport();
      expect(scope.dispatched).toEqual(previous);
      await page.getByRole('button', { name: 'Jump to Latest', exact: true }).click();
      await expect(page).toHaveURL(
        (url) => !decodeURIComponent(url.pathname).includes(backlog.firstId)
      );
      await expect(row(newestId)).toBeInViewport();
      await expect.poll(() => scope.acknowledged).toContain(newestId);
      await expect(page.getByRole('separator', { name: 'New Messages' })).toHaveCount(0);
      expect(scope.dispatched).toEqual([...previous, newestId]);
    });
  }
  await test.step('a finished long answer opens at its start, even if the sidecar loads later', async () => {
    try {
      await open(tall);
      await expect.poll(sidecar.requested).toBe(true);
      await expect(page.getByText(firstParagraph, { exact: true })).toBeInViewport();
      await expect
        .poll(async () => (await readFrames(page)).some((frame) => frame.firstMounted))
        .toBe(true);
      expect((await readFrames(page)).find((frame) => frame.firstMounted)).toMatchObject({
        firstShown: true,
        wholeAnswerLoaded: false,
        dividerTop: expect.any(Number),
      });
      await expect.poll(() => receipts(tall.rootId).responses).toEqual([[tall.finishId, 200]]);
    } finally {
      sidecar.release();
    }
    await expect(page.getByText(lastParagraph, { exact: true })).toBeAttached();
    await expect(page.getByText(firstParagraph, { exact: true })).toBeInViewport();
    await expect(page.getByText(lastParagraph, { exact: true })).not.toBeInViewport();
    await expect(page.getByRole('separator', { name: 'New Messages' })).toBeInViewport();
    const answerFrames = await frames('held-sidecar');
    expect(answerFrames.find((frame) => frame.wholeAnswerLoaded)).toMatchObject({
      firstShown: true,
      newestShown: false,
      dividerTop: expect.any(Number),
    });
    expect(receipts(tall.rootId).dispatched).toEqual([tall.finishId]);
  });
  await test.step('a short unread fits with the divider, and a caught-up reload shows Latest', async () => {
    await open(short);
    for (const frame of await frames('short')) {
      expect(frame).toMatchObject({ firstShown: true, newestShown: true });
      expect(frame.dividerTop).not.toBeNull();
      expect(frame.gap).toBeLessThanOrEqual(LANDED_PX);
    }
    await expect.poll(() => receipts(short.rootId).responses).toEqual([[shortId, 200]]);
    await page.reload();
    await expect.poll(async () => (await readFrames(page)).at(-1)?.dividerTop).toBeNull();
    const caughtUp = await frames('caught-up');
    expect(caughtUp.at(-1)?.dividerTop).toBeNull();
    for (const frame of caughtUp) {
      expect(frame.newestShown).toBe(true);
      expect(frame.gap).toBeLessThanOrEqual(LANDED_PX);
    }
    expect(receipts(short.rootId).dispatched).toEqual([shortId]);
  });
};

const title = 'a bare thread link opens at first unread and acknowledges the opening snapshot';
const mobile = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };

test(`${title} (Chromium)`, async ({ page, browserName }) => {
  test.setTimeout(300_000);
  await threadOpenLandings(page, browserName);
});

for (const phone of [false, true]) {
  test(`${title} (${phone ? 'phone, ' : ''}WebKit)`, async ({ baseURL }) => {
    test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
    test.setTimeout(300_000);
    const options = phone ? mobile : { viewport: { width: 1440, height: 900 } };
    await onWebKitPage({ ...options, baseURL }, (page) =>
      threadOpenLandings(page, phone ? 'phone' : 'webkit')
    );
  });
}

test(`${title} (phone, Chromium)`, async ({ browser, baseURL }) => {
  test.setTimeout(300_000);
  const context = await browser.newContext({ ...mobile, serviceWorkers: 'block', baseURL });
  try {
    await threadOpenLandings(await context.newPage(), 'chromium-phone');
  } finally {
    await context.close();
  }
});

test('a held incremental sync cannot choose a bare thread landing', async ({ page }) => {
  test.setTimeout(120_000);
  await threadOpenLandings(page, 'held-sync', true);
});
