import {
  expect,
  openLobby,
  showThread,
  startThread,
  test,
  uniqueWord,
  waitForThreadEvent,
} from '../helpers/agentStack';

// Room schedules with a live MindRoom backend: the agent's schedule tool makes a one-time task,
// the header's clock counts it, the thread banner counts down to it, its dialog lists it, and the
// task owner posts it as an automated task when it is due.
test.describe.configure({ timeout: 300_000 });

test('a reminder the agent schedules is listed, counted down and posted on time', async ({
  page,
  stack,
}) => {
  await openLobby(page, stack);
  // The stub schedules "@helper remind me to stretch" 20 s ahead.
  const rootId = await startThread(stack, `${uniqueWord('schedule')} #schedulesoon`);
  await showThread(page, stack, rootId);

  const clock = page.getByRole('button', { name: 'Scheduled tasks (1)' });
  await expect(clock).toBeVisible({ timeout: 120_000 });
  await expect(page.locator('[data-thread-context-banner]')).toContainText(/in \d+s/);

  await clock.click();
  const dialog = page.getByRole('dialog', { name: 'Scheduled tasks' });
  await expect(dialog).toBeVisible();
  if (stack.model === 'stub') {
    await expect(dialog.getByText('Stretch reminder', { exact: true })).toBeVisible();
    await expect(dialog.getByText('@helper remind me to stretch', { exact: true })).toBeVisible();
  } else {
    // A real model words the task's title and prompt itself.
    await expect(dialog).toContainText(/stretch/i);
  }
  await expect(dialog).toContainText('One-time');
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toBeHidden();

  const fired = await waitForThreadEvent(
    stack,
    rootId,
    (event) =>
      event.sender === stack.agents.helper &&
      String(event.content.body ?? '').includes('[Automated Task]'),
    { timeout: 120_000, description: 'the automated task' }
  );
  const row = page.locator(`[data-message-id="${fired.event_id}"]`);
  const disclosure = page
    .locator('[data-scheduled-run-break]')
    .getByRole('button', { name: 'Scheduled task', exact: true });
  const prompt = stack.model === 'stub' ? 'remind me to stretch' : /stretch/i;
  await expect(disclosure).toBeVisible({
    timeout: 30_000,
  });
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
  await expect(row.getByText(prompt)).toBeHidden();
  await disclosure.click();
  await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
  await expect(row.getByText(prompt)).toBeVisible();
  await disclosure.click();
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
  await expect(row.getByText(prompt)).toBeHidden();

  // Find matches the scheduled message even when closed and reveals the row again.
  await page.keyboard.press('ControlOrMeta+f');
  const find = page.getByRole('search', { name: 'Find in conversation' });
  await find.getByRole('searchbox').fill('follow-up expected when complete');
  // The stub's answer can repeat the prompt verbatim, so Find may select that hit first.
  const previous = find.getByRole('button', { name: 'Previous match' });
  const activePrompt = row.and(page.locator('[data-find-active-row="true"]'));
  await expect(previous).toBeEnabled();
  await expect(async () => {
    if (!(await activePrompt.isVisible())) await previous.click();
    await expect(activePrompt).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
  await expect(row.getByText(prompt)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Scheduled tasks (0)' })).toBeVisible({
    timeout: 60_000,
  });
});
