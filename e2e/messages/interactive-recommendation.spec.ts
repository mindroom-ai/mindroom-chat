import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { AI_RUN, PHONE, seedSettings } from '../helpers/designChoices';
import {
  createPrivateRoom,
  joinRoom,
  matrixFetch,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
  sendStateEvent,
} from '../helpers/matrix';
import { openRoomPins, roomHeader } from '../helpers/roomMenu';
import { panelLocator } from '../helpers/sidePanels';

const QUESTION = 'Which format should I export?';
const ANSWER = '📊';
const ANSWER_LABEL = 'Spreadsheet with a summary tab for the complete set of monthly totals';
const CHORD = 'ControlOrMeta+Enter';

const expectHintBeside = (recommended: Locator, answer: string, { withKeycap = true } = {}) =>
  expect
    .poll(
      async () => {
        const [label, marker, keycap] = await Promise.all([
          recommended.getByText(answer, { exact: true }).boundingBox(),
          recommended.getByText('Recommended', { exact: true }).boundingBox(),
          withKeycap ? recommended.locator('kbd').boundingBox() : null,
        ]);
        if (!label || !marker) return false;
        const center = ({ y, height }: { y: number; height: number }) => y + height / 2;
        return (
          marker.width > 1 &&
          marker.x >= label.x + label.width - 1 &&
          Math.abs(center(marker) - center(label)) < 1 &&
          (!withKeycap || (!!keycap && Math.abs(center(marker) - center(keycap)) < 1))
        );
      },
      { message: 'The recommendation hint sits beside the answer' }
    )
    .toBe(true);

const setup = async (page: Page) => {
  const [reader, agent] = await Promise.all([
    registerDisposableUser(`answer_${randomUUID().slice(0, 8)}`, 'sample-question-e2e-password'),
    registerAgentAccount(HOMESERVER, 'format_helper'),
  ]);
  const roomId = await createPrivateRoom(HOMESERVER, reader.accessToken, {
    name: 'Export formats',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  const ask = (
    key: string,
    answerLabel = ANSWER_LABEL,
    threadId?: string,
    reply?: Record<string, unknown>
  ) =>
    sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: QUESTION,
      ...(threadId && { 'm.relates_to': { rel_type: 'm.thread', event_id: threadId } }),
      ...reply,
      'io.mindroom.interactive': {
        creator_agent: 'format_helper',
        question_text: QUESTION,
        options: { '📄': 'pdf', [ANSWER]: 'spreadsheet' },
        option_labels: { '📄': 'PDF', [ANSWER]: answerLabel },
        recommended_key: key,
      },
    });
  const open = async (viewMode: 'threaded' | 'compact' = 'threaded', threadId?: string) => {
    await seedSettings(page, { enterForNewline: false, hideThreadFilterBar: true });
    await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
    await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode });
    const query = threadId ? `?threadId=${encodeURIComponent(threadId)}` : '';
    await page.goto(`/home/${encodeURIComponent(roomId)}${query}`);
  };
  return { agent, ask, open, reader, roomId };
};

test('side-by-side recommended pill faces have the same height', async ({ page }) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const { ask, open, reader, roomId } = await setup(page);
  const questionId = await ask(ANSWER, 'Workbook with totals');
  await sendStateEvent(HOMESERVER, reader.accessToken, roomId, 'm.room.pinned_events', '', {
    pinned: [questionId],
  });
  await open();
  // The pin preview shows the recommendation on a second line, without a shortcut keycap.
  await openRoomPins(page);
  const card = page
    .getByRole('dialog', { name: 'Pinned Messages' })
    .locator('[data-question-card]');
  const recommended = card.getByRole('button', { name: /Workbook/ });
  await expect(recommended).toBeEnabled({ timeout: 30_000 });
  await expect(recommended.locator('kbd')).toHaveCount(0);
  await expect(card.locator('[data-question-stacked]')).toHaveCount(0);

  const faces = card.locator('button[aria-pressed] > span > span');
  await expect(faces).toHaveCount(2);
  const [plain, suggested] = await faces.evaluateAll((pills) =>
    pills.map((pill) => {
      const { top, height } = pill.getBoundingClientRect();
      return { top, height };
    })
  );
  expect(plain?.height).toBeGreaterThan(0);
  expect(suggested).toEqual(plain);
});

test('the agent room Threads view keeps thread Find and answers the exact recommendation', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
  test.setTimeout(90_000);
  const { ask, open, reader, roomId } = await setup(page);
  const questionId = await ask(ANSWER);
  await open();
  const row = page.locator(`[data-message-id="${questionId}"]`);
  const card = row.locator('[data-question-card]');
  const recommended = card.getByRole('button', { name: /Spreadsheet/ });
  await expect(recommended).toHaveAttribute('aria-keyshortcuts', /^(Meta|Control)\+Enter$/, {
    timeout: 60_000,
  });
  await expect(page.locator('[data-room-view-switch]')).toHaveAttribute('aria-pressed', 'false');

  await expectHintBeside(recommended, ANSWER_LABEL);

  // Real Find goes to the thread-list toolbar here, not the message timeline.
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await composer.click({ timeout: 10_000 });
  await page.keyboard.press('ControlOrMeta+f');
  const search = page.locator('[data-room-thread-overview] [data-search-input]');
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(search).toHaveCount(0);

  // A draft blocks the chord without activating the focused option's native Enter click.
  await composer.fill('Unsent draft');
  await expect(page.locator('[data-question-composer="busy"]')).toBeVisible();
  await card.getByRole('button', { name: 'PDF' }).press(CHORD);
  await composer.fill('');
  await expect(page.locator('[data-question-composer="idle"]')).toBeVisible();

  await row.focus();
  await expect(row).toBeFocused();
  await recommended.hover({ timeout: 10_000 }); // The option must clear the floating controls.
  await page.keyboard.press(CHORD);
  await expect(card).toHaveAttribute('data-question-card', 'answered');
  await expect(recommended).toHaveAttribute('aria-pressed', 'true');
  await expect(card.getByRole('button', { name: 'PDF' })).toHaveCount(0);
  const path = `/rooms/${encodeURIComponent(roomId)}/relations/${encodeURIComponent(questionId)}/m.annotation/m.reaction`;
  await expect
    .poll(async () => {
      const { chunk } = await matrixFetch<{
        chunk: { sender: string; content: { 'm.relates_to': { key: string } } }[];
      }>(HOMESERVER, path, { accessToken: reader.accessToken, apiVersion: 'v1' });
      return chunk
        .filter((event) => event.sender === reader.userId)
        .map((event) => event.content['m.relates_to'].key);
    })
    .toEqual([ANSWER]);

  // Even beside a long alternative, the short answer has room for its hint on one line.
  await page.setViewportSize({ width: 360, height: 780 });
  const shortQuestionId = await ask('📄');
  const shortCard = page.locator(`[data-message-id="${shortQuestionId}"] [data-question-card]`);
  await expect(shortCard.locator('[data-question-stacked]')).toBeVisible();
  await expectHintBeside(shortCard.getByRole('button', { name: /PDF/ }), 'PDF');
});

for (const start of ['composer', 'banner'] as const) {
  test(
    `answers from banner padding but not after removing a tag from ${start}`,
    { tag: '@webkit' },
    async ({ page }) => {
      test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
      const { ask, open, reader, roomId } = await setup(page);
      const rootId = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
        msgtype: 'm.text',
        body: 'Export the monthly totals',
      });
      await sendStateEvent(
        HOMESERVER,
        reader.accessToken,
        roomId,
        'com.mindroom.thread.tags',
        JSON.stringify([rootId, 'export-check']),
        { set_by: reader.userId, set_at: new Date().toISOString() }
      );
      const questionId = await ask(ANSWER, 'Spreadsheet', rootId);
      await open('compact');
      await page.locator(`[data-compact-room-view] [data-thread-root-id="${rootId}"]`).click();
      await expect(page).toHaveURL((url) => url.searchParams.get('threadId') === rootId);

      const pane = page.locator('[data-conversation-pane="active"]');
      const banner = pane.locator('[data-thread-context-banner]');
      const card = pane.locator(`[data-message-id="${questionId}"] [data-question-card]`);
      const recommended = card.getByRole('button', { name: /Spreadsheet/ });
      const remove = banner.getByRole('button', { name: 'Remove export-check tag' });
      await expect(recommended).toHaveAttribute('aria-keyshortcuts', /^(Meta|Control)\+Enter$/);
      const clicks = await recommended.evaluateHandle((button) => {
        const observed = { count: 0 };
        button.addEventListener('click', () => {
          observed.count += 1;
        });
        return observed;
      });
      const clickPadding = () => banner.click({ position: { x: 6, y: 4 } });
      if (start === 'composer') {
        const editor = pane.locator('[data-slate-editor="true"]');
        await editor.click();
        await expect(editor).toBeFocused();
      } else {
        await clickPadding();
        await expect(banner).toBeFocused();
      }
      await remove.click();
      await expect(remove).toHaveCount(0);
      await page.keyboard.press(CHORD);
      expect(await clicks.jsonValue()).toEqual({ count: 0 });

      await clickPadding();
      await page.keyboard.press(CHORD);
      await expect(recommended).toHaveAttribute('aria-pressed', 'true');
    }
  );
}

test.describe('touch-only questions', () => {
  test.use(PHONE);

  test('short recommended choices use full-width rows without a keycap', async ({ page }) => {
    test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
    test.setTimeout(90_000);
    const { ask, open } = await setup(page);
    const questionId = await ask(ANSWER, 'XLSX');
    await open();

    const card = page.locator(`[data-message-id="${questionId}"] [data-question-card]`);
    await expect(card.getByRole('button')).toHaveCount(2);
    await expect(card.locator('[data-question-stacked]')).toBeVisible();
    const recommended = card.getByRole('button', { name: /XLSX/ });
    await expect(recommended.locator('kbd')).toBeHidden();
    await expectHintBeside(recommended, 'XLSX', { withKeycap: false });
  });
});

test('answering the last question folds the turn without losing the selected reply', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
  const { agent, ask, reader, roomId, open } = await setup(page);
  const rootId = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Check the monthly report',
  });
  const inThread = { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } };
  const run = { ...AI_RUN, 'io.mindroom.stream_status': 'completed' };
  const report = (rows: number, ending = '') => ({
    ...run,
    format: 'org.matrix.custom.html',
    formatted_body:
      Array.from(
        { length: rows },
        (_, i) =>
          `<p>${i + 1}. Checked the sorting rules and verified the dates for this batch.</p>`
      ).join('') + ending,
  });
  const reply = (body: string, content: Record<string, unknown>) =>
    sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body,
      ...inThread,
      ...content,
    });
  const olderId = await reply('Earlier report', report(80));
  await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Compare the last four batches',
    ...inThread,
  });
  for (let i = 0; i < 4; i += 1) await reply(`Batch ${i + 1}`, report(30));
  const text = 'The totals match the original report.';
  const replyId = await ask(ANSWER, ANSWER_LABEL, rootId, report(19, `<p>${text}</p>`));
  await reply('All checks complete.', { msgtype: 'm.notice' });

  await page.setViewportSize({ width: 1450, height: 1210 });
  await seedSettings(page, { isPeopleDrawer: false });
  await open('threaded', rootId);
  await roomHeader(page).getByRole('button', { name: 'Show Members', exact: true }).click();
  await expect(panelLocator(page, 'members')).not.toHaveAttribute('data-panel-motion', 'enter');
  const scroller = page.locator('[data-testid="thread-column"] [data-thread-header-scroller]');
  const row = scroller.locator(`[data-message-id="${replyId}"]`);
  const paragraph = row.getByText(text, { exact: true });
  const card = row.locator('[data-question-card]');
  const gap = () => scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  await expect(card).toBeVisible();
  await expect(scroller.locator(`[data-message-id="${olderId}"]`)).toHaveCount(0);
  await expect.poll(gap).toBeLessThanOrEqual(2);

  const { x, y } = (await paragraph.boundingBox())!;
  await page.mouse.move(x + 4, y + 9);
  await page.mouse.down();
  await page.mouse.move(x + 172, y + 9, { steps: 12 });
  await page.mouse.up();
  const readSelection = () => page.evaluate(() => window.getSelection()?.toString());
  await expect.poll(readSelection).toContain('totals match');
  const selection = await readSelection();

  // Test the local echo, before Matrix confirms the reaction or the card finishes its animation.
  let release = () => {};
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/send/m.reaction/**', async (route) => {
    await pending;
    await route.continue();
  });
  const choice = card.getByRole('button', { name: /Spreadsheet/ });
  const visibility = await paragraph.evaluateHandle((element) => {
    const viewport = element.closest<HTMLElement>('[data-thread-header-scroller]')!;
    let firstHidden: { top: number; bottom: number; scrollTop: number } | null = null;
    let frame: number;
    const sample = () => {
      const { top, bottom } = element.getBoundingClientRect();
      const clip = viewport.getBoundingClientRect();
      if (!element.isConnected || top < clip.top - 1 || bottom > clip.bottom + 1) {
        firstHidden ??= { top, bottom, scrollTop: viewport.scrollTop };
      }
      frame = requestAnimationFrame(sample);
    };
    sample();
    return {
      stop: () => {
        cancelAnimationFrame(frame);
        return firstHidden;
      },
    };
  });
  try {
    await choice.click();
    await expect(choice).toHaveAttribute('aria-pressed', 'true');
    await expect(scroller.locator('[data-turn-break]')).toContainText('4 earlier messages');
    expect(await readSelection()).toBe(selection);
  } finally {
    release();
  }
  await expect(card.getByRole('button')).toHaveCount(1);
  await expect.poll(gap).toBeLessThanOrEqual(2);
  const firstHidden = await visibility.evaluate(
    ({ stop }) => new Promise((resolve) => requestAnimationFrame(() => resolve(stop())))
  );
  expect(firstHidden, 'selected paragraph was offscreen during the answer').toBeNull();
});
