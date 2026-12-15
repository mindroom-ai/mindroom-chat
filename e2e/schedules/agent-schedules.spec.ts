import type { Page } from '@playwright/test';
import {
  MINDROOM_SCHEDULED_TASK_EVENT,
  SCHEDULED_TASK_EVENT_TYPES,
} from '../../src/app/matrix/protocol/scheduledTaskContract';
import {
  bodyOf,
  composer,
  expect,
  lobbyEvents,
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
import { matrixFetch, sendRoomMessage, sendStateEvent, threadRelation } from '../helpers/matrix';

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

type ScheduleStateEvent = { type: string; state_key: string; content: Record<string, unknown> };

const scheduleId = ({ type, state_key: key, content }: ScheduleStateEvent): string | undefined =>
  type === MINDROOM_SCHEDULED_TASK_EVENT
    ? key
    : typeof content.task_id === 'string'
      ? content.task_id
      : undefined;

const scheduleWorkflow = ({ content }: ScheduleStateEvent): Record<string, unknown> | undefined => {
  if (typeof content.workflow !== 'string') return undefined;
  try {
    return JSON.parse(content.workflow) as Record<string, unknown>;
  } catch {
    return undefined;
  }
};

async function findPendingSchedule(
  stack: AgentStack,
  target: { taskId: string } | { rootId: string }
) {
  const state = await matrixFetch<ScheduleStateEvent[]>(
    stack.homeserver,
    `/rooms/${encodeURIComponent(stack.rooms.lobby)}/state`,
    { accessToken: stack.tester.accessToken }
  );
  return state.find(
    (event) =>
      SCHEDULED_TASK_EVENT_TYPES.includes(event.type) &&
      event.content.status === 'pending' &&
      ('taskId' in target
        ? scheduleId(event) === target.taskId
        : (event.content.thread_id ?? scheduleWorkflow(event)?.thread_id) === target.rootId)
  );
}

async function editScheduleFromOverview(page: Page, stack: AgentStack, legacyRouterOwned = false) {
  await openLobby(page, stack);
  const roomId = stack.rooms.lobby;
  const { homeserver, tester } = stack;
  const roomPath = `/rooms/${encodeURIComponent(roomId)}`;
  const powerLevels = await matrixFetch<{ users?: Record<string, number>; users_default?: number }>(
    homeserver,
    `${roomPath}/state/m.room.power_levels`,
    { accessToken: tester.accessToken }
  );
  const needsAdmin = (powerLevels.users?.[tester.userId] ?? powerLevels.users_default ?? 0) < 100;
  const rootId = await startThread(stack, `${uniqueWord('edit')} #schedule`);
  const writePowerLevels = (content: Record<string, unknown>) =>
    sendStateEvent(homeserver, routerToken(stack), roomId, 'm.room.power_levels', '', content);
  const waitForCancellation = (id: string, timeout?: number) =>
    waitForThreadEvent(
      stack,
      rootId,
      (event) => bodyOf(event).includes(`Cancelled task \`${id}\``),
      {
        description: 'the cancellation reply',
        timeout,
      }
    );
  const changeReplyMode = async (mode: 'mentions' | 'reset', reply: RegExp) => {
    const commandId = await sendRoomMessage(homeserver, tester.accessToken, roomId, {
      msgtype: 'm.text',
      body: `!reply_mode ${mode}`,
    });
    await expect
      .poll(
        async () => {
          const events = await lobbyEvents(stack);
          const commandIndex = events.findIndex((event) => event.event_id === commandId);
          return (
            commandIndex >= 0 &&
            events
              .slice(commandIndex + 1)
              .some((event) => event.sender !== tester.userId && reply.test(bodyOf(event)))
          );
        },
        { message: `the reply to !reply_mode ${mode} (${commandId})` }
      )
      .toBe(true);
  };
  let taskId: string | null = null;
  let cancelled = false;
  let restorePowerLevels = false;
  let resetReplyMode = false;
  try {
    await waitForAgentReply(stack, rootId, () => true);
    await showThread(page, stack, rootId);
    await showPath(page, `/home/${encodeURIComponent(roomId)}`);
    await expect(page.locator('[data-thread-context-banner]')).toBeHidden();

    const clock = page.getByRole('button', { name: 'Scheduled tasks (1)' });
    const dialog = page.getByRole('dialog', { name: 'Scheduled tasks' });
    await clock.click({ timeout: 120_000 });
    const task = dialog.locator('article[data-schedule-task-id]');
    const id = await task.getAttribute('data-schedule-task-id');
    if (!id) throw new Error('Expected a scheduled task ID');
    taskId = id;
    await expect(task).toContainText(stack.model === 'stub' ? 'Stretch reminder' : /stretch/i);
    if (needsAdmin) {
      restorePowerLevels = true;
      await writePowerLevels({
        ...powerLevels,
        users: { ...powerLevels.users, [tester.userId]: 100 },
      });
    }
    resetReplyMode = true;
    await changeReplyMode('mentions', /now uses `mentions` reply mode/);

    const input = composer(page);
    const prefix = `Edit schedule ${id}: `;
    const openEdit = async (recipient: RegExp) => {
      await task.getByRole('button', { name: 'Edit', exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(input).toBeFocused();
      await expect(input.locator('[data-editor-inline="mention"]')).toHaveText(recipient);
      await expect
        .poll(() => input.locator('[data-slate-string]').last().textContent())
        .toBe(` ${prefix}`);
    };
    if (legacyRouterOwned) {
      const current = await findPendingSchedule(stack, { taskId: id });
      const workflow = current && scheduleWorkflow(current);
      if (!current || !workflow) throw new Error(`Expected a stored workflow for task ${id}`);
      // Reproduce the room state left by a restore, which keeps the router as the stored owner.
      const restoreWithPromptFor = async (agent: 'scout' | 'helper') => {
        const description = `Restored stretch reminder for ${agent}`;
        await sendStateEvent(
          homeserver,
          routerToken(stack),
          roomId,
          current.type,
          current.state_key,
          {
            ...current.content,
            owner: stack.agents.router,
            workflow: JSON.stringify({
              ...workflow,
              description,
              message: `@${agent}: remind me to stretch`,
            }),
          }
        );
        await expect(task.getByText(description, { exact: true })).toBeVisible();
      };
      if (stack.agents.scout) {
        // Scout sorts after Helper, so the correct prefill cannot be the alphabetical fallback.
        await restoreWithPromptFor('scout');
        await openEdit(/@Scout/i);
        await input.press('ControlOrMeta+A');
        await input.press('Backspace');
        await expect(input.locator('[data-slate-placeholder="true"]')).toBeVisible();
        await clock.click();
      }
      await restoreWithPromptFor('helper');
    }
    await openEdit(/@Helper/i);
    const change = 'change reminder to drink water #editschedule';
    await page.keyboard.type(change);
    await page.keyboard.press('Enter');

    const sentEdit = () =>
      lobbyEvents(stack).then((events) =>
        events.find(
          (event) => event.sender === tester.userId && bodyOf(event).endsWith(prefix + change)
        )
      );
    await expect
      .poll(async () => (await sentEdit())?.content['m.mentions'])
      .toEqual({
        user_ids: [stack.agents.helper],
      });
    const sent = (await sentEdit())!;
    expect(sent.content['m.relates_to']).toBeUndefined();
    const edited = await waitForAgentReply(stack, sent.event_id, () => true);
    expect(bodyOf(edited)).not.toContain('Unknown command');

    await clock.click();
    await expect(task).toHaveAttribute('data-schedule-task-id', id);
    if (stack.model === 'stub') {
      await expect(task.getByText('Water reminder', { exact: true })).toBeVisible();
      await expect(
        task.getByText('@helper remind me to drink water', { exact: true })
      ).toBeVisible();
    } else {
      await expect(task).toContainText(/water/i);
    }

    await task.getByRole('button', { name: 'Cancel', exact: true }).click();
    await task.getByRole('button', { name: 'Cancel task', exact: true }).click();
    await waitForThreadEvent(stack, rootId, (event) => bodyOf(event) === `!cancel_schedule ${id}`, {
      description: 'the cancel command in the original task thread',
    });
    await waitForCancellation(id);
    cancelled = true;
    await expect(task).toHaveCount(0);
  } finally {
    if (!cancelled) {
      try {
        const pending = taskId ? undefined : await findPendingSchedule(stack, { rootId });
        const id = taskId ?? (pending && scheduleId(pending));
        if (id) {
          await sendRoomMessage(homeserver, tester.accessToken, roomId, {
            msgtype: 'm.text',
            body: `!cancel_schedule ${id}`,
            ...threadRelation(rootId),
          });
          await waitForCancellation(id, 10_000);
        }
      } catch {
        // Cleanup is best-effort and must not hide the original test failure.
      }
    }
    try {
      if (resetReplyMode) {
        await changeReplyMode('reset', /reply mode override removed|no reply mode override/);
      }
    } finally {
      if (restorePowerLevels) await writePowerLevels(powerLevels);
    }
  }
}

test('editing a scheduled task from the dialog updates it through the agent', async ({
  page,
  stack,
}) => {
  await editScheduleFromOverview(page, stack);
});

test('editing a restored router-owned task reaches its responder in mentions mode', async ({
  page,
  stack,
}) => {
  await editScheduleFromOverview(page, stack, true);
});
