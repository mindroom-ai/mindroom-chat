import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { modelCatalogStorageKey } from '../../src/app/preferences/accountStorageKeys';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createDefaultThreadFilterState,
  joinRoom,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
  sendStateEvent,
} from '../helpers/matrix';

test('a chronological room keeps tools recoverable and renders rich messages in place', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
  const reader = await registerDisposableUser(`room_reader_${Date.now()}`, 'workshop-sample-login');
  const agent = await registerAgentAccount(HOMESERVER, 'workshop_helper');
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Workshop planning',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  const list = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Workshop references\n- Venue notes\n- Drawing guide\n\nBring a spare pencil.',
    format: 'org.matrix.custom.html',
    formatted_body:
      '<p>Workshop references</p><p>- <a href="https://example.org/venue">Venue notes</a></p>' +
      '<p>- <a href="https://example.org/guide">Drawing guide</a></p>' +
      '<blockquote><p>Bring a spare pencil.</p></blockquote>',
  });
  const mention = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
    msgtype: 'm.text',
    body: '@here, the workshop starts at noon.',
    format: 'org.matrix.custom.html',
    formatted_body: '<p>@room, the workshop starts at noon.</p>',
    'm.mentions': { room: true },
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await seedSettings(page, { useSystemTheme: false, themeId: 'dark-theme' });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  const route = `/home/${encodeURIComponent(roomId)}/`;
  await seedRoomOverviewState({
    page,
    roomId,
    userId: reader.userId,
    viewMode: 'threaded',
    filterState: { ...createDefaultThreadFilterState(), sortBy: 'natural' },
  });
  await page.goto(route);
  const row = (id: string) => page.locator(`[data-message-id="${id}"]`);
  const linkList = row(list).getByRole('list');
  await expect(linkList.getByRole('listitem')).toHaveCount(2);
  await expect(linkList).toHaveCSS('list-style-type', 'disc');
  await expect(linkList.getByRole('link', { name: 'Venue notes' })).toHaveCSS(
    'text-decoration-line',
    'underline'
  );
  await expect(row(mention).locator('[data-room-mention]')).toHaveText('@here');
  await expect(page.getByRole('separator', { name: 'Today' })).toBeVisible();

  const bar = page.locator('[data-room-thread-overview]');
  const toggle = page.locator('[data-thread-filter-bar-toggle]').filter({ visible: true });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(bar).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+f');
  await expect(bar.locator('[data-search-input]')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(bar).toHaveCount(0);
  await toggle.click();
  await expect(bar.getByText('Natural', { exact: true })).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await expect(bar.locator('[data-time-filter-button]')).toBeVisible();
  await toggle.click();
  await expect(bar).toHaveCount(0);
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(bar).toHaveCount(0);

  const classic = await page.context().newPage();
  await classic.goto(route);
  await seedRoomOverviewState({
    page: classic,
    roomId,
    userId: reader.userId,
    viewMode: 'classic',
  });
  await classic.reload();
  await expect(classic.locator('[data-room-footer] [data-editor-layout="stacked"]')).toBeVisible();
  await expect(classic.locator('[data-room-mention]')).toHaveText('@here');
  await expect(classic.locator('[data-room-thread-overview]')).toHaveCount(0);

  await classic.keyboard.press('ControlOrMeta+f');
  const find = classic.getByRole('search', { name: 'Find in conversation' });
  const query = find.getByRole('searchbox');
  await expect(query).toBeFocused();
  await query.fill('@here');
  await expect(find.getByText('1 of 1', { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      classic
        .locator(`[data-message-id="${mention}"] [data-room-mention]`)
        .evaluate((pill) =>
          [...(CSS.highlights.get('mindroom-find-active') ?? [])].some(
            (range) => range.toString() === '@here' && pill.contains(range.startContainer)
          )
        )
    )
    .toBe(true);
  await query.fill('@room');
  await expect(find.getByText('No matches', { exact: true })).toBeVisible();
});

test('an agent room keeps all composer controls reachable at narrow and wide widths', async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
  const reader = await registerDisposableUser(`format_reader_${Date.now()}`, randomUUID());
  const agent = await registerAgentAccount(HOMESERVER, 'format_helper');
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Sketch planning',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  await sendStateEvent(HOMESERVER, reader.accessToken, roomId, 'io.mindroom.thread_mode', '', {
    mode: 'thread',
  });
  const rootId = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Meet in the studio.',
  });
  await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'I will bring paper.',
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: rootId,
      is_falling_back: true,
      'm.in_reply_to': { event_id: rootId },
    },
  });

  // Use the real model chip from a cached catalog; no live model or edit request is needed.
  await page.addInitScript(
    ({ key, room, agentId }) => {
      localStorage.setItem('mindroom.threadColumn.layout', '"beside"');
      localStorage.setItem(
        key,
        JSON.stringify({
          version: 1,
          rooms: {
            [room]: [
              {
                runtime: { userId: agentId, deviceId: 'FIXTURE', curveKey: 'fixture' },
                agentUserIds: [agentId],
                supportsRootModel: true,
                models: [{ key: 'sketch', id: 'sketch', provider: 'sample' }],
                inherited: [],
              },
            ],
          },
        })
      );
    },
    { key: modelCatalogStorageKey(reader.userId), room: roomId, agentId: agent.userId }
  );
  const api = 'http://127.0.0.1:29597';
  await context.route('**/config.json', async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as Record<string, unknown>;
    await route.fulfill({ response, json: { ...config, mindroom: { computers: { apiUrl: api } } } });
  });
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  };
  const responses = new Map([
    ['/api/client-sessions/health', { status: 'ok', service: 'mindroom' }],
    ['/api/client-sessions', { session_token: randomUUID(), expires_at: Date.now() / 1000 + 3600 }],
    ['/api/composer/v1/status', { enabled: true, max_text_chars: 1000, max_instruction_chars: 100 }],
    ['/api/dictation/v1/status', { enabled: true }],
  ]);
  await context.route(`${api}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: cors });
    } else {
      const json = responses.get(path);
      await route.fulfill({ status: json ? 200 : 404, headers: cors, json: json ?? {} });
    }
  });
  await page.setViewportSize({ width: 1180, height: 900 });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await page.evaluate((route) => {
    window.history.pushState(null, '', route);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, `/home/${encodeURIComponent(roomId)}/`);
  await page
    .locator('[data-room-view-switch][aria-pressed="true"]')
    .filter({ visible: true })
    .click();

  const footer = page.locator('[data-room-footer][data-footer-of="room"]');
  const grid = footer.locator('[data-editor-layout]');
  const text = footer.locator('[data-editable-name="RoomInput"]');
  const poll = footer.getByRole('button', { name: 'Create poll' });
  const aiEdit = footer.getByRole('button', { name: 'AI edit' });
  const formatting = footer.getByRole('button', { name: 'Formatting', exact: true });
  const toolbar = footer.getByRole('toolbar', { name: 'Formatting' });
  await text.fill('Bring a sketch.');
  await expect(aiEdit).toBeVisible({ timeout: 20_000 });
  await expect(poll).toBeVisible();
  await expect(
    footer.getByRole('button', { name: /^Choose model for the next thread/ })
  ).toBeVisible();
  await expect(footer.getByRole('button', { name: 'Dictate', exact: true })).toBeVisible();
  await formatting.click();
  await expect(toolbar).toBeVisible();

  // Resize the real window accounting for the space the sidebar and gutters take up.
  const resizeComposer = (width: number) =>
    expect
      .poll(async () => {
        const { frame, viewport } = await grid.evaluate((element) => ({
          frame: Math.round(element.parentElement!.getBoundingClientRect().width),
          viewport: window.innerWidth,
        }));
        if (frame !== width) {
          await page.setViewportSize({ width: viewport + width - frame, height: 900 });
        }
        return frame;
      })
      .toBe(width);

  await resizeComposer(648);
  const draftBox = (await text.boundingBox())!;
  const toolbarBox = (await toolbar.boundingBox())!;
  expect(toolbarBox.y, 'formatting sits below the draft').toBeGreaterThanOrEqual(
    draftBox.y + draftBox.height - 1
  );
  expect(
    toolbarBox.y + toolbarBox.height,
    'formatting clears the controls row'
  ).toBeLessThanOrEqual((await poll.boundingBox())!.y);

  await resizeComposer(740);
  const lastFormat = (await toolbar.getByRole('button').last().boundingBox())!;
  const emoji = (await footer.getByRole('button', { name: 'Emoji', exact: true }).boundingBox())!;
  expect(
    Math.abs(lastFormat.y - emoji.y),
    'formatting now shares the controls row'
  ).toBeLessThan(5);
  expect(lastFormat.x + lastFormat.width, 'formatting stops before Emoji').toBeLessThan(emoji.x);

  await formatting.click();
  await expect(toolbar).toBeHidden();
  await page.getByRole('button', { name: 'Open thread: Meet in the studio.', exact: true }).click();
  const splitter = page.getByTestId('thread-column').getByRole('separator');
  await splitter.press('End');
  await expect.poll(async () => Math.round((await footer.boundingBox())!.width)).toBe(360);

  const frame = await grid.evaluate((element) => {
    const { left, right } = element.parentElement!.getBoundingClientRect();
    return { left, right };
  });
  const send = footer.getByRole('button', { name: 'Send message', exact: true });
  const sendBox = (await send.boundingBox())!;
  const draft = (await text.boundingBox())!;
  expect(sendBox.y, 'the draft stays above Send').toBeGreaterThanOrEqual(draft.y + draft.height - 1);
  expect(sendBox.x, 'Send starts inside the composer').toBeGreaterThanOrEqual(frame.left);
  expect(sendBox.x + sendBox.width, 'Send ends inside the composer').toBeLessThanOrEqual(frame.right);
  await send.click({ trial: true });
});
