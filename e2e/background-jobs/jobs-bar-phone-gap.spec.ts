import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  allowBackgroundJobsState,
  createThreadFixture,
  joinRoom,
  sendStateEvent,
} from '../helpers/matrix';

test.use({ video: 'off', viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true });

for (const pageZoom of [100, 80]) {
  test(`the folded jobs bar fits above the phone composer at ${pageZoom}% Page Zoom`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
    const password = randomUUID();
    const username = `jobs_gap_${randomUUID().slice(0, 8)}`;
    const viewer = await registerDisposableUser(username, password);
    const agent = await registerDisposableUser(`mindroom_${username}`, password);
    const fixture = await createThreadFixture(HOMESERVER, viewer.accessToken, {
      name: 'Release prep',
      topic: 'Placeholder',
      rootBody: 'Run the test suite',
      replyBody: 'Started the suite',
      invite: [agent.userId],
    });
    await joinRoom(HOMESERVER, agent.accessToken, fixture.roomId);
    await allowBackgroundJobsState(HOMESERVER, viewer.accessToken, fixture.roomId);
    await sendStateEvent(
      HOMESERVER,
      agent.accessToken,
      fixture.roomId,
      'io.mindroom.background_jobs',
      agent.userId,
      {
        jobs: [
          {
            job_id: 'job_1',
            thread_id: fixture.rootId,
            kind: 'tool',
            tool: 'run_shell_command',
            status: 'running',
            requester_id: viewer.userId,
            started_at: new Date().toISOString(),
          },
        ],
      }
    );
    await page.route('**/config.json', async (route) => {
      const config = await (await route.fetch()).json();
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
    await seedSettings(page, { pageZoom, showUsageDetails: false });
    await loginWithPassword(page, { homeserver: HOMESERVER, username, password });
    await page.goto(
      `/home/${encodeURIComponent(fixture.roomId)}?threadId=${encodeURIComponent(fixture.rootId)}`
    );

    const bar = page.locator('[data-jobs-bar]');
    const footer = page.locator('[data-footer-of="thread"]');
    const title = bar.locator('button[aria-expanded="false"]');
    await expect(page.locator('html')).toHaveCSS('font-size', `${(16 * pageZoom) / 100}px`);
    await expect(title).toHaveText('Run a command', { timeout: 60_000 });
    await expect.soft
      .poll(
        () =>
          title.evaluate((button) => {
            const range = document.createRange();
            range.selectNodeContents(button);
            return button.getBoundingClientRect().width - range.getBoundingClientRect().width;
          }),
        { message: 'The folded title button has spare width beyond its text' }
      )
      .toBeGreaterThanOrEqual(1);

    const cdp = await page.context().newCDPSession(page);
    // composerStackGap is 0.5rem, including when Page Zoom changes the root font size.
    const stackGap = (8 * pageZoom) / 100;
    for (const bottom of [0, 34, 0, 14]) {
      // eslint-disable-next-line no-await-in-loop -- Apply and check each inset before changing it again.
      await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom } });
      // eslint-disable-next-line no-await-in-loop -- Wait for the new inset before measuring the gap.
      await expect(footer).toHaveCSS('padding-bottom', `${Math.max(stackGap, bottom)}px`);
      // eslint-disable-next-line no-await-in-loop -- Check the dock has followed the footer at this inset.
      await expect.soft
        .poll(
          () =>
            footer.evaluate((element, gap) => {
              const jobs = document.querySelector('[data-jobs-bar]');
              if (!jobs) return Infinity;
              return Math.abs(
                element.getBoundingClientRect().top - jobs.getBoundingClientRect().bottom - gap
              );
            }, stackGap),
          { message: `The bar-to-footer gap is ${stackGap}px at a ${bottom}px safe area` }
        )
        .toBeLessThanOrEqual(0.6);
    }
  });
}
