import { mkdirSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import {
  expect,
  test,
  type Browser,
  type BrowserContextOptions,
  type Locator,
  type Page,
} from '@playwright/test';
import type { Virtualizer } from '@tanstack/react-virtual';
import {
  runId,
  workflowContent,
} from '../../src/app/messages/workflow-run/workflowRunEvents.test-utils';
import { loginWithPassword } from '../helpers/auth';
import {
  createPrivateRoom,
  joinRoom,
  matrixFetch,
  postReadReceipt,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
  type MatrixSession,
} from '../helpers/matrix';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  CHROMIUM_WITH_SCROLLBARS,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import { scrollBox, trackReads } from '../helpers/threadHistory';

// A person asks in a thread; the agent posts five progress messages and then its answer. That
// finished turn folds its five messages behind a break ("5 earlier messages"), which shows them
// on a click and folds them again from "Hide 5 messages". The person asks again, and the agent's
// second turn still streams: it shows every message and no break. A run's reply answers its turn
// though the run posted a caption and two images after it: they stay in view under the reply.
// A card the reader opens never folds, and a wake-up from outside the thread (a comment on a
// document, relayed for the person) starts its own turn: the turn before it keeps its reply.
// Set TURN_FOLD_SHOTS=<directory> to save each state.
const PASSWORD = 'turn-fold-break-spec-password';
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const SHOTS = process.env.TURN_FOLD_SHOTS;

const QUESTION = 'Can you check why the nightly export job got slower this week?';
const PROGRESS = [
  'Looking at the export job logs from the last seven nights.',
  'The run time went from 12 to 41 minutes on Tuesday.',
  'Tuesday is when the archive table passed two million rows.',
  'The export query scans the whole archive table: it has no index on the date column.',
  'Trying the query with a date index on a copy of the table.',
];
const ANSWER =
  'Found it: the export scans the whole archive table. With an index on its date column the job ' +
  'takes 11 minutes again. Want me to add the index in a migration?';
const FOLLOW_UP = 'Yes, add the index, and check the other nightly jobs too.';
const WORKING = [
  'Writing the migration for the date index.',
  'The migration runs in 3 seconds on the copy.',
  'Now checking the other nightly jobs',
];

const REQUEST = 'Can you write up a summary of the change?';
const DRAFT = 'First draft of the summary';
const NOTE = 'Checking the draft against the diff.';
const SUMMARY = 'Final summary of the change';
const CAPTION = 'Before and after:';
// A run's finished reply carries its metadata, as getAiRunInfo reads it; what the run posts as it
// works (a caption, an upload) carries neither.
const AI_RUN = {
  'io.mindroom.stream_status': 'completed',
  'io.mindroom.ai_run': {
    version: 1,
    status: 'completed',
    usage: { input_tokens: 1200, output_tokens: 80 },
  },
};
// A 1x1 PNG; its event's `info` says 120x80 so the row keeps a visible size.
const PICTURE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

type Seed = {
  reader: DisposableUser;
  roomId: string;
  rootId: string;
  progressIds: string[];
  answerId: string;
  workingIds: string[];
};

const setDisplayName = (session: MatrixSession, displayName: string) =>
  matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(session.userId)}/displayname`, {
    method: 'PUT',
    accessToken: session.accessToken,
    body: JSON.stringify({ displayname: displayName }),
  });

const inThread = (rootId: string, previousId: string, isFallback = true) => ({
  'm.relates_to': {
    rel_type: 'm.thread',
    event_id: rootId,
    is_falling_back: isFallback,
    'm.in_reply_to': { event_id: previousId },
  },
});

const seedRoom = async (name: string) => {
  const reader = await registerDisposableUser(`tfb_${name}_${RUN}`, PASSWORD);
  await setDisplayName(reader, 'Sam Lee');
  const agent = await registerAgentAccount(HOMESERVER, `ops_${name}`);
  await setDisplayName(agent, 'Ops');
  const roomId = await createPrivateRoom(HOMESERVER, reader.accessToken, {
    name: 'Data jobs',
    topic: 'Nightly jobs and exports',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  const send = (session: MatrixSession, content: Record<string, unknown>) =>
    sendRoomMessage(HOMESERVER, session.accessToken, roomId, content);
  return { reader, agent, roomId, send };
};

const seed = async (name: string): Promise<Seed> => {
  const { reader, agent, roomId, send } = await seedRoom(name);
  const agentSays = async (rootId: string, previousId: string, body: string, status: string) =>
    send(agent, {
      msgtype: 'm.text',
      body,
      'io.mindroom.stream_status': status,
      ...inThread(rootId, previousId),
    });

  const rootId = await send(reader, { msgtype: 'm.text', body: QUESTION });
  let previousId = rootId;
  const progressIds: string[] = [];
  for (const body of PROGRESS) {
    previousId = await agentSays(rootId, previousId, body, 'completed');
    progressIds.push(previousId);
  }
  const answerId = await agentSays(rootId, previousId, ANSWER, 'completed');
  previousId = await send(reader, {
    msgtype: 'm.text',
    body: FOLLOW_UP,
    ...inThread(rootId, answerId),
  });
  const workingIds: string[] = [];
  for (const [index, body] of WORKING.entries()) {
    const status = index === WORKING.length - 1 ? 'streaming' : 'completed';
    previousId = await agentSays(rootId, previousId, body, status);
    workingIds.push(previousId);
  }
  return { reader, roomId, rootId, progressIds, answerId, workingIds };
};

/**
 * A finished turn whose run's reply, as MindRoom sends it when the run starts, comes before what
 * the run posted as it worked: a caption and two images. An earlier run's reply and a note fold.
 */
const seedAttachments = async (name: string) => {
  const { reader, agent, roomId, send } = await seedRoom(`${name}_att`);
  const rootId = await send(reader, { msgtype: 'm.text', body: REQUEST });
  let previousId = rootId;
  const agentSends = async (content: Record<string, unknown>) => {
    previousId = await send(agent, { ...content, ...inThread(rootId, previousId) });
    return previousId;
  };
  const foldedIds = [
    await agentSends({ msgtype: 'm.text', body: DRAFT, ...AI_RUN }),
    await agentSends({ msgtype: 'm.text', body: NOTE }),
  ];
  const summaryId = await agentSends({ msgtype: 'm.text', body: SUMMARY, ...AI_RUN });
  const captionId = await agentSends({ msgtype: 'm.text', body: CAPTION });
  const imageIds: string[] = [];
  for (const body of ['before.png', 'after.png']) {
    const response = await fetch(
      `${HOMESERVER}/_matrix/media/v3/upload?filename=${encodeURIComponent(body)}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${agent.accessToken}`, 'Content-Type': 'image/png' },
        body: PICTURE,
      }
    );
    expect(response.ok, `uploading ${body}`).toBe(true);
    const url = ((await response.json()) as { content_uri: string }).content_uri;
    const info = { mimetype: 'image/png', w: 120, h: 80, size: PICTURE.length };
    imageIds.push(await agentSends({ msgtype: 'm.image', body, url, info }));
  }
  return { reader, roomId, rootId, foldedIds, summaryId, captionId, imageIds };
};

const PLAN_REQUEST = 'Can you draft the quarterly plan from my notes?';
const PLAN_REPLY =
  'Here is the draft plan, with its budget and roster. Should the launch stay in April?';
const CARDS = ['Quarterly plan', 'Budget sheet', 'Team roster'];
const COMMENT = 'Sent for Sam Lee: Sam commented on Quarterly plan: “Move the launch to May.”';
const COMMENT_REPLY = 'Moved the launch to May in the plan and the roster.';
const BUDGET_REQUEST = 'Check the budget against last quarter too.';
const BUDGET_NOTES = [
  'Reading the budget sheet.',
  'Comparing it with last quarter.',
  'Checking which categories changed.',
];
const BUDGET_REPLY = 'The budget is 4% under last quarter, mostly from travel.';

/**
 * A person asks; the agent's run replies and posts three canvas cards. A comment on the plan wakes
 * it from outside the thread, relayed for the person, and it answers. The person asks again; the
 * agent works around a fourth card and replies.
 */
const seedCards = async (name: string) => {
  const { reader, agent, roomId, send } = await seedRoom(`${name}_cards`);
  const rootId = await send(reader, { msgtype: 'm.text', body: PLAN_REQUEST });
  let previousId = rootId;
  const sends = async (session: MatrixSession, content: Record<string, unknown>) => {
    // The thread breaks server timestamp ties by event ID, not fixture send order.
    await wait(5);
    previousId = await send(session, { ...content, ...inThread(rootId, previousId) });
    return previousId;
  };
  const card = (title: string) =>
    sends(agent, {
      msgtype: 'm.notice',
      body: 'Open it in MindRoom Chat',
      'io.mindroom.ui_action': {
        version: 1,
        action: 'show_canvas',
        requester_id: reader.userId,
        agent_user_id: agent.userId,
        room_id: roomId,
        thread_id: rootId,
        canvas: { title, html: `<h1>${title}</h1>` },
      },
    });
  const replyId = await sends(agent, { msgtype: 'm.text', body: PLAN_REPLY, ...AI_RUN });
  const cardIds: string[] = [];
  for (const title of CARDS) cardIds.push(await card(title));
  const relayId = await sends(agent, {
    msgtype: 'm.text',
    body: COMMENT,
    'com.mindroom.source_kind': 'hook',
    'com.mindroom.original_sender': reader.userId,
  });
  const commentReplyId = await sends(agent, { msgtype: 'm.text', body: COMMENT_REPLY, ...AI_RUN });
  await sends(reader, { msgtype: 'm.text', body: BUDGET_REQUEST });
  const firstNoteId = await sends(agent, { msgtype: 'm.text', body: BUDGET_NOTES[0] });
  const keptCardId = await card('Budget sheet');
  const foldedIds: string[] = [];
  for (const body of BUDGET_NOTES.slice(1)) {
    foldedIds.push(await sends(agent, { msgtype: 'm.text', body }));
  }
  const budgetReplyId = await sends(agent, { msgtype: 'm.text', body: BUDGET_REPLY, ...AI_RUN });
  return {
    reader,
    roomId,
    rootId,
    shownIds: [
      replyId,
      ...cardIds,
      relayId,
      commentReplyId,
      firstNoteId,
      keptCardId,
      budgetReplyId,
    ],
    keptCardId,
    foldedIds,
  };
};

const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

type TimelineFiber = {
  return?: TimelineFiber;
  memoizedProps?: { list?: { virtualizer: Virtualizer<HTMLDivElement, Element> } };
};

const tileGeometry = (row: Locator) =>
  row.evaluate((element) => {
    const tile = element.closest<HTMLElement>('[data-index]');
    const rows = tile?.closest<HTMLElement>('[data-timeline-rows][data-thread-count]');
    const key = rows && Object.keys(rows).find((name) => name.startsWith('__reactFiber$'));
    let fiber = key ? (rows as unknown as Record<string, TimelineFiber>)[key] : undefined;
    while (fiber && !fiber.memoizedProps?.list?.virtualizer) fiber = fiber.return;
    const virtualizer = fiber?.memoizedProps?.list?.virtualizer;
    if (!tile || !virtualizer) throw new Error('Expected a mounted thread tile');
    return {
      estimate: virtualizer.options.estimateSize(Number(tile.dataset.index)),
      height: tile.getBoundingClientRect().height,
    };
  });

const check = async (
  browser: Browser,
  options: BrowserContextOptions,
  baseURL: string | undefined,
  name: string
) => {
  const { reader, roomId, rootId, progressIds, answerId, workingIds } = await seed(name);
  const context = await browser.newContext({ ...options, baseURL, serviceWorkers: 'block' });
  const page = await context.newPage();
  try {
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: reader.username,
      password: PASSWORD,
    });
    await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode: 'threaded' });
    await page.goto(`/home/${encodeURIComponent(roomId)}/?threadId=${encodeURIComponent(rootId)}`);

    const row = (id: string) => page.locator(`[data-message-id="${id}"]`);
    const answer = row(answerId);
    await expect(answer).toContainText(ANSWER, { timeout: 60_000 });
    // The streaming turn shows all its messages and no break: only the finished turn has one.
    for (const id of workingIds) await expect(row(id)).toBeVisible();
    const breaks = page.locator('[data-turn-break]');
    await expect(breaks).toHaveCount(1);
    const pill = breaks.getByRole('button');
    await expect(pill).toHaveAccessibleName('5 earlier messages');
    await expect(pill).toHaveAttribute('aria-expanded', 'false');
    for (const id of progressIds) await expect(row(id)).toHaveCount(0);
    await expect(row(rootId)).toContainText(QUESTION);
    await pill.scrollIntoViewIfNeeded();

    const geometry = await pill.evaluate((button) => {
      const capsule = button.firstElementChild!;
      const divider = button.parentElement!;
      const before = getComputedStyle(divider, '::before');
      const after = getComputedStyle(divider, '::after');
      return {
        capsuleBorder: getComputedStyle(capsule).borderBlockStart,
        rails: [before.borderBlockStart, after.borderBlockStart],
        columnGap: getComputedStyle(divider).columnGap,
        paddingInline: getComputedStyle(divider).paddingInline,
        rootFontSize: getComputedStyle(document.documentElement).fontSize,
        capsuleHeight: capsule.getBoundingClientRect().height,
        targetHeight: button.getBoundingClientRect().height,
      };
    });
    expect(geometry.capsuleBorder).toMatch(/^1px solid /);
    expect(geometry.rails).toEqual([
      expect.stringMatching(/^1px solid /),
      expect.stringMatching(/^1px solid /),
    ]);
    expect(['normal', '0px']).toContain(geometry.columnGap);
    expect(geometry.paddingInline).toBe(geometry.rootFontSize);
    expect(geometry.targetHeight).toBeGreaterThan(geometry.capsuleHeight);
    const breakHeight = options.hasTouch ? 44 : 34;
    expect(geometry.targetHeight).toBe(breakHeight);
    await expect
      .poll(() => tileGeometry(pill))
      .toEqual({ estimate: breakHeight, height: breakHeight });

    await shot(page, `${name}-folded`);

    // Its pill opens the turn: the five messages show again, under the break.
    await pill.click();
    await expect(pill).toHaveText('Hide 5 messages');
    await expect(pill).toHaveAttribute('aria-expanded', 'true');
    await expect(pill).toBeFocused();
    for (const id of progressIds) await expect(row(id)).toBeVisible();
    const breakBox = await breaks.boundingBox();
    const firstBox = await row(progressIds[0]!).boundingBox();
    expect(breakBox && firstBox && breakBox.y < firstBox.y).toBe(true);
    await expect(answer).toBeVisible();
    await breaks.scrollIntoViewIfNeeded();
    await shot(page, `${name}-open`);

    // Hide folds it again, from the keyboard too.
    await pill.press('Enter');
    await expect(pill).toHaveAccessibleName('5 earlier messages');
    for (const id of progressIds) await expect(row(id)).toHaveCount(0);
    await expect(answer).toContainText(ANSWER);
  } finally {
    await context.close();
  }
};

const checkScheduled = async (
  browser: Browser,
  options: BrowserContextOptions,
  baseURL: string | undefined,
  name: string
) => {
  const { reader, agent, roomId, send } = await seedRoom(`${name}_scheduled`);
  const rootId = await send(reader, { msgtype: 'm.text', body: 'Run the daily check' });
  const body = 'Check the nightly export and report the result.';
  const schedule = (previous: string) =>
    send(agent, {
      msgtype: 'm.text',
      body,
      'com.mindroom.source_kind': 'scheduled',
      'io.mindroom.scheduled_task_id': 'export-check',
      ...inThread(rootId, previous),
    });
  await wait(5); // Matrix timestamp ties are ordered by event ID.
  const first = await schedule(rootId);
  await wait(5);
  const second = await schedule(first);
  await wait(5);
  const after = await send(agent, { msgtype: 'm.text', body, ...inThread(rootId, second, false) });
  await postReadReceipt(HOMESERVER, reader.accessToken, roomId, after, rootId);
  const context = await browser.newContext({ ...options, baseURL, serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
    await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode: 'threaded' });
    await page.goto(`/home/${encodeURIComponent(roomId)}/?threadId=${encodeURIComponent(rootId)}`);
    const timeline = scrollBox(page);
    const row = (id: string) => timeline.locator(`[data-message-id="${id}"]`);
    const pill = timeline.locator('[data-scheduled-run-break]').getByRole('button');
    await expect(pill).toHaveAccessibleName('2 scheduled tasks', { timeout: 60_000 });
    await expect(pill).toHaveAttribute('aria-expanded', 'false');
    const breakHeight = options.hasTouch ? 44 : 34;
    await expect
      .poll(() => tileGeometry(pill))
      .toEqual({ estimate: breakHeight, height: breakHeight });
    await expect(row(second)).toHaveCount(0);
    await expect(row(after).locator('[data-message-sender-line]')).toBeVisible();
    const quote = row(after).locator(`[data-event-id="${second}"]`);
    await expect(quote).toHaveCount(0);
    const followingClosed = await tileGeometry(row(after));

    await pill.click();
    for (const id of [first, second, after]) {
      await expect(row(id).locator('[data-message-sender-line]')).toBeVisible();
    }
    await expect(quote).toHaveCount(0);
    const followingOpen = await tileGeometry(row(after));
    const laterMember = await tileGeometry(row(second));
    const firstMember = await tileGeometry(row(first));
    // Same sender, text, and standalone author chrome, with just the disclosure on the first tile.
    expect(followingOpen).toEqual(followingClosed);
    expect(laterMember.estimate).toBe(followingOpen.estimate);
    expect(Math.abs(laterMember.estimate - laterMember.height)).toBeLessThanOrEqual(24);
    expect(firstMember.estimate - laterMember.estimate).toBe(breakHeight);
    expect(firstMember.height - laterMember.height).toBeCloseTo(breakHeight, 0);
  } finally {
    await context.close();
  }
};

const checkAttachments = async (
  browser: Browser,
  options: BrowserContextOptions,
  baseURL: string | undefined,
  name: string
) => {
  const { reader, roomId, rootId, foldedIds, summaryId, captionId, imageIds } =
    await seedAttachments(name);
  const context = await browser.newContext({ ...options, baseURL, serviceWorkers: 'block' });
  const page = await context.newPage();
  try {
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: reader.username,
      password: PASSWORD,
    });
    await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode: 'threaded' });
    await page.goto(`/home/${encodeURIComponent(roomId)}/?threadId=${encodeURIComponent(rootId)}`);

    const row = (id: string) => page.locator(`[data-message-id="${id}"]`);
    await expect(row(rootId)).toContainText(REQUEST, { timeout: 60_000 });
    await expect(row(imageIds[1]!)).toBeVisible({ timeout: 60_000 });
    const breaks = page.locator('[data-turn-break]');
    await expect(breaks).toHaveCount(1);
    await shot(page, `${name}-attachments-after-reply`);

    // Only the earlier run's reply and the note fold; the reply and what came after it show.
    await expect(breaks.getByRole('button')).toHaveAccessibleName('2 earlier messages');
    for (const id of foldedIds) await expect(row(id)).toHaveCount(0);
    await expect(row(summaryId)).toContainText(SUMMARY);
    await expect(row(captionId)).toContainText(CAPTION);
    for (const id of imageIds) await expect(row(id)).toBeVisible();
  } finally {
    await context.close();
  }
};

const checkCards = async (
  browser: Browser,
  options: BrowserContextOptions,
  baseURL: string | undefined,
  name: string
) => {
  const { reader, roomId, rootId, shownIds, keptCardId, foldedIds } = await seedCards(name);
  const context = await browser.newContext({ ...options, baseURL, serviceWorkers: 'block' });
  const page = await context.newPage();
  try {
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: reader.username,
      password: PASSWORD,
    });
    await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode: 'threaded' });
    await page.goto(`/home/${encodeURIComponent(roomId)}/?threadId=${encodeURIComponent(rootId)}`);

    const row = (id: string) => page.locator(`[data-message-id="${id}"]`);
    await expect(row(rootId)).toContainText(PLAN_REQUEST, { timeout: 60_000 });
    await expect(row(shownIds.at(-1)!)).toContainText(BUDGET_REPLY, { timeout: 60_000 });
    await shot(page, `${name}-cards`);

    // The card separates a visible singleton from the two consecutive notes that fold.
    const breaks = page.locator('[data-turn-break]');
    await expect(breaks).toHaveCount(1);
    await expect(breaks.getByRole('button')).toHaveAccessibleName('2 earlier messages');
    for (const id of foldedIds) await expect(row(id)).toHaveCount(0);
    for (const id of shownIds) await expect(row(id)).toBeVisible();
    await expect(row(keptCardId).getByRole('button', { name: 'Open canvas' })).toBeVisible();
  } finally {
    await context.close();
  }
};

const DESKTOP: BrowserContextOptions = {
  viewport: { width: 1280, height: 800 },
  colorScheme: 'dark',
};
const PHONE: BrowserContextOptions = {
  viewport: { width: 320, height: 844 },
  hasTouch: true,
  isMobile: true,
  colorScheme: 'dark',
};

test.use({ launchOptions: CHROMIUM_WITH_SCROLLBARS, video: 'off', trace: 'off' });

test.beforeAll(() => {
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});

test.beforeEach(async () => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
  test.setTimeout(180_000);
});

test('cards stay in view, and a wake-up from outside the thread starts its own turn (Chromium)', async ({
  browser,
  baseURL,
}) => {
  await checkCards(
    browser,
    { ...DESKTOP, viewport: { width: 1280, height: 1500 } },
    baseURL,
    'desktop'
  );
});

test('the unread divider survives when a live reply folds earlier messages', async ({ page }) => {
  const { reader, agent, roomId, send } = await seedRoom('unread');
  const rootId = await send(reader, { msgtype: 'm.text', body: QUESTION });
  const reply = (previousId: string, body: string) =>
    send(agent, { msgtype: 'm.text', body, ...inThread(rootId, previousId) });
  const firstId = await reply(rootId, PROGRESS[0]!);
  // The thread breaks server timestamp ties by event ID, not fixture send order.
  await wait(5);
  const unreadId = await reply(firstId, PROGRESS[1]!);
  await postReadReceipt(HOMESERVER, reader.accessToken, roomId, firstId, rootId);

  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode: 'compact' });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  const card = page.locator(`[data-thread-root-id="${rootId}"]`);
  await expect(card).toHaveAttribute('data-thread-unread', 'true', { timeout: 30_000 });
  const receipts = trackReads(page)(rootId);
  await card.click();

  const box = scrollBox(page);
  const row = (id: string) => box.locator(`[data-message-id="${id}"]`);
  const divider = box.getByRole('separator', { name: 'New Messages' });
  const expectDividerAt = async (id: string, soft = false) => {
    const check = expect.configure({ soft });
    await check(divider, 'exactly one unread divider').toHaveCount(1);
    await check(
      divider.locator('xpath=ancestor::*[@data-index][1]').locator(`[data-message-id="${id}"]`)
    ).toBeVisible();
  };
  await expect(row(firstId)).toBeVisible();
  await expect(row(unreadId)).toBeVisible();
  await expect.poll(() => receipts.acknowledged).toContain(unreadId);
  await expectDividerAt(unreadId);
  await shot(page, 'unread-before-fold');

  const liveId = await reply(unreadId, ANSWER);
  await expect(row(liveId)).toBeVisible();
  const pill = box.getByRole('button', { name: '2 earlier messages', exact: true });
  await expect(pill).toBeVisible();
  await expect(row(firstId)).toHaveCount(0);
  await expect(row(unreadId)).toHaveCount(0);
  await shot(page, 'unread-folded');
  await expectDividerAt(liveId, true);

  await pill.click();
  await expect(row(firstId)).toBeVisible();
  await expect(row(unreadId)).toBeVisible();
  await expectDividerAt(unreadId);
  await shot(page, 'unread-expanded');

  await box.getByRole('button', { name: 'Hide 2 messages', exact: true }).click();
  await expectDividerAt(liveId);
});

test('the unread divider separates read and unread workflow runs', async ({ page }) => {
  const { reader, agent, roomId, send } = await seedRoom('workflow_unread');
  const rootId = await send(reader, { msgtype: 'm.text', body: QUESTION });
  const run = (index: number, previousId: string) =>
    send(agent, { ...workflowContent(index, 'completed', 1), ...inThread(rootId, previousId) });
  const readId = await run(1, rootId);
  await wait(5); // The thread breaks server timestamp ties by event ID.
  const unreadId = await run(2, readId);
  await wait(5);
  const lastId = await run(3, unreadId);
  await postReadReceipt(HOMESERVER, reader.accessToken, roomId, readId, rootId);

  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode: 'compact' });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  const card = page.locator(`[data-thread-root-id="${rootId}"]`);
  await expect(card).toHaveAttribute('data-thread-unread', 'true', { timeout: 30_000 });
  const receipts = trackReads(page)(rootId);
  await card.click();

  const box = scrollBox(page);
  const shelf = box.locator('[data-workflow-run-shelf]');
  await expect(shelf).toHaveCount(1);
  const divider = box.getByRole('separator', { name: 'New Messages' });
  await expect(divider, 'the unread workflow shelf has a divider').toHaveCount(1);
  await expect(
    divider.locator('xpath=ancestor::*[@data-index][1]').locator(`[data-message-id="${unreadId}"]`)
  ).toBeVisible();
  await expect(box.locator(`[data-workflow-run-card="${runId(1)}"]`)).toBeVisible();
  await shelf.locator('[data-message-disclosure-toggle]').click();
  await expect(shelf.locator('[data-workflow-run-card]')).toHaveCount(2);
  await expect.poll(() => receipts.acknowledged).toContain(lastId);
  await expect(divider).toHaveCount(1);
});

for (const [form, options] of [
  ['desktop', DESKTOP],
  ['phone', PHONE],
] as const) {
  test(`a finished turn folds its middle messages behind a break (Chromium, ${form})`, async ({
    browser,
    baseURL,
  }) => {
    await check(browser, options, baseURL, form);
  });

  test(`scheduled prompts keep standalone author geometry (Chromium, ${form})`, async ({
    browser,
    baseURL,
  }) => {
    await checkScheduled(browser, options, baseURL, form);
  });

  test(`a run's reply answers its turn, the attachments posted after it in view (Chromium, ${form})`, async ({
    browser,
    baseURL,
  }) => {
    await checkAttachments(browser, options, baseURL, form);
  });
}
