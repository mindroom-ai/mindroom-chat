import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  allowActiveRunsState,
  allowBackgroundJobsState,
  joinRoom,
  matrixFetch,
  publishActiveRuns,
  registerAgentAccount,
  sendRoomMessage,
  sendStateEvent,
  setAccountData,
} from '../helpers/matrix';

/**
 * Jump to Latest shares the dock without moving when typing changes. Compact docks put it at
 * inline-end unless Following is visible. Full-width job bars lift it without moving the minimap.
 */
const PASSWORD = 'PlaceholderPass!23';
const RUN = Date.now().toString(36);
const TURN_COUNT = 16;
const SHOTS = process.env.JUMP_TO_LATEST_TYPING_SHOTS;
const LONG_NAME = 'Placeholder Assistant With An Extra Long Display Name For Testing';
const SHORT_TYPING = 'Helper is typing...';

type ViewportCase = {
  label: string;
  narrow: boolean;
  useOptions: Parameters<typeof test.use>[0];
};

const CASES: ViewportCase[] = [
  {
    label: 'desktop',
    narrow: false,
    useOptions: { viewport: { width: 1280, height: 800 } },
  },
  {
    label: 'narrow',
    narrow: true,
    useOptions: { viewport: { width: 480, height: 800 } },
  },
  {
    label: 'phone',
    narrow: true,
    useOptions: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
  },
];

type RectBounds = {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
};

const boundsOf = async (locator: Locator, name: string): Promise<RectBounds> => {
  const box = await locator.boundingBox();
  if (!box) throw new Error(`${name} has no bounding box`);
  return {
    left: box.x,
    right: box.x + box.width,
    top: box.y,
    bottom: box.y + box.height,
    width: box.width,
    height: box.height,
  };
};

const expectStableBounds = (before: RectBounds, after: RectBounds, state: string) => {
  for (const edge of ['left', 'right', 'top', 'bottom'] as const) {
    expect(Math.abs(after[edge] - before[edge]), `${state}: ${edge} edge`).toBeLessThanOrEqual(1);
  }
};

const expectCompactEndGap = (gap: number) => {
  // On narrow or touch viewports, a 32 px button is centered in a 44 px lane inset 16 px.
  expect(gap).toBeGreaterThanOrEqual(16);
  expect(gap).toBeLessThanOrEqual(22.5);
};

const typingTextWidths = (locator: Locator) =>
  locator.evaluate((element) => ({ full: element.scrollWidth, visible: element.clientWidth }));

const waitForTypingStrip = async (strip: Locator) => {
  await expect(strip).toBeVisible({ timeout: 30_000 });
  await strip.evaluate((element) =>
    Promise.all(
      element
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
        .map((animation) => animation.finished)
    )
  );
};

const readThreadInsets = (page: Page) =>
  page.evaluate(() => {
    const footer = document.querySelector<HTMLElement>('[data-footer-of="thread"]');
    if (!footer) return null;
    const style = getComputedStyle(footer);
    const composer = Number.parseFloat(style.getPropertyValue('--room-composer-height'));
    const footerHeight = Number.parseFloat(style.getPropertyValue('--room-footer-height'));
    if (!Number.isFinite(composer) || !Number.isFinite(footerHeight)) return null;
    return {
      composer,
      composerOffsetHeight: footer.offsetHeight,
      footerHeight,
      dock: footerHeight - composer,
    };
  });

const saveShot = async (page: Page, name: string): Promise<void> => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};

const verifyJumpToLatestStableWithTyping = async (
  page: Page,
  { label, narrow }: Pick<ViewportCase, 'label' | 'narrow'>
): Promise<void> => {
  const viewer = await registerDisposableUser(`jtl_viewer_${label}_${RUN}`, PASSWORD);
  const agent = await registerAgentAccount(HOMESERVER, `helper_${label}`);
  const longAgent =
    label === 'phone' ? await registerAgentAccount(HOMESERVER, 'long_helper') : null;
  const setDisplayName = ({ userId, accessToken }: typeof agent, displayname: string) =>
    matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(userId)}/displayname`, {
      method: 'PUT',
      accessToken,
      body: JSON.stringify({ displayname }),
    });
  await setDisplayName(viewer, 'Avery');
  await setDisplayName(agent, 'Helper');
  if (longAgent) await setDisplayName(longAgent, LONG_NAME);
  await setAccountData(HOMESERVER, viewer.accessToken, viewer.userId, 'io.mindroom.settings', {
    tourOffered: true,
  });

  const roomId = await createRoom(HOMESERVER, viewer.accessToken, {
    name: `Placeholder room ${label}`,
    invite: longAgent ? [agent.userId, longAgent.userId] : [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  if (longAgent) await joinRoom(HOMESERVER, longAgent.accessToken, roomId);
  await allowActiveRunsState(HOMESERVER, viewer.accessToken, roomId);
  await allowBackgroundJobsState(HOMESERVER, viewer.accessToken, roomId);

  const rootId = await sendRoomMessage(HOMESERVER, viewer.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Placeholder thread message 1: starting the check.',
  });
  let previousEventId = rootId;
  let latestReplyBody = '';
  for (let turn = 1; turn <= TURN_COUNT; turn += 1) {
    if (turn > 1) {
      previousEventId = await sendRoomMessage(HOMESERVER, viewer.accessToken, roomId, {
        msgtype: 'm.text',
        body: `Placeholder thread message ${turn}: checking item ${turn}.`,
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: rootId,
          is_falling_back: true,
          'm.in_reply_to': { event_id: previousEventId },
        },
      });
    }
    latestReplyBody = `Placeholder thread reply ${turn}: item ${turn} is ready.`;
    previousEventId = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: latestReplyBody,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: previousEventId },
      },
    });
  }

  const setTyping = (typing: boolean, { userId, accessToken }: typeof agent) =>
    matrixFetch(
      HOMESERVER,
      `/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(userId)}`,
      {
        method: 'PUT',
        accessToken,
        body: JSON.stringify({ typing, timeout: 120_000 }),
      }
    );
  const startTyping = async (member = agent) => {
    await publishActiveRuns(HOMESERVER, member, roomId, [rootId]);
    await setTyping(true, member);
  };
  const stopTyping = async (member = agent) => {
    await setTyping(false, member);
    await publishActiveRuns(HOMESERVER, member, roomId, []);
  };

  const publishBackgroundJobs = (jobs: Record<string, unknown>[]) =>
    sendStateEvent(
      HOMESERVER,
      agent.accessToken,
      roomId,
      'io.mindroom.background_jobs',
      agent.userId,
      { jobs }
    );

  await page.route('**/v1/local-mindroom/connections', (route) =>
    route.fulfill({ json: { connections: [] } })
  );
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: viewer.username,
    password: PASSWORD,
    showToolCalls: false,
  });
  await page.goto(`/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(rootId)}`);

  const threadFooter = page.locator('[data-footer-of="thread"]');
  const threadArea = threadFooter.locator('xpath=../..');
  const scroller = threadArea.locator('[data-thread-count]').locator('xpath=../..');
  const jumpToLatest = threadArea.getByRole('button', { name: 'Jump to Latest', exact: true });
  const typingStrip = threadArea.getByRole('status').filter({ hasText: SHORT_TYPING });
  const following = threadArea.locator('[data-room-following="true"]');
  const jobsBar = threadArea.locator('[data-jobs-bar]');
  const minimapRail = threadArea.getByTestId('timeline-minimap').getByRole('slider');

  await expect(threadArea.getByText(latestReplyBody).first()).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollHeight - element.clientHeight), {
      timeout: 30_000,
    })
    .toBeGreaterThan(400);

  const showJumpToLatest = () =>
    expect
      .poll(
        async () => {
          await scroller.evaluate((element) => {
            element.scrollTop = 0;
            element.dispatchEvent(new Event('scroll', { bubbles: true }));
          });
          return jumpToLatest.isVisible();
        },
        { timeout: 15_000 }
      )
      .toBe(true);
  await showJumpToLatest();

  await expect(typingStrip).toHaveCount(0);
  await expect(jobsBar).toHaveCount(0);
  await expect(following).toHaveCount(0);
  await expect
    .poll(async () => {
      const insets = await readThreadInsets(page);
      return insets !== null && insets.composer > 0 && insets.dock === 0;
    })
    .toBe(true);
  await page.mouse.move(0, 0);

  const composerBox = await boundsOf(threadFooter, 'Thread composer footer');
  const emptyBox = await boundsOf(jumpToLatest, 'Jump to Latest (empty dock)');
  const emptyGapAboveComposer = composerBox.top - emptyBox.bottom;
  if (narrow) {
    const area = await boundsOf(threadArea, 'Thread area');
    expectCompactEndGap(area.right - emptyBox.right);
    expect(emptyBox.left).toBeGreaterThan(area.left + area.width * 0.75);
    expect(emptyGapAboveComposer).toBeGreaterThanOrEqual(7);
    expect(emptyGapAboveComposer).toBeLessThanOrEqual(9);
    expect(emptyBox.width).toBeLessThanOrEqual(34);
    expect(emptyBox.height).toBeLessThanOrEqual(34);
    expect(Math.abs(emptyBox.width - emptyBox.height)).toBeLessThanOrEqual(1);
  } else {
    expect(emptyGapAboveComposer).toBeGreaterThanOrEqual(15);
    expect(emptyGapAboveComposer).toBeLessThanOrEqual(17);
    expect(emptyBox.width).toBeGreaterThan(90);
  }
  const readEmptyMinimapBox = async (): Promise<RectBounds | null> => {
    if (label === 'phone') return null;
    await expect(minimapRail).toBeVisible();
    return boundsOf(minimapRail, 'Timeline minimap rail (empty dock)');
  };
  const emptyMinimapBox = await readEmptyMinimapBox();
  const expectMinimapStill = async (state: string): Promise<void> => {
    if (!emptyMinimapBox) return;
    const currentBox = await boundsOf(minimapRail, `Timeline minimap rail (${state})`);
    expect(Math.abs(currentBox.top - emptyMinimapBox.top)).toBeLessThanOrEqual(1);
    expect(Math.abs(currentBox.bottom - emptyMinimapBox.bottom)).toBeLessThanOrEqual(1);
  };
  await saveShot(page, `empty-dock-${label}`);

  await startTyping();
  await waitForTypingStrip(typingStrip);
  const typingJumpBox = await boundsOf(jumpToLatest, 'Jump to Latest (typing visible)');
  const stripBox = await boundsOf(typingStrip, 'Typing strip');
  const editorCard = threadFooter.locator('[data-editor-layout]').locator('..');
  const typingEditorBox = await boundsOf(editorCard, 'Editor card below typing');
  expect(typingEditorBox.top - stripBox.bottom, 'gap from typing strip to editor').toBeCloseTo(
    8,
    0
  );
  await expect
    .poll(async () => {
      const insets = await readThreadInsets(page);
      return insets ? Math.abs(insets.dock - (composerBox.top - stripBox.top)) : Infinity;
    })
    .toBeLessThanOrEqual(1);
  await saveShot(page, `typing-visible-${label}`);

  expectStableBounds(emptyBox, typingJumpBox, 'typing visible');
  expect(stripBox.right).toBeLessThanOrEqual(typingJumpBox.left - 8);
  if (narrow) {
    await expect(following).toHaveCount(0);
    const { full, visible } = await typingTextWidths(
      typingStrip.getByText(SHORT_TYPING, { exact: true })
    );
    expect(full).toBeLessThanOrEqual(visible);
    // The slimmer pill sits lower than the arrow, but still shares its row clear of the composer.
    expect(stripBox.height).toBeLessThan(typingJumpBox.height);
    expect(stripBox.top).toBeLessThan(typingJumpBox.bottom);
    expect(stripBox.bottom).toBeLessThanOrEqual(composerBox.top);
  } else {
    expect(Math.abs(stripBox.top - typingJumpBox.top)).toBeLessThanOrEqual(2);
  }
  await expectMinimapStill('typing-visible');

  if (label === 'phone') {
    // Probe both ends of the shifted 44px target and just inside the editor.
    const closeHits = await typingStrip
      .getByRole('button', { name: 'Drop Typing Status' })
      .evaluate((button, composerTop) => {
        const { x, width } = button.getBoundingClientRect();
        return [composerTop - 43, composerTop - 1, composerTop + 1].map((y) =>
          button.contains(document.elementFromPoint(x + width / 2, y))
        );
      }, typingEditorBox.top);
    expect(closeHits).toEqual([true, true, false]);
  }

  await stopTyping();
  await expect(typingStrip).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(async () => (await readThreadInsets(page))?.dock).toBe(0);

  const clearedTypingBox = await boundsOf(jumpToLatest, 'Jump to Latest (typing cleared)');
  expectStableBounds(emptyBox, clearedTypingBox, 'typing cleared');
  await expectMinimapStill('typing-cleared');

  await publishBackgroundJobs([
    {
      job_id: `job_${label}_${RUN}`,
      thread_id: rootId,
      kind: 'tool',
      tool: 'placeholder_task',
      status: 'running',
      requester_id: viewer.userId,
      started_at: new Date().toISOString(),
    },
  ]);
  await expect(jobsBar).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(
      async () => {
        const [jump, jobs] = await Promise.all([jumpToLatest.boundingBox(), jobsBar.boundingBox()]);
        return jump && jobs ? jobs.y - (jump.y + jump.height) : -Infinity;
      },
      { timeout: 15_000 }
    )
    .toBeGreaterThanOrEqual(15);
  await saveShot(page, `jobs-visible-${label}`);

  const jobsJumpBox = await boundsOf(jumpToLatest, 'Jump to Latest (jobs visible)');
  const jobsBox = await boundsOf(jobsBar, 'Background jobs bar');
  expect(jobsBox.top - jobsJumpBox.bottom).toBeGreaterThanOrEqual(15);
  const jobsEditorBox = await boundsOf(editorCard, 'Editor card below jobs');
  expect(jobsEditorBox.top - jobsBox.bottom, 'gap from jobs bar to editor').toBeCloseTo(8, 0);
  await expectMinimapStill('jobs-visible');

  await publishBackgroundJobs([]);
  await expect(jobsBar).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(async () => (await readThreadInsets(page))?.dock).toBe(0);

  const clearedJobsBox = await boundsOf(jumpToLatest, 'Jump to Latest (jobs cleared)');
  expectStableBounds(emptyBox, clearedJobsBox, 'jobs cleared');
  await expectMinimapStill('jobs-cleared');

  if (longAgent) {
    const longSentence = `${LONG_NAME} is typing...`;
    const longStrip = threadArea.getByRole('status').filter({ hasText: longSentence });
    await startTyping(longAgent);
    await waitForTypingStrip(longStrip);
    await expect(following).toHaveCount(0);

    await expect
      .poll(() => page.evaluate(() => matchMedia('(pointer: coarse)').matches), {
        timeout: 10_000,
      })
      .toBe(true);
    const probeTouchEdges = () =>
      jumpToLatest.evaluate((button) => {
        const rect = button.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const leftHit = document.elementFromPoint(centerX - 21, centerY);
        const rightHit = document.elementFromPoint(centerX + 21, centerY);
        const topHit = document.elementFromPoint(centerX, centerY - 21);
        const bottomHit = document.elementFromPoint(centerX, centerY + 21);
        return {
          width: rect.width,
          leftInside: !!leftHit && button.contains(leftHit),
          rightInside: !!rightHit && button.contains(rightHit),
          topInside: !!topHit && button.contains(topHit),
          bottomInside: !!bottomHit && button.contains(bottomHit),
        };
      });

    const defaultInsets = await readThreadInsets(page);
    expect(defaultInsets).not.toBeNull();
    const touchHits = { leftInside: true, rightInside: true, topInside: true, bottomInside: true };
    const expectLaneFillingStrip = async () => {
      const { full, visible } = await typingTextWidths(
        longStrip.getByText(longSentence, { exact: true })
      );
      expect(full, 'the long name fills the available lane').toBeGreaterThan(visible);
      const strip = await boundsOf(longStrip, 'Long typing strip');
      const jump = await boundsOf(jumpToLatest, 'Jump to Latest beside long typing');
      expect(jump.left - strip.right).toBeGreaterThanOrEqual(8);
      expect(jump.left - strip.right).toBeLessThanOrEqual(24);
    };
    await expectLaneFillingStrip();
    expect(await probeTouchEdges()).toMatchObject(touchHits);
    await saveShot(page, 'long-typing-phone');

    const originalDir = await page.evaluate(() => document.documentElement.getAttribute('dir'));
    try {
      await page.evaluate(() => {
        document.documentElement.dir = 'rtl';
      });
      const area = await boundsOf(threadArea, 'RTL thread area');
      const jump = await boundsOf(jumpToLatest, 'RTL Jump to Latest');
      const strip = await boundsOf(longStrip, 'RTL typing strip');
      expectCompactEndGap(jump.left - area.left);
      expect(Math.abs(area.right - strip.right - 16)).toBeLessThanOrEqual(1);
      expect(jump.right + 8).toBeLessThanOrEqual(strip.left);
    } finally {
      await page.evaluate((dir) => {
        if (dir === null) document.documentElement.removeAttribute('dir');
        else document.documentElement.dir = dir;
      }, originalDir);
    }

    const previousFontSize = await page.evaluate(() => document.documentElement.style.fontSize);
    try {
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '75%';
      });
      await expect
        .poll(async () => {
          const [insets, probe] = await Promise.all([readThreadInsets(page), probeTouchEdges()]);
          return (
            insets !== null && insets.composer === insets.composerOffsetHeight && probe.width <= 25
          );
        })
        .toBe(true);
      await expectLaneFillingStrip();
      expect(await probeTouchEdges()).toMatchObject(touchHits);
    } finally {
      await page.evaluate((size) => {
        document.documentElement.style.fontSize = size;
      }, previousFontSize);
      await expect
        .poll(async () => {
          const insets = await readThreadInsets(page);
          return (
            insets !== null &&
            insets.composer === insets.composerOffsetHeight &&
            Math.abs(insets.composer - (defaultInsets?.composer ?? 0)) <= 1
          );
        })
        .toBe(true);
    }
    await stopTyping(longAgent);
    await expect(longStrip).toHaveCount(0);

    // Use a reader other than the latest reply's sender, whose receipts do not count.
    await matrixFetch(
      HOMESERVER,
      `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(previousEventId)}`,
      {
        method: 'POST',
        accessToken: longAgent.accessToken,
        body: JSON.stringify({ thread_id: rootId }),
      }
    );
    await expect(following).toBeVisible();
    const expectCenteredJump = async (state: string) => {
      const area = await boundsOf(threadArea, 'Thread area with Following');
      const jump = await boundsOf(jumpToLatest, `Jump to Latest (${state})`);
      const follower = await boundsOf(following, 'Following');
      expect(Math.abs(jump.left - area.left - (area.right - jump.right))).toBeLessThanOrEqual(2);
      expect(jump.right + 8).toBeLessThanOrEqual(follower.left);
      return jump;
    };
    await expect(typingStrip).toHaveCount(0);
    const followingBefore = await expectCenteredJump('Following only');
    await startTyping();
    await waitForTypingStrip(typingStrip);
    const followingWithTyping = await expectCenteredJump('Following and typing');
    expectStableBounds(followingBefore, followingWithTyping, 'Following and typing');
    expect(
      (await boundsOf(typingStrip, 'Typing strip beside Following')).right + 8
    ).toBeLessThanOrEqual(followingWithTyping.left);
    await saveShot(page, 'following-typing-phone');

    try {
      await page.setViewportSize({ width: 480, height: 390 });
      await expect(following).toHaveCount(1);
      await expect(following).toBeHidden();
      await showJumpToLatest();
      const area = await boundsOf(threadArea, 'Short landscape thread area');
      const jump = await boundsOf(jumpToLatest, 'Jump to Latest with CSS-hidden Following');
      expectCompactEndGap(area.right - jump.right);
      const { full, visible } = await typingTextWidths(
        typingStrip.getByText(SHORT_TYPING, { exact: true })
      );
      expect(full).toBeLessThanOrEqual(visible);
    } finally {
      await page.setViewportSize({ width: 390, height: 844 });
    }
    await stopTyping();
    await expect(typingStrip).toHaveCount(0);
    await expect(following).toBeVisible();
    await showJumpToLatest();
    expectStableBounds(
      followingBefore,
      await expectCenteredJump('Following after typing'),
      'Following after typing'
    );
  }

  await jumpToLatest.click();
  await expect(jumpToLatest).toBeHidden({ timeout: 15_000 });
  await expect
    .poll(
      () =>
        scroller.evaluate(
          (element) => element.scrollHeight - element.scrollTop - element.clientHeight
        ),
      { timeout: 15_000 }
    )
    .toBeLessThanOrEqual(2);
  await expect(threadArea.getByText(latestReplyBody).first()).toBeVisible({ timeout: 15_000 });
  await expectMinimapStill('at-bottom');

  if (label === 'desktop') {
    const approvalsBar = threadArea.locator('[data-approvals-bar]');
    try {
      await page.setViewportSize({ width: 1280, height: 380 });
      await expect
        .poll(async () => {
          const [box, insets] = await Promise.all([
            minimapRail.boundingBox(),
            readThreadInsets(page),
          ]);
          return (
            box !== null &&
            box.y + box.height < 380 &&
            box.height < (emptyMinimapBox?.height ?? Infinity) &&
            insets !== null &&
            insets.composer === insets.composerOffsetHeight &&
            insets.dock === 0
          );
        })
        .toBe(true);
      await page.evaluate(async () => {
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
      });

      const shortRailBefore = await boundsOf(
        minimapRail,
        'Timeline minimap rail (short desktop before approvals)'
      );

      const now = Date.now();
      const approvalId = `approval-${label}-${RUN}`;
      await matrixFetch(
        HOMESERVER,
        `/rooms/${encodeURIComponent(roomId)}/send/io.mindroom.tool_approval/${approvalId}`,
        {
          method: 'PUT',
          accessToken: agent.accessToken,
          body: JSON.stringify({
            msgtype: 'io.mindroom.tool_approval',
            body: 'Approval required: run_placeholder_tool',
            approval_id: approvalId,
            tool_name: 'run_placeholder_tool',
            agent_name: `helper_${label}`,
            status: 'pending',
            approvable: true,
            approver_user_id: viewer.userId,
            requester_id: viewer.userId,
            approval_scope: {
              id: 'placeholder-scope',
              entity_name: `helper_${label}`,
              invoking_agent: `helper_${label}`,
              operation: { tool_name: 'run_placeholder_tool' },
            },
            arguments: { command: 'echo placeholder' },
            requested_at: new Date(now - 60_000).toISOString(),
            expires_at: new Date(now + 3_600_000).toISOString(),
            thread_id: rootId,
            'm.relates_to': {
              rel_type: 'm.thread',
              event_id: rootId,
              is_falling_back: true,
              'm.in_reply_to': { event_id: rootId },
            },
          }),
        }
      );

      await expect(approvalsBar).toBeVisible({ timeout: 30_000 });
      await expect
        .poll(async () => (await readThreadInsets(page))?.dock ?? 0)
        .toBeGreaterThanOrEqual(35);
      await saveShot(page, `approvals-short-${label}`);

      const shortRailAfter = await boundsOf(
        minimapRail,
        'Timeline minimap rail (short desktop with approvals)'
      );
      expect(Math.abs(shortRailAfter.top - shortRailBefore.top)).toBeLessThanOrEqual(1);
      expect(Math.abs(shortRailAfter.bottom - shortRailBefore.bottom)).toBeLessThanOrEqual(1);

      const approvalsBox = await boundsOf(approvalsBar, 'Approvals bar (short desktop)');
      expect(approvalsBox.top).toBeLessThan(shortRailAfter.bottom);

      const railHitMinimap = await minimapRail.evaluate((rail) => {
        const rect = rail.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.bottom - 1);
        return !!hit?.closest('[data-testid="timeline-minimap"]');
      });
      expect(railHitMinimap).toBe(true);

      const barHitApprovals = await approvalsBar.evaluate((bar) => {
        const rect = bar.getBoundingClientRect();
        const hit = document.elementFromPoint(
          rect.left + rect.width / 2,
          rect.top + rect.height / 2
        );
        return !!hit && bar.contains(hit);
      });
      expect(barHitApprovals).toBe(true);
    } finally {
      await page.setViewportSize({ width: 1280, height: 800 });
    }
  }
};

test.use({ launchOptions: CHROMIUM_WITH_SCROLLBARS });

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

for (const { label, narrow, useOptions } of CASES) {
  test.describe(label, () => {
    test.use(useOptions);

    test(`Jump to Latest shares the dock with typing and lifts for jobs (${label})`, async ({
      page,
    }) => {
      test.setTimeout(180_000);
      await verifyJumpToLatestStableWithTyping(page, { label, narrow });
    });
  });
}
