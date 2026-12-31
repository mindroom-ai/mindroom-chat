/* eslint-disable no-await-in-loop -- one step after the other on one page. */
import type { Locator, Page } from '@playwright/test';
import { SCHEDULED_TASK_EVENT_TYPES } from '../../src/app/matrix/protocol/scheduledTaskContract';
import {
  expect,
  messageRow,
  openLobby,
  routerToken,
  showPath,
  showThread,
  startThread,
  test,
  uniqueWord,
  waitForAgentReply,
  waitForThreadEvent,
  type AgentStack,
} from '../helpers/agentStack';
import {
  createDefaultThreadFilterState,
  matrixFetch,
  seedRoomOverviewState,
  sendStateEvent,
} from '../helpers/matrix';
import { roomMoreOptions } from '../helpers/roomMenu';

// The client SDK's `ThreadBoard` end to end: a production build with the example client plugin
// (src/app/plugins/__fixtures__/example-plugin) against the agent stack. The plugin's "Example
// board" panel shows the lobby's threads in a column each by state, and moves them without a
// reload: a reply that streams puts its thread in Working until it ends (Open), and so does a
// background job; the board's own card actions resolve a thread (Done), reopen it (Open) and
// snooze it (Later, saying until when); a snooze whose time passes wakes its thread (Open); a
// schedule puts its read thread in Later with its next run, until it runs or is cancelled; choosing a
// card opens its thread filling the room's page, and the board returns with the timeline; in the
// room's Threads and Classic views the board shows the same threads and moves them too. The
// plugin is told of each thread the board opens, by a click, Enter or the card menu's Open thread,
// also of the one the room shows, and of nothing else.
//   MINDROOM_CLIENT_PLUGINS=$PWD/src/app/plugins/__fixtures__/example-plugin \
//     scripts/e2e-slot.sh <slot> --preview npx playwright test e2e/plugins/agent-thread-board.spec.ts
test.skip(
  !process.env.MINDROOM_CLIENT_PLUGINS?.includes('example-plugin'),
  'needs a build with the example client plugin in MINDROOM_CLIENT_PLUGINS'
);
test.describe.configure({ timeout: 600_000 });
test.use({ viewport: { width: 1600, height: 900 } });

const TAGS_EVENT = 'com.mindroom.thread.tags';

/** The card of `rootId` in the board's column `column`. */
const cardIn = (panel: Locator, column: string, rootId: string): Locator =>
  panel.locator(`[data-thread-board-column="${column}"] [data-thread-root-id="${rootId}"]`);

/** The room page's own Compact cards, not the board's. */
const pageCards = (page: Page): Locator =>
  page.locator('[data-compact-room-view]:not([aria-label="Example board"] *)');

const heading = (panel: Locator, column: string): Locator =>
  panel.locator(`[data-thread-board-column="${column}"] > h2`);

/** Opens the "Example board" panel from the room menu. */
const openBoard = async (page: Page): Promise<Locator> => {
  await roomMoreOptions(page).click();
  await page.getByRole('menuitemcheckbox', { name: 'Example board', exact: true }).click();
  const panel = page.getByRole('region', { name: 'Example board', exact: true });
  await expect(panel).toBeVisible({ timeout: 30_000 });
  return panel;
};

/** The helper's first reply in the thread. */
const helperReply = (stack: AgentStack, rootId: string) =>
  waitForThreadEvent(
    stack,
    rootId,
    (event) => event.sender === stack.agents.helper && event.type === 'm.room.message',
    { timeout: 90_000, description: "the helper's reply" }
  );

/** Display the completed reply so the client reads it. */
const readScheduleReply = async (page: Page, stack: AgentStack, rootId: string) => {
  const reply = await waitForAgentReply(stack, rootId, () => true);
  await showThread(page, stack, rootId);
  await expect(messageRow(page, reply.event_id)).toBeVisible();
};

const tag = (stack: AgentStack, rootId: string, name: string, data?: Record<string, unknown>) =>
  sendStateEvent(
    stack.homeserver,
    stack.tester.accessToken,
    stack.rooms.lobby,
    TAGS_EVENT,
    JSON.stringify([rootId, name]),
    { set_by: stack.tester.userId, set_at: new Date().toISOString(), ...(data ? { data } : {}) }
  );

type StateEvent = {
  type: string;
  state_key: string;
  content: { status?: string; thread_id?: string; workflow?: string };
};

/** The thread a schedule posts in: at the top of its content, or in its workflow. */
const scheduleThread = ({ content }: StateEvent): string | undefined => {
  if (content.thread_id) return content.thread_id;
  try {
    return (JSON.parse(content.workflow ?? '{}') as { thread_id?: string }).thread_id;
  } catch {
    return undefined;
  }
};

/** Cancels the thread's pending schedule as the configured lobby's steward. */
const cancelSchedules = async (stack: AgentStack, rootId: string) => {
  const state = await matrixFetch<StateEvent[]>(
    stack.homeserver,
    `/rooms/${encodeURIComponent(stack.rooms.lobby)}/state`,
    { accessToken: stack.tester.accessToken }
  );
  const tasks = state.filter(
    (event) =>
      SCHEDULED_TASK_EVENT_TYPES.includes(event.type) &&
      event.content.status === 'pending' &&
      scheduleThread(event) === rootId
  );
  expect(tasks).toHaveLength(1);
  const [task] = tasks;
  if (!task) return;
  await sendStateEvent(
    stack.homeserver,
    routerToken(stack),
    stack.rooms.lobby,
    task.type,
    task.state_key,
    { ...task.content, status: 'cancelled' }
  );
};

const shot = (page: Page, name: string) =>
  page.screenshot({ path: test.info().outputPath(`board-${name}.png`) });

test("a plugin's board keeps each thread in the column of its state, without a reload", async ({
  page,
  stack,
}) => {
  const word = uniqueWord('board');
  const lobbyPath = `/home/${encodeURIComponent(stack.rooms.lobby)}`;
  const openRoot = await startThread(stack, `${word} open`);
  const doneRoot = await startThread(stack, `${word} done`);
  const wakeRoot = await startThread(stack, `${word} wakes`);
  const cancelRoot = await startThread(stack, `${word} #schedule`);
  await Promise.all([helperReply(stack, openRoot), helperReply(stack, doneRoot)]);
  await helperReply(stack, wakeRoot);
  await tag(stack, doneRoot, 'resolved');

  await openLobby(page, stack);
  const panel = await openBoard(page);
  for (const [column, name] of [
    ['working', 'Working'],
    ['later', 'Later'],
    ['open', 'Open'],
    ['done', 'Done'],
  ] as const) {
    await expect(heading(panel, column)).toHaveText(new RegExp(`^${name} \\d+$`));
  }
  await expect(cardIn(panel, 'open', openRoot)).toBeVisible({ timeout: 60_000 });
  await expect(cardIn(panel, 'done', doneRoot)).toBeVisible({ timeout: 60_000 });
  // A schedule puts a read thread in Later, its card saying when it runs.
  await readScheduleReply(page, stack, cancelRoot);
  await expect(panel).toHaveCount(0);
  await showPath(page, lobbyPath);
  const scheduled = cardIn(panel, 'later', cancelRoot);
  await expect(scheduled).toBeVisible({ timeout: 90_000 });
  await expect(scheduled.getByRole('img', { name: /^1 pending scheduled task, / })).toBeVisible();

  // A reply that streams, a background job and a schedule about to run, all at once.
  const streamRoot = await startThread(stack, `${word} #work words=300 wps=10`);
  const jobRoot = await startThread(stack, `${word} #job`);
  await expect(cardIn(panel, 'working', streamRoot)).toBeVisible({ timeout: 60_000 });
  await expect(cardIn(panel, 'working', jobRoot)).toBeVisible({ timeout: 60_000 });
  const soonRoot = await startThread(stack, `${word} #schedulesoon`);
  await readScheduleReply(page, stack, soonRoot);
  await showPath(page, lobbyPath);
  await expect(cardIn(panel, 'later', soonRoot)).toBeVisible({ timeout: 90_000 });
  await shot(page, 'working');

  // The card's Resolve puts the thread in Done, its menu's Reopen back in Open.
  const openRow = panel.locator(
    `[data-thread-board-column="open"] [data-scroll-anchor="${openRoot}"]`
  );
  await openRow.hover();
  await openRow.locator('[data-compact-thread-resolve]').click();
  const done = cardIn(panel, 'done', openRoot);
  await expect(done).toBeVisible({ timeout: 30_000 });
  await done.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Reopen thread', exact: true }).click();
  await expect(cardIn(panel, 'open', openRoot)).toBeVisible({ timeout: 30_000 });
  // The menu stays open to show the result, as in the Compact view.
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu', { name: 'Thread options' })).toHaveCount(0);

  // Snoozed from its menu, the thread is in Later and its card says until when.
  await cardIn(panel, 'open', openRoot).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Snooze', exact: true }).click();
  await page
    .getByRole('menu', { name: 'Snooze until' })
    .getByRole('menuitemradio', { name: /^Tomorrow 09:00/ })
    .click();
  const snoozed = cardIn(panel, 'later', openRoot);
  await expect(snoozed).toBeVisible({ timeout: 30_000 });
  await expect(snoozed).toContainText('Snoozed until');

  // A snooze whose time passes wakes its thread, with nothing else happening in it.
  await tag(stack, wakeRoot, 'snoozed', { until: new Date(Date.now() + 30_000).toISOString() });
  await expect(cardIn(panel, 'later', wakeRoot)).toBeVisible({ timeout: 20_000 });
  await shot(page, 'columns');
  await expect(cardIn(panel, 'open', wakeRoot)).toBeVisible({ timeout: 60_000 });

  // The stream ends and the job finishes: their threads go to Open, each card in one column.
  await expect(cardIn(panel, 'open', streamRoot)).toBeVisible({ timeout: 120_000 });
  await expect(cardIn(panel, 'open', jobRoot)).toBeVisible({ timeout: 120_000 });
  for (const rootId of [streamRoot, jobRoot, openRoot, wakeRoot]) {
    await expect(panel.locator(`[data-thread-root-id="${rootId}"]`)).toHaveCount(1);
  }

  // A schedule that ran leaves Later; one that is cancelled too.
  await waitForThreadEvent(
    stack,
    soonRoot,
    (event) =>
      event.sender === stack.agents.helper &&
      String(event.content.body ?? '').includes('[Automated Task]'),
    { timeout: 120_000, description: 'the automated task' }
  );
  await expect(cardIn(panel, 'later', soonRoot)).toHaveCount(0, { timeout: 60_000 });
  await expect(cardIn(panel, 'open', soonRoot)).toBeVisible({ timeout: 120_000 });
  await expect(scheduled).toBeVisible();
  await cancelSchedules(stack, cancelRoot);
  await expect(cardIn(panel, 'open', cancelRoot)).toBeVisible({ timeout: 30_000 });

  // Choosing a card opens its thread filling the room's page. The board stays with the timeline.
  await cardIn(panel, 'done', doneRoot).click();
  await expect(page.locator('[data-thread-context-banner]')).toBeVisible({ timeout: 60_000 });
  await expect(page).toHaveURL(new RegExp(`threadId=${encodeURIComponent(doneRoot)}`));
  await expect(pageCards(page)).toHaveCount(0);
  await expect(panel).toHaveCount(0);
  await shot(page, 'opened');
  await showPath(page, lobbyPath);
  await expect(cardIn(panel, 'done', doneRoot)).toBeVisible();
  await tag(stack, streamRoot, 'resolved');
  await expect(cardIn(panel, 'done', streamRoot)).toBeVisible({ timeout: 30_000 });

  // In the room's Threads view and in its Classic view the board shows its threads and moves them.
  for (const [viewMode, rootId] of [
    ['threaded', wakeRoot],
    ['classic', jobRoot],
  ] as const) {
    await seedRoomOverviewState({
      page,
      roomId: stack.rooms.lobby,
      userId: stack.tester.userId,
      viewMode,
      filterState: createDefaultThreadFilterState(),
    });
    await expect(pageCards(page)).toHaveCount(0, { timeout: 30_000 });
    await expect(cardIn(panel, 'open', rootId)).toBeVisible({ timeout: 30_000 });
    await tag(stack, rootId, 'resolved');
    await expect(cardIn(panel, 'done', rootId)).toBeVisible({ timeout: 30_000 });
    await shot(page, viewMode);
  }
});

test('a plugin is told of each thread its board opens, and of nothing else', async ({
  page,
  stack,
}) => {
  const word = uniqueWord('told');
  const lobbyPath = `/home/${encodeURIComponent(stack.rooms.lobby)}`;
  const firstRoot = await startThread(stack, `${word} first`);
  const secondRoot = await startThread(stack, `${word} second`);
  await Promise.all([helperReply(stack, firstRoot), helperReply(stack, secondRoot)]);

  await openLobby(page, stack);
  const panel = await openBoard(page);
  const told = panel.locator('output[data-example-board-opened]');
  const close = panel.getByRole('button', { name: 'Close Example board', exact: true });
  const expectTold = async (rootId: string, count: number) => {
    await expect(page).toHaveURL(new RegExp(`threadId=${encodeURIComponent(rootId)}`), {
      timeout: 30_000,
    });
    await expect(panel).toHaveCount(0);
    await showPath(page, lobbyPath);
    await expect(told).toHaveText(`Opened ${rootId} (${count})`);
  };
  const first = cardIn(panel, 'open', firstRoot);
  const second = cardIn(panel, 'open', secondRoot);
  await expect(first).toBeVisible({ timeout: 60_000 });
  await expect(second).toBeVisible({ timeout: 60_000 });

  // A thread the room's own cards open is not the board's.
  await pageCards(page).locator(`[data-thread-root-id="${firstRoot}"]`).click();
  await expect(page).toHaveURL(new RegExp(`threadId=${encodeURIComponent(firstRoot)}`));
  await expect(panel).toHaveCount(0);
  await showPath(page, lobbyPath);
  await expect(told).toHaveText('Opened no thread');

  // Explicitly open a board in the thread to verify a click on the current thread also counts.
  await showThread(page, stack, firstRoot);
  await openBoard(page);
  await first.click();
  await expect(page).toHaveURL(new RegExp(`threadId=${encodeURIComponent(firstRoot)}`));
  await expect(told).toHaveText(`Opened ${firstRoot} (1)`);
  await close.click();
  await showPath(page, lobbyPath);
  await second.click();
  await expectTold(secondRoot, 2);

  // The card menu's Open thread, for the thread shown and for another, by mouse and by keys.
  await showThread(page, stack, secondRoot);
  await openBoard(page);
  await second.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open thread', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`threadId=${encodeURIComponent(secondRoot)}`));
  await expect(told).toHaveText(`Opened ${secondRoot} (3)`);
  await close.click();
  await showPath(page, lobbyPath);
  await first.focus();
  await page.keyboard.press('Shift+F10');
  await page.getByRole('menuitem', { name: 'Open thread', exact: true }).press('Enter');
  await expectTold(firstRoot, 4);

  // Enter on a focused card.
  await second.focus();
  await page.keyboard.press('Enter');
  await expectTold(secondRoot, 5);

  // Resolving a card opens nothing.
  const row = panel.locator(
    `[data-thread-board-column="open"] [data-scroll-anchor="${firstRoot}"]`
  );
  await row.hover();
  await row.locator('[data-compact-thread-resolve]').click();
  await expect(cardIn(panel, 'done', firstRoot)).toBeVisible({ timeout: 30_000 });
  await expect(told).toHaveText(`Opened ${secondRoot} (5)`);
  await shot(page, 'told');
});
