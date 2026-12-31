import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { setComposerFiles } from '../helpers/attachFiles';
import { loginWithPassword } from '../helpers/auth';
import { openMessageMenu } from '../helpers/messageMenu';
import { alignUiActionSync } from '../helpers/uiActionSync';
import {
  createThreadFixture,
  joinRoom,
  matrixFetch,
  sendRoomMessage,
  threadRelation,
} from '../helpers/matrix';
import { expectRoomCompact } from '../helpers/roomViewSwitch';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
} from '../helpers/disposableAccounts';

const computerApi = 'http://127.0.0.1:28179';
const usageHref = 'mindroom://ui/page/usage';
test.use({ video: 'off' });
test.afterEach(async ({ context }) => {
  await context.unrouteAll({ behavior: 'ignoreErrors' });
});

test('agent requests open the active conversation and leave passive history buttons', async ({
  page,
  context,
}, testInfo) => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
  // This journey exercises several sequential requests and navigation paths in one session.
  test.slow();
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const password = randomUUID();
  const register = (username: string) =>
    matrixFetch<{ access_token: string; user_id: string }>(HOMESERVER, '/register', {
      method: 'POST',
      body: JSON.stringify({ username, password, auth: { type: 'm.login.dummy' } }),
    });
  const username = `ui_viewer_${suffix}`;
  const viewer = await register(username);
  const agent = await register(`mindroom_ui_${suffix}`);
  const otherAgent = await register(`mindroom_other_${suffix}`);
  let autoOpenFromHomeservers = [viewer.user_id.slice(viewer.user_id.indexOf(':') + 1)];
  const fixture = await createThreadFixture(HOMESERVER, viewer.access_token, {
    name: 'Agent UI requests',
    topic: 'Local UI action regression',
    rootBody: 'Show the browser while working',
    replyBody: 'The active conversation',
    invite: [agent.user_id, otherAgent.user_id],
  });
  await joinRoom(HOMESERVER, agent.access_token, fixture.roomId);
  await joinRoom(HOMESERVER, otherAgent.access_token, fixture.roomId);
  const otherRoot = await sendRoomMessage(HOMESERVER, viewer.access_token, fixture.roomId, {
    msgtype: 'm.text',
    body: 'Another conversation',
  });
  const otherReply = await sendRoomMessage(HOMESERVER, viewer.access_token, fixture.roomId, {
    msgtype: 'm.text',
    body: `Another conversation reply [Read Usage](${usageHref})`,
    format: 'org.matrix.custom.html',
    formatted_body: `Another conversation reply <a href="${usageHref}">Read Usage</a>`,
    'm.relates_to': { rel_type: 'm.thread', event_id: otherRoot },
  });
  const sendAction = (
    threadId: string | null,
    action: Record<string, unknown>,
    body: string,
    sender = agent
  ) =>
    sendRoomMessage(HOMESERVER, sender.access_token, fixture.roomId, {
      msgtype: 'm.notice',
      body,
      ...(threadId ? { 'm.relates_to': { rel_type: 'm.thread', event_id: threadId } } : {}),
      'io.mindroom.ui_action': {
        version: 1,
        requester_id: viewer.user_id,
        agent_user_id: sender.user_id,
        room_id: fixture.roomId,
        thread_id: threadId,
        ...action,
      },
    });
  const sessions: { agent_user_id: unknown; room_id: unknown; hasProof: boolean }[] = [];
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await context.route(`${computerApi}/**`, (route) => {
    const request = route.request();
    if (
      request.method() === 'POST' &&
      new URL(request.url()).pathname === '/api/computers/sessions'
    ) {
      const { agent_user_id, room_id, openid_token } = request.postDataJSON() as Record<
        string,
        unknown
      >;
      sessions.push({ agent_user_id, room_id, hasProof: Boolean(openid_token) });
    }
    // Exercise real authenticated viewer creation without depending on a running worker/VNC.
    // A nonretryable error settles immediately instead of exercising the startup retry window.
    return route.fulfill({ status: 400, json: { detail: 'Local fixture computer unavailable' } });
  });
  await alignUiActionSync(context, page, HOMESERVER);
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
        mindroom: {
          ...config.mindroom,
          computers: { apiUrl: computerApi },
          uiActions: { autoOpenFromHomeservers },
        },
      },
    });
  });
  await page.setViewportSize({ width: 1600, height: 1000 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username, password });
  const threadPath = (id: string) =>
    `/home/${encodeURIComponent(fixture.roomId)}?threadId=${encodeURIComponent(id)}`;
  const waitForLiveSync = (batch?: Promise<string>) =>
    page.waitForRequest(async (request) => {
      const url = new URL(request.url());
      return (
        url.pathname.endsWith('/sync') &&
        url.searchParams.get('timeout') === '30000' &&
        (!batch || url.searchParams.get('since') === (await batch))
      );
    });
  // A new sync from this batch's token confirms delivery even when the notice row is hidden.
  const waitForActionSync = (body: string) =>
    waitForLiveSync(
      page
        .waitForResponse(
          async (response) =>
            response.ok() &&
            new URL(response.url()).pathname.endsWith('/sync') &&
            (await response.text()).includes(body)
        )
        .then(async (response) => ((await response.json()) as { next_batch: string }).next_batch)
    );
  const clearCachedClientConfig = () =>
    page.evaluate(() => localStorage.removeItem('io.mindroom.client-config:/config.json'));
  const initialLiveSync = waitForLiveSync();
  await page.goto(threadPath(fixture.rootId));
  await expect(page.getByText(fixture.replyBody, { exact: true })).toBeVisible();
  // Cached content can render before the listener is eligible for live delivery.
  await initialLiveSync;
  await page.bringToFront();
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
  const panel = page.getByRole('complementary', { name: 'Computer panel' });
  await sendAction(fixture.rootId, { action: 'show_computer' }, 'Watch my computer');
  await expect(panel).toBeVisible();
  await expect(panel.getByText('Local fixture computer unavailable')).toBeVisible();
  expect(sessions).toHaveLength(1);
  expect(sessions[0]).toMatchObject({ agent_user_id: agent.user_id, room_id: fixture.roomId });
  expect(sessions[0]!.hasProof).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('desktop-agent-computer.png') });
  await panel.getByRole('button', { name: 'Close computer', exact: true }).click();
  await expect(panel).toHaveCount(0);

  // A request in a different thread cannot steal this conversation's UI.
  const passive = await sendAction(
    otherRoot,
    { action: 'show_computer' },
    'Watch the other conversation'
  );
  await sendRoomMessage(HOMESERVER, agent.access_token, fixture.roomId, {
    msgtype: 'm.text',
    body: 'Sync reached the passive request',
    'm.relates_to': { rel_type: 'm.thread', event_id: fixture.rootId },
  });
  await expect(page.getByText('Sync reached the passive request', { exact: true })).toBeVisible();
  await expect(panel).toHaveCount(0);
  await page.goto(threadPath(otherRoot));
  const computerAction = (eventId: string) =>
    page
      .locator(`[data-message-id="${eventId}"]`)
      .getByRole('button', { name: 'Show Computer', exact: true });
  const viewComputer = computerAction(passive);
  await expect(viewComputer).toBeVisible();
  await expect(panel).toHaveCount(0);
  await viewComputer.click();
  await expect(panel).toBeVisible();
  await expect(panel.getByText('Local fixture computer unavailable')).toBeVisible();
  await panel.getByRole('button', { name: 'Close computer', exact: true }).click();
  const liveSync = waitForLiveSync();
  await page.reload();
  // Cached buttons render before initial sync ends; wait for steady-state live delivery.
  await liveSync;
  await expect(viewComputer).toBeVisible();
  await expect(panel).toHaveCount(0);
  expect(sessions).toHaveLength(2);
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);

  await sendAction(
    otherRoot,
    { action: 'open_destination', destination: 'room/settings/mindroom' },
    'Open room MindRoom settings'
  );
  const instructions = page.getByRole('textbox', { name: 'Agent instructions', exact: true });
  const instructionDraft = 'Keep the unsaved room instructions';
  await instructions.fill(instructionDraft);
  const generalBody = 'Open General while room settings are being edited';
  const generalSync = waitForActionSync(generalBody);
  await sendAction(
    otherRoot,
    { action: 'open_destination', destination: 'room/settings/general' },
    generalBody
  );
  await generalSync;
  await expect(instructions).toHaveValue(instructionDraft);
  await page
    .getByRole('dialog')
    .filter({ has: instructions })
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  await expect(instructions).toHaveCount(0);

  await sendAction(otherRoot, { action: 'open_settings', section: 'about' }, 'Open About settings');
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const about = settings.getByRole('banner').getByText('About', { exact: true });
  await expect(about).toBeVisible();
  const account = settings.getByRole('banner').getByText('Account', { exact: true });
  const accountBody = 'Open Account while another Settings page is open';
  const accountSync = waitForActionSync(accountBody);
  const accountRequest = await sendAction(
    otherRoot,
    { action: 'open_settings', section: 'account' },
    accountBody
  );
  await accountSync;
  await expect(about).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  await page
    .locator(`[data-message-id="${accountRequest}"]`)
    .getByRole('button', { name: 'Account', exact: true })
    .click();
  await expect(account).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(account).toHaveCount(0);

  // A new trusted request also opens without an intervening click.
  await sendAction(
    otherRoot,
    {
      action: 'open_destination',
      destination: 'settings/appearance',
      params: { setting: 'messageSpacing' },
    },
    'Open Message spacing'
  );
  const spacing = settings.locator('[data-setting-id="messageSpacing"]');
  await expect(spacing).toHaveAttribute('data-settings-highlight', '');
  await page.keyboard.press('Escape');
  await expect(spacing).toHaveCount(0);

  const threadUrl = page.url();
  const reply = page.locator(`[data-message-id="${otherReply}"]`);
  await reply.hover();
  await reply.getByRole('button', { name: 'Edit Message', exact: true }).click();
  const editor = reply.getByRole('textbox', { name: 'Edit Message', exact: true });
  await editor.fill('Keep this unsaved edit');
  const usageAction = { action: 'open_destination', destination: 'page/usage' };
  const usageRequest = await sendAction(otherRoot, usageAction, 'Open Usage while editing');
  const openUsage = page
    .locator(`[data-message-id="${usageRequest}"]`)
    .getByRole('button', { name: 'Usage', exact: true });
  await expect(openUsage).toBeVisible();
  await expect(openUsage).toBeEnabled();
  await expect(page).toHaveURL(threadUrl);
  await expect(editor).toHaveText('Keep this unsaved edit');
  await openUsage.click();
  await expect(page.getByText('Finish or cancel your current work, then try again.')).toBeVisible();
  await expect(editor).toHaveText('Keep this unsaved edit');
  await expect(page).toHaveURL(threadUrl);
  await reply.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(page).toHaveURL(threadUrl);
  await openUsage.click();
  await expect(page).toHaveURL(/\/usage\/$/);
  await page.goBack();
  await expect(page).toHaveURL(threadUrl);

  const sendApproval = (id: string) =>
    matrixFetch(
      HOMESERVER,
      `/rooms/${encodeURIComponent(fixture.roomId)}/send/io.mindroom.tool_approval/${id}`,
      {
        method: 'PUT',
        accessToken: agent.access_token,
        body: JSON.stringify({
          msgtype: 'io.mindroom.tool_approval',
          body: 'Approval required: save_note',
          approval_id: id,
          tool_name: 'save_note',
          agent_name: 'assistant',
          status: 'pending',
          approvable: true,
          approver_user_id: viewer.user_id,
          requester_id: viewer.user_id,
          approval_scope: {
            id: 'save-note',
            entity_name: 'assistant',
            invoking_agent: 'assistant',
            operation: { tool_name: 'save_note' },
          },
          arguments: { title: id },
          requested_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 600_000).toISOString(),
          thread_id: otherRoot,
          ...threadRelation(otherRoot),
        }),
      }
    );
  await sendApproval('note-one');
  await sendApproval('note-two');
  const review = page.getByRole('region', { name: 'Thread approvals' });
  await review.getByRole('button', { name: 'Review 2', exact: true }).click();
  const approvalDialog = page.getByRole('dialog', { name: /wants to do 2 things/ });
  await approvalDialog.getByRole('button', { name: 'Show 2 calls' }).click();
  await approvalDialog.getByRole('button', { name: 'Deny', exact: true }).first().click();
  const expectReasonSurvives = async (label: string, text: string) => {
    const reason = approvalDialog.getByLabel(label, { exact: true });
    await reason.fill(text);
    const delivered = await sendAction(otherRoot, usageAction, `Open Usage during ${label}`);
    await expect(page.locator(`[data-message-id="${delivered}"]`)).toBeAttached();
    await expect(page).toHaveURL(threadUrl);
    await expect(reason).toHaveValue(text);
  };
  await expectReasonSurvives('Reason for denying call 1 (optional)', 'Keep my individual reason');
  await approvalDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await approvalDialog.getByRole('button', { name: 'Deny all 2', exact: true }).click();
  await expectReasonSurvives('Reason for denying all (optional)', 'Keep my group reason');
  await approvalDialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(approvalDialog).toBeHidden();

  const composer = page.getByTestId('thread-column').locator('[data-editable-name="RoomInput"]');
  const draft = 'Keep this ordinary draft';
  await composer.fill(draft);
  await sendAction(otherRoot, usageAction, 'Open Usage with a persisted draft');
  await expect(page).toHaveURL(/\/usage\/$/);
  await page.goBack();
  await expect(page).toHaveURL(threadUrl);
  await expect(composer).toContainText(draft);

  await expect(reply).toBeVisible();
  await openMessageMenu(page, reply, 'conversation', false);
  await page.getByRole('menuitem', { name: 'Fork from here', exact: true }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('forkAt')).toBe(otherReply);
  const forkUrl = page.url();
  const forkFooter = page.getByTestId('thread-column').locator('[data-footer-of="thread"]');
  const filename = 'fork-notes.txt';
  const fileChip = forkFooter.getByTitle(filename, { exact: true });
  await setComposerFiles(
    page,
    { name: filename, mimeType: 'text/plain', buffer: Buffer.from('Notes for the fork') },
    forkFooter
  );
  await expect(fileChip).toBeVisible();
  const forkUsageBody = 'Open Usage with a staged fork file';
  const forkSync = waitForActionSync(forkUsageBody);
  await sendAction(otherRoot, usageAction, forkUsageBody);
  await forkSync;
  await expect(page).toHaveURL(forkUrl);
  await expect(fileChip).toBeVisible();
  await reply.getByRole('link', { name: 'Read Usage', exact: true }).click();
  await expect(page).toHaveURL(/\/usage\/$/);
  await page.goBack();
  await expect(page).toHaveURL(forkUrl);
  await expect(fileChip).toBeVisible();

  await forkFooter.getByRole('button', { name: 'Cancel Upload', exact: true }).click();
  await expect(fileChip).toHaveCount(0);
  await sendAction(otherRoot, usageAction, 'Open Usage after removing the fork file');
  await expect(page).toHaveURL(/\/usage\/$/);
  await page.goBack();
  await expect(page).toHaveURL(forkUrl);
  await page.goBack();
  await expect(page).toHaveURL(threadUrl);

  await page.setViewportSize({ width: 390, height: 844 });
  await sendAction(otherRoot, { action: 'open_panel', panel: 'members' }, 'Show Members');
  const members = page.getByRole('dialog', { name: 'Members', exact: true });
  await expect(members).toBeVisible();
  await members.getByRole('button', { name: 'Close', exact: true }).click();
  await sendAction(otherRoot, { action: 'show_computer' }, 'Watch on mobile', otherAgent);
  await expect(panel).toBeVisible();
  await expect(panel.getByText('Local fixture computer unavailable')).toBeVisible();
  expect(sessions).toHaveLength(3);
  expect(sessions[2]).toMatchObject({ agent_user_id: otherAgent.user_id });
  const bounds = await panel.boundingBox();
  // The whole page below a phone's top bar.
  const bar = await page.evaluate(
    () => document.querySelector('[data-phone-top-bar]')?.getBoundingClientRect().bottom ?? 0
  );
  expect(bounds).toMatchObject({ x: 0, y: bar, width: 390, height: 844 - bar });
  await page.screenshot({ path: testInfo.outputPath('mobile-agent-computer.png') });

  // Removing deployment trust keeps a fresh request passive, with its button still usable.
  await panel.getByRole('button', { name: 'Close computer', exact: true }).click();
  autoOpenFromHomeservers = [];
  // The loader keeps cached config for a full launch; reload against this policy explicitly.
  await clearCachedClientConfig();
  const untrustedSync = waitForLiveSync();
  await page.reload();
  await untrustedSync;
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
  const unlisted = await sendAction(otherRoot, { action: 'show_computer' }, 'Unlisted server request');
  await expect(page.getByText('Unlisted server request', { exact: true })).toBeVisible();
  await expect(panel).toHaveCount(0);
  expect(sessions).toHaveLength(3);
  await computerAction(unlisted).click();
  await expect(panel).toBeVisible();
  await expect(panel.getByText('Local fixture computer unavailable')).toBeVisible();
  expect(sessions).toHaveLength(4);

  // Room-level requests stay passive in a thread, then work from their room overview.
  await panel.getByRole('button', { name: 'Close computer', exact: true }).click();
  autoOpenFromHomeservers = [viewer.user_id.slice(viewer.user_id.indexOf(':') + 1)];
  await clearCachedClientConfig();
  const restoredSync = waitForLiveSync();
  await page.reload();
  await restoredSync;
  await sendAction(null, { action: 'show_computer' }, 'Historical room computer');
  await sendRoomMessage(HOMESERVER, agent.access_token, fixture.roomId, {
    msgtype: 'm.text',
    body: 'Sync reached the room request',
    'm.relates_to': { rel_type: 'm.thread', event_id: otherRoot },
  });
  await expect(page.getByText('Sync reached the room request', { exact: true })).toBeVisible();
  await expect(panel).toHaveCount(0);
  const overviewUrl = new URL(`/home/${encodeURIComponent(fixture.roomId)}`, page.url()).href;
  const overviewSync = waitForLiveSync();
  await page.goto(overviewUrl);
  await overviewSync;
  // A phone's room menu holds the Compact switch (eb63046c); this reads it there.
  await expectRoomCompact(page, true);
  await expect(page).toHaveURL(overviewUrl);
  await expect(panel).toHaveCount(0);
  expect(sessions).toHaveLength(4);
  await sendAction(null, { action: 'show_computer' }, 'Live room computer');
  await expect(panel).toBeVisible();
  await expect(panel.getByText('Local fixture computer unavailable')).toBeVisible();
  expect(sessions).toHaveLength(5);
  expect(sessions[4]).toMatchObject({ agent_user_id: agent.user_id, room_id: fixture.roomId });
  await expect(page).toHaveURL(overviewUrl);
  expect(pageErrors).toEqual([]);
});
