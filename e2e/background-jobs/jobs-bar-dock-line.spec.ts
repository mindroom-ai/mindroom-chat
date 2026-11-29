import { randomUUID } from 'node:crypto';
import { type Page, expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  allowBackgroundJobsState,
  createThreadFixture,
  joinRoom,
  matrixFetch,
  seedRoomOverviewState,
  sendRoomMessage,
  sendStateEvent,
} from '../helpers/matrix';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
} from '../helpers/disposableAccounts';

test.use({ video: 'off' });

// The dock's line: the typing strip and the jobs bar (RoomOverlay.css `DockBars`).
const geometry = (page: Page) =>
  page.evaluate(() => {
    const bar = document.querySelector('[role="region"][aria-label$="background jobs"]');
    const line = bar?.parentElement?.parentElement;
    const strip = [...(line?.children ?? [])].find(
      (child) => child.getAttribute('role') === 'status'
    );
    const box = (element: Element | null | undefined) => {
      if (!element?.getClientRects().length) return null;
      const { left, right, top, bottom } = element.getBoundingClientRect();
      return { left, right, top, bottom };
    };
    return { line: box(line), bar: box(bar), strip: box(strip) };
  });

test('typing shares the jobs line on phones and sits beside it on desktop', async ({
  page,
  context,
}, testInfo) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.setTimeout(3 * 60_000);
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const password = randomUUID();
  const register = (username: string) =>
    matrixFetch<{ access_token: string; user_id: string }>(HOMESERVER, '/register', {
      method: 'POST',
      body: JSON.stringify({ username, password, auth: { type: 'm.login.dummy' } }),
    });
  const username = `dock_viewer_${suffix}`;
  const viewer = await register(username);
  const agent = await register(`mindroom_helper_${suffix}`);
  const readerName = 'Alexandria de la Cruz, reviewing the latest release update';
  const typers = await Promise.all([register(`dock_ana_${suffix}`), register(`dock_mika_${suffix}`)]);
  await Promise.all(
    [agent, ...typers].map((member, index) =>
      matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(member.user_id)}/displayname`, {
        method: 'PUT',
        accessToken: member.access_token,
        body: JSON.stringify({ displayname: [readerName, 'Ana', 'Mika'][index] }),
      })
    )
  );
  const fixture = await createThreadFixture(HOMESERVER, viewer.access_token, {
    name: 'Placeholder room',
    topic: 'Placeholder topic',
    rootBody: 'Placeholder root message',
    replyBody: 'Placeholder reply',
    invite: [agent.user_id, ...typers.map(({ user_id }) => user_id)],
  });
  await joinRoom(HOMESERVER, agent.access_token, fixture.roomId);
  await Promise.all(typers.map((typer) => joinRoom(HOMESERVER, typer.access_token, fixture.roomId)));
  await allowBackgroundJobsState(HOMESERVER, viewer.access_token, fixture.roomId);
  const job = (jobId: string, tool: string) => ({
    job_id: jobId,
    thread_id: fixture.rootId,
    kind: 'tool',
    tool,
    status: 'running',
    requester_id: viewer.user_id,
    started_at: new Date(Date.now() - 30_000).toISOString(),
  });
  const jobs = [
    job('job_1', 'placeholder_task_alpha'),
    { ...job('job_2', 'placeholder_task_beta'), status: 'awaiting_approval' },
  ];
  const publishJobs = (entries: Record<string, unknown>[]) =>
    sendStateEvent(
      HOMESERVER,
      agent.access_token,
      fixture.roomId,
      'io.mindroom.background_jobs',
      agent.user_id,
      { jobs: entries }
    );
  await publishJobs(jobs);
  const sendLatest = (body: string) =>
    sendRoomMessage(HOMESERVER, viewer.access_token, fixture.roomId, { msgtype: 'm.text', body });
  const setTyping = (typing: boolean) =>
    Promise.all(
      typers.map((typer) =>
        matrixFetch(
          HOMESERVER,
          `/rooms/${encodeURIComponent(fixture.roomId)}/typing/${encodeURIComponent(typer.user_id)}`,
          {
            method: 'PUT',
            accessToken: typer.access_token,
            body: JSON.stringify({ typing, timeout: 120_000 }),
          }
        )
      )
    );
  await context.route('**/config.json', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      json: {
        ...config,
        homeserverList: [HOMESERVER],
        defaultHomeserver: 0,
        allowCustomHomeservers: true,
        hashRouter: { enabled: false },
        auth: { allowRegistration: false, disablePasswordLogin: false },
      },
    });
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username, password });
  await seedRoomOverviewState({
    page,
    roomId: fixture.roomId,
    userId: viewer.user_id,
    viewMode: 'classic',
  });
  await page.goto(`/home/${encodeURIComponent(fixture.roomId)}`);
  await expect(page.getByTestId('room-virtual-inner')).toBeVisible({ timeout: 30_000 });
  const latestBody = 'Latest message for the read receipt';
  const latest = await sendLatest(latestBody);
  await expect(page.getByText(latestBody, { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText('Catching up...', { exact: true })).toHaveCount(0, {
    timeout: 60_000,
  });
  const bar = page.getByRole('region', { name: '2 background jobs' });
  const title = bar.getByRole('button', { name: /^2 (?:background )?jobs\b/ });
  const strip = page.locator('[role="status"]').filter({ hasText: /are typing\.\.\.$/ });
  const rows = bar.getByRole('listitem');
  const inline = page.locator('[data-inline-typing]');
  const count = inline.getByText('2 typing', { exact: true });
  const following = page.locator('[data-room-following]');
  const reader = following.getByRole('button', {
    name: `${readerName} is following the conversation.`,
  });
  const expectWholeCount = async () => {
    await expect(count).toBeVisible();
    expect(
      await count.evaluate((label) => {
        const wrapper = label.parentElement!.getBoundingClientRect();
        const bar = label.closest('[data-jobs-bar]')!;
        const toggle = bar.querySelector('button[aria-expanded]');
        const preceding = bar.querySelector('[data-job-folded]')
          ? toggle?.parentElement?.parentElement
          : toggle;
        const control = bar.querySelector('[data-job-open], button[aria-label="Stop all"]');
        const range = document.createRange();
        range.selectNodeContents(label);
        const ink = range.getBoundingClientRect();
        return (
          ink.width > 0 &&
          ink.left >= wrapper.left &&
          ink.right <= wrapper.right + 0.5 &&
          preceding != null &&
          preceding.getBoundingClientRect().right <= wrapper.left + 0.5 &&
          preceding.scrollWidth <= preceding.clientWidth + 1 &&
          control !== null &&
          wrapper.right <= control.getBoundingClientRect().left
        );
      })
    ).toBe(true);
  };
  await expect(bar).toBeVisible();

  // At normal page zoom 375 px is below the room's rem-based compact threshold.
  await page.setViewportSize({ width: 375, height: 812 });
  await matrixFetch(
    HOMESERVER,
    `/rooms/${encodeURIComponent(fixture.roomId)}/receipt/m.read/${encodeURIComponent(latest)}`,
    { method: 'POST', accessToken: agent.access_token, body: '{}' }
  );
  await expect(reader).toBeVisible({ timeout: 60_000 });
  const readerWidth = (await reader.boundingBox())!.width;
  await title.click();
  await expect(rows).toHaveCount(2);
  const beforeTyping = await geometry(page);
  await setTyping(true);
  await expectWholeCount();
  await expect(reader).toBeVisible();
  expect((await reader.boundingBox())!.width).toBeLessThan(readerWidth / 2);
  await expect(strip).toBeHidden();
  await expect(bar.getByRole('button', { name: /^2 jobs\b.*needs approval/ })).toBeVisible();
  await expect(bar.locator('[data-needs-approval] > svg')).toBeVisible();
  const typedWhileListed = await geometry(page);
  expect(typedWhileListed.bar!.left).toBeCloseTo(typedWhileListed.line!.left, 0);
  expect(typedWhileListed.bar!.right).toBeCloseTo(typedWhileListed.line!.right, 0);
  expect(typedWhileListed.line!.top).toBeCloseTo(beforeTyping.line!.top, 0);
  await page.screenshot({ path: testInfo.outputPath('phone-typed-while-listed.png') });
  await title.press('Escape');
  await expect(rows).toHaveCount(0);
  await expectWholeCount();
  const closed = await geometry(page);
  expect(closed.line!.top).toBeCloseTo(typedWhileListed.line!.top, 0);
  await reader.click();
  await expect(page.getByText('Seen by', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Seen by', { exact: true })).toBeHidden();

  // One waiting workflow can show Open, Thread and Stop together in the folded room bar.
  await publishJobs([
    { ...jobs[1], kind: 'workflow', workflow: 'wf-11111111111111111111111111111111' },
  ]);
  const folded = page.locator('[data-job-folded]');
  await expect(folded.locator('[data-job-open], [data-job-thread], [data-cancel-job]')).toHaveCount(3);
  await expect(folded.getByRole('button', { name: 'Workflow', exact: true })).toBeVisible();
  await expect(folded.getByRole('button', { name: 'Review approval: Workflow' })).toBeVisible();
  await expectWholeCount();

  // A desktop: the mouse rests on the title while the standalone strip's button has the keyboard.
  await publishJobs(jobs);
  await sendLatest('Next message, not yet read');
  await expect(following).toHaveCount(0);
  await page.mouse.move(0, 0);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(inline).toBeHidden();
  await expect(strip).toBeVisible();
  const drop = strip.getByRole('button');
  await drop.focus();
  await title.hover();
  await expect(rows).toHaveCount(2);
  await expect(drop).toBeFocused();
  const focused = await geometry(page);
  expect(focused.strip!.right).toBeLessThan(focused.bar!.left);
  await page.screenshot({ path: testInfo.outputPath('desktop-focused-strip.png') });
  await setTyping(false);
});
