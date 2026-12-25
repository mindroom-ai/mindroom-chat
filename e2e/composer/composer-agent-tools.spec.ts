import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { modelCatalogStorageKey } from '../../src/app/preferences/accountStorageKeys';
import { DEBUG_MODE_KEY } from '../../src/app/diagnostics/debugMode';
import { openComposerMenu } from '../helpers/attachFiles';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { joinRoom, registerAgentAccount, sendRoomMessage, sendStateEvent } from '../helpers/matrix';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  CHROMIUM_WITH_SCROLLBARS,
} from '../helpers/disposableAccounts';

const roomFooter = (page: Page) => page.locator('[data-room-footer][data-footer-of="room"]');
const button = (page: Page, name: string) =>
  roomFooter(page).getByRole('button', { name, exact: true });
const expectFormats = (scope: Locator) =>
  expect(
    scope.getByRole('toolbar', { name: 'Formatting' }).locator('button[aria-pressed]')
  ).toHaveCount(11);

test.use({ launchOptions: CHROMIUM_WITH_SCROLLBARS });

test('an agent room keeps all composer controls reachable at narrow and wide widths', async ({
  page,
  context,
}, testInfo) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.setTimeout(120_000);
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

  // Use the real model chip from a cached catalog; no live model or edit request is needed.
  const catalog = {
    runtime: { userId: agent.userId, deviceId: 'FIXTURE', curveKey: 'fixture' },
    agentUserIds: [agent.userId],
    supportsRootModel: true,
    models: [
      {
        key: 'sketch',
        id: 'sketch',
        display_name: 'Sketch',
        provider: 'sample',
        reasoning_levels: ['low', 'high'],
        reasoning_default: 'low',
      },
    ],
    inherited: [],
  };
  await page.addInitScript(
    ({ key, value, debugKey }) => {
      localStorage.setItem('mindroom.threadColumn.layout', '"beside"');
      localStorage.setItem(debugKey, '1');
      localStorage.setItem(key, value);
    },
    {
      debugKey: DEBUG_MODE_KEY,
      key: modelCatalogStorageKey(reader.userId),
      value: JSON.stringify({ version: 1, rooms: { [roomId]: [catalog] } }),
    }
  );
  // An inert, distinct origin keeps these status routes out of the app's service worker.
  const api = 'http://127.0.0.1:29597';
  await context.route('**/config.json', async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as Record<string, unknown>;
    await route.fulfill({
      response,
      json: { ...config, mindroom: { computers: { apiUrl: api } } },
    });
  });
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  };
  const responses = new Map([
    ['/api/client-sessions/health', { status: 'ok', service: 'mindroom' }],
    ['/api/client-sessions', { session_token: randomUUID(), expires_at: Date.now() / 1000 + 3600 }],
    [
      '/api/composer/v1/status',
      { enabled: true, max_text_chars: 1000, max_instruction_chars: 100 },
    ],
    ['/api/dictation/v1/status', { enabled: true }],
  ]);
  await context.route(`${api}/**`, (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const json = responses.get(new URL(request.url()).pathname);
    return route.fulfill({ status: json ? 200 : 404, headers: cors, json: json ?? {} });
  });
  await page.setViewportSize({ width: 1180, height: 900 });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  const roomPath = `/home/${encodeURIComponent(roomId)}/`;
  const navigate = (path: string) =>
    page.evaluate((route) => {
      window.history.pushState(null, '', route);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, path);
  await navigate(roomPath);
  await page
    .locator('[data-room-view-switch][aria-pressed="true"]')
    .filter({ visible: true })
    .click();

  const room = roomFooter(page);
  const text = room.locator('[data-editable-name="RoomInput"]');
  const draft = 'Bring a sketch.';
  const formatting = button(page, 'Formatting');
  const checkModel = async (scope: Locator, name: RegExp, dialogName = name) => {
    const model = scope.getByRole('button', { name });
    await model.click();
    const picker = page.getByRole('dialog', { name: dialogName });
    await expect(picker.getByRole('button', { name: /^Sketch/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(picker).toBeHidden();
  };
  const modelName = /^Choose model for the next thread/;
  const threadModelName = /^Choose model(?:,|$)/;
  const checkThreadModel = () => checkModel(thread, threadModelName, /^Model for this thread/);
  const roomModel = room.getByRole('button', { name: modelName });
  const checkActions = async () => {
    const menu = await openComposerMenu(page, room);
    await expect(menu.getByRole('menuitem', { name: 'Create poll', exact: true })).toBeEnabled();
    await expect(
      menu.getByRole('menuitem', { name: 'Attach app logs', exact: true })
    ).toBeEnabled();
    const voice = menu.getByRole('menuitem', { name: 'Record voice message', exact: true });
    await expect(voice).toBeEnabled();
    await expect(voice).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+Space');
    await expect(voice.locator('kbd[data-keys]')).toHaveAttribute(
      'data-keys',
      process.platform === 'darwin' ? '⌃⇧Space' : 'Ctrl+Shift+Space'
    );
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
  };
  const expectFullControls = async () => {
    await expect(button(page, 'AI edit')).toBeVisible({ timeout: 20_000 });
    await expect(button(page, 'Dictate')).toBeVisible();
    await expect(roomModel).toBeVisible();
  };
  await expect(button(page, 'Dictate')).toBeVisible({ timeout: 20_000 });
  const record = button(page, 'Record voice message');
  await expect(record).toBeEnabled();
  await expect(button(page, 'Send message')).toHaveCount(0);
  await text.fill(draft);
  await expect(record).toHaveCount(0);
  await expectFullControls();
  await checkModel(room, modelName);
  await checkActions();
  await formatting.click();
  await checkModel(room, modelName);
  await expectFormats(room);
  await button(page, 'Hide formatting').click();
  await checkModel(room, modelName);

  await navigate(`${roomPath}?threadId=${encodeURIComponent(rootId)}`);
  const column = page.getByTestId('thread-column');
  const thread = column.locator('[data-footer-of="thread"]');
  const threadText = thread.locator('[data-editable-name="RoomInput"]');
  const threadDraft = 'Thread-only draft.';
  const threadFormatting = thread.getByRole('button', { name: 'Formatting', exact: true });
  const splitter = column.getByRole('separator');
  await splitter.press('Home');
  await threadText.fill(threadDraft);
  await expect(thread.getByRole('button', { name: 'AI edit', exact: true })).toBeVisible();
  await expect(thread.getByRole('button', { name: 'Dictate', exact: true })).toBeVisible();
  await checkThreadModel();
  await threadFormatting.click();
  await expectFormats(thread);
  await thread.getByRole('button', { name: 'Send message', exact: true }).click({ trial: true });
  await checkThreadModel();
  await thread.getByRole('button', { name: 'Hide formatting', exact: true }).click();
  await checkThreadModel();
  await splitter.press('End');
  await expect.poll(() => room.evaluate((footer) => footer.clientWidth)).toBe(360);
  await expect(text).toHaveText(draft);
  await expectFullControls();
  await formatting.click();
  await expectFormats(room);

  const plus = button(page, 'More actions');
  const dismissAt = async (destination = plus) => {
    const menu = page.getByRole('menu', { name: 'More actions', exact: true });
    await plus.click();
    await expect(menu).toBeVisible();
    const { x, y, width, height } = (await destination.boundingBox())!;
    // The backdrop, not the covered trigger, receives this press.
    await page.mouse.click(x + width / 2, y + height / 2);
    await expect(menu).toBeHidden();
  };
  await text.fill(draft);
  await text.press('ControlOrMeta+b');
  await dismissAt();
  await expect(text).toBeFocused();
  await page.keyboard.press('Space');
  await page.keyboard.press('Period');
  await expect(text).toHaveText(`${draft} .`);
  await expect(text.locator('strong')).toHaveText('.');
  await expect(threadText).toHaveText(threadDraft);
  await dismissAt(threadText);
  await expect(text).not.toBeFocused();

  const send = button(page, 'Send message');
  await page.setViewportSize({ width: page.viewportSize()!.width, height: 240 });
  await expect
    .poll(() =>
      room.evaluate((footer) => (footer as HTMLElement).offsetParent?.clientHeight ?? Infinity)
    )
    .toBeLessThanOrEqual(240);
  await expect.poll(() => room.evaluate((footer) => footer.clientWidth)).toBe(360);
  await expectFullControls();
  await expectFormats(room);
  await send.click({ trial: true });

  // Use the app's Page Zoom and keep the thread split at its minimum in RTL.
  await page.setViewportSize({ width: 1770, height: 1350 });
  await page
    .getByRole('button', { name: /^Open account menu for / })
    .first()
    .click();
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  await settings.locator('[data-setting-id="pageZoom"]').getByRole('button').click();
  await page.getByRole('menuitemradio', { name: '150%', exact: true }).click();
  await expect(page.locator('html')).toHaveCSS('font-size', '24px');
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();
  await page.evaluate(() => {
    document.documentElement.dir = 'rtl';
  });
  await splitter.press('End');
  await expectFullControls();
  await expect.poll(() => room.evaluate((footer) => footer.clientWidth)).toBe(360);
  await expectFormats(room);
  expect((await roomModel.boundingBox())!.x).toBeGreaterThan((await send.boundingBox())!.x);
  await roomModel.click({ trial: true });
  await button(page, 'Bold').click({ trial: true });
  await button(page, 'Hide formatting').click({ trial: true });
  await button(page, 'Dictate').click({ trial: true });
  await send.click({ trial: true });

  // Navigation and Members can leave less room than the ordinary conversation pane.
  await navigate(roomPath);
  await page.evaluate(() => {
    document.documentElement.dir = 'ltr';
  });
  await button(page, 'Hide formatting').click();
  const checkAtMax = async (handle: Locator) => {
    await handle.press('End');
    const max = (await handle.getAttribute('aria-valuemax')) ?? '';
    await expect(handle).toHaveAttribute('aria-valuenow', max);
    await expect(page.locator('[data-panel-motion]')).toHaveCount(0);
    await expectFullControls();
    await expect(formatting.getByText('Aa', { exact: true })).toBeVisible();
    await formatting.click();
    await expectFormats(room);
    for (const control of await room.locator('[data-editor-layout]').getByRole('button').all()) {
      // eslint-disable-next-line no-await-in-loop
      await control.click({ trial: true });
    }
    await button(page, 'Hide formatting').click();
    await send.click({ trial: true });
  };
  const nav = page.getByRole('separator', { name: 'Resize navigation panel' });
  await page.setViewportSize({ width: 940, height: 900 });
  await checkAtMax(nav);
  await page.setViewportSize({ width: 1032, height: 900 });
  await nav.press('Home');
  // Widening the row can bring the saved Members panel back beside the room.
  const showMembers = page.getByRole('button', { name: 'Show Members', exact: true });
  if (await showMembers.isVisible()) await showMembers.click();
  await checkAtMax(page.getByRole('separator', { name: 'Resize member panel' }));

  // Opening the picker revalidates the cached catalog, but no fixture runtime can answer.
  // Start the phone check with a fresh subscription.
  await page.reload();
  await expectFullControls();
  await expect(text).toHaveText(`${draft} .`);
  await expect(page.locator('html')).toHaveCSS('font-size', '24px');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.mouse.move(0, 0);
  const clear = 'rgba(0, 0, 0, 0)';
  await expect.soft(roomModel).toHaveCSS('background-color', clear);
  await roomModel.click();
  const picker = page.getByRole('dialog', { name: modelName });
  await expect(picker.getByRole('button', { name: /^Sketch/ })).toBeVisible();
  const openTrigger = room.getByRole('button', { name: modelName, includeHidden: true });
  await expect(openTrigger).toHaveAttribute('aria-expanded', 'true');
  await expect(openTrigger).not.toHaveCSS('background-color', clear);
  await expect(openTrigger).toHaveCSS('backdrop-filter', 'none');
  await page.screenshot({ path: testInfo.outputPath('phone-model-open.png') });
});
