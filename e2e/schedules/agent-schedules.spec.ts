import {
  bodyOf,
  composer,
  expect,
  openLobby,
  showThread,
  startThread,
  streamStatus,
  test,
  uniqueWord,
  waitForAgentReply,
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
  await expect(page.locator(`[data-message-id="${fired.event_id}"]`)).toContainText(
    stack.model === 'stub' ? 'remind me to stretch' : /stretch/i,
    { timeout: 30_000 }
  );
  await expect(page.getByRole('button', { name: 'Scheduled tasks (0)' })).toBeVisible({
    timeout: 60_000,
  });
});

test('editing a scheduled task from the dialog updates it through the agent', async ({
  page,
  stack,
}) => {
  await openLobby(page, stack);
  const rootId = await startThread(stack, `${uniqueWord('edit')} #schedule`);
  await showThread(page, stack, rootId);
  const created = await waitForAgentReply(stack, rootId, () => true);

  const clock = page.getByRole('button', { name: 'Scheduled tasks (1)' });
  const dialog = page.getByRole('dialog', { name: 'Scheduled tasks' });
  await clock.click({ timeout: 120_000 });
  const task = dialog.locator('article[data-schedule-task-id]');
  await expect(task).toContainText(stack.model === 'stub' ? 'Stretch reminder' : /stretch/i);
  const taskId = await task.getAttribute('data-schedule-task-id');
  expect(taskId).toBeTruthy();
  await task.getByRole('button', { name: 'Edit', exact: true }).click();

  const input = composer(page);
  const prefix = `Edit schedule ${taskId}: `;
  await expect(dialog).toBeHidden();
  await expect(input).toBeFocused();
  await expect.poll(() => input.locator('[data-slate-string]').textContent()).toBe(prefix);
  const change = 'change reminder to drink water #editschedule';
  await page.keyboard.type(change);
  await page.keyboard.press('Enter');
  await waitForThreadEvent(stack, rootId, (event) => bodyOf(event) === prefix + change, {
    description: 'the edit prompt with changes appended to the prefill',
  });
  const edited = await waitForThreadEvent(
    stack,
    rootId,
    (event) =>
      bodyOf(event).includes('Unknown command') ||
      (event.event_id !== created.event_id &&
        event.sender === stack.agents.helper &&
        streamStatus(event) === 'completed'),
    { description: 'the reply to the edit prompt' }
  );
  expect(bodyOf(edited)).not.toContain('Unknown command');

  await clock.click();
  await expect(task).toHaveAttribute('data-schedule-task-id', taskId!);
  if (stack.model === 'stub') {
    await expect(task.getByText('Water reminder', { exact: true })).toBeVisible();
    await expect(task.getByText('@helper remind me to drink water', { exact: true })).toBeVisible();
  } else {
    await expect(task).toContainText(/water/i);
  }

  await task.getByRole('button', { name: 'Cancel', exact: true }).click();
  await task.getByRole('button', { name: 'Cancel task', exact: true }).click();
  await waitForThreadEvent(
    stack,
    rootId,
    (event) => bodyOf(event) === `!cancel_schedule ${taskId}`,
    {
      description: 'the cancel command',
    }
  );
  await waitForThreadEvent(
    stack,
    rootId,
    (event) => bodyOf(event).includes(`Cancelled task \`${taskId}\``),
    {
      description: 'the cancellation reply',
    }
  );
  await expect(task).toHaveCount(0);
});
