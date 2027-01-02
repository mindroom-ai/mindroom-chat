import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { buildLoginPath } from '../env';
import { activeAccountButton, chooseFromAccountMenu, loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { sendRoomMessage, sendThreadInRoom, threadRelation } from '../helpers/matrix';
import { pressPaletteShortcut } from '../helpers/paletteShortcut';
import { threadPath } from '../helpers/threadHistory';
import { onWebKitPage, WEBKIT_EXECUTABLE } from '../helpers/webkit';

const PASSWORD = 'live-tab-spec-password';
const PAUSED_TITLE = 'Chat is paused in this tab';
const paused = (page: Page) => page.getByRole('heading', { name: PAUSED_TITLE });
const hereButton = (page: Page) => page.getByRole('button', { name: 'Use here', exact: true });

const oneLiveTab = async (context: BrowserContext, first: Page, engine: string) => {
  const run = `${engine}_${Date.now().toString(36)}`;
  const alice = await registerDisposableUser(`live_a_${run}`, PASSWORD);
  const bob = await registerDisposableUser(`live_b_${run}`, PASSWORD);
  const roomId = await createRoom(HOMESERVER, alice.accessToken, { name: 'Alice’s desk' });
  const bobRoom = await createRoom(HOMESERVER, bob.accessToken, { name: 'Bob’s desk' });
  const thread = await sendThreadInRoom(HOMESERVER, alice.accessToken, roomId, {
    rootBody: 'Today’s work',
    replyBody: 'Start in this thread',
  });
  const bobThread = await sendThreadInRoom(HOMESERVER, bob.accessToken, bobRoom, {
    rootBody: 'Bob’s linked thread',
    replyBody: 'Open this reply from the pasted link',
  });
  const path = threadPath(roomId, thread.rootId);
  const reply = (page: Page) => page.locator(`[data-message-id="${thread.replyId}"]`);

  const syncs = new Map<Page, number>();
  const trackSync = (page: Page) => {
    page.on('request', (request) => {
      if (/\/_matrix\/client\/[^/]+\/sync$/.test(new URL(request.url()).pathname)) {
        syncs.set(page, (syncs.get(page) ?? 0) + 1);
      }
    });
  };
  trackSync(first);
  await loginWithPassword(first, { homeserver: HOMESERVER, ...bob });
  await first.goto(`/home/${encodeURIComponent(bobRoom)}`);
  await expect(first.getByText('Bob’s desk', { exact: true }).first()).toBeVisible();
  await chooseFromAccountMenu(first, 'Add account');
  await loginWithPassword(first, { homeserver: HOMESERVER, ...alice, addAccount: true });
  await first.goto(path);
  await expect(reply(first)).toBeVisible({ timeout: 60_000 });

  const openBehind = async () => {
    const tab = await context.newPage();
    trackSync(tab);
    await tab.addInitScript((pathname) => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: location.pathname === pathname ? 'hidden' : 'visible',
      });
      // WebKit fires visibilitychange after pagehide. The outgoing document is not foreground.
      window.addEventListener('pagehide', () => {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden' });
      });
    }, new URL(path, first.url()).pathname);
    await tab.goto(path);
    await expect(paused(tab)).toBeVisible();
    return tab;
  };
  // Exercise the actual browser Back traversal from a paused copy of the thread.
  await first.evaluate(() => {
    const { state } = history;
    const room = location.href;
    history.replaceState(state, '', '/login/');
    history.pushState(state, '', room);
  });

  const [second, third, fourth] = await Promise.all([openBehind(), openBehind(), openBehind()]);
  expect([second, third, fourth].map((tab) => syncs.get(tab) ?? 0)).toEqual([0, 0, 0]);

  // A normal phone layout, with the closed navigation drawer still mounted, must yield.
  const desktop = first.viewportSize();
  await first.setViewportSize({ width: 390, height: 844 });
  await expect(first.locator('#phone-nav-drawer')).toHaveAttribute('inert', '');
  await hereButton(second).click();
  await expect(reply(second)).toBeVisible({ timeout: 60_000 });
  await expect(second).toHaveURL((url) => url.searchParams.get('threadId') === thread.rootId);
  await expect(paused(first)).toBeVisible();
  if (desktop) await first.setViewportSize(desktop);
  await first.goBack();
  await expect(first).toHaveURL(/\/login\/$/);
  await expect(paused(first)).toBeVisible();
  await first.goForward();
  await expect(paused(first)).toBeVisible();
  await expect(paused(third)).toBeVisible();
  await expect(paused(fourth)).toBeVisible();
  expect(
    await Promise.all(
      [first, second, third, fourth].map((tab) => activeAccountButton(tab).isVisible())
    )
  ).toEqual([false, true, false, false]);

  const before = [first, second, third, fourth].map((tab) => syncs.get(tab) ?? 0);
  const message = await sendRoomMessage(HOMESERVER, alice.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Only the live tab syncs this reply',
    ...threadRelation(thread.rootId),
  });
  await expect(second.locator(`[data-message-id="${message}"]`)).toBeVisible();
  await expect.poll(() => syncs.get(second) ?? 0).toBeGreaterThan(before[1] ?? 0);
  expect([first, third, fourth].map((tab) => syncs.get(tab) ?? 0)).toEqual([before[0], 0, 0]);

  const editorText = 'A message with an unsaved edit';
  const send = second.locator('[data-editable-name="RoomInput"]').last();
  await send.fill(editorText);
  await send.press('Enter');
  await expect(second.getByText(editorText, { exact: true })).toBeVisible();
  await send.press('ArrowUp');
  const edit = second.getByRole('textbox', { name: 'Edit Message' });
  await edit.press('ControlOrMeta+a');
  await edit.press('Backspace');
  await edit.fill('A change not sent yet');
  await fourth.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(fourth.getByRole('button', { name: 'Use here anyway' })).toBeVisible();
  await expect(edit).toHaveText('A change not sent yet');
  await expect(activeAccountButton(second)).toBeVisible();
  await edit.press('Escape');
  await expect(edit).toBeHidden();

  await pressPaletteShortcut(second);
  const palette = second.getByRole('dialog', { name: 'Command palette' });
  await palette.getByRole('combobox').fill('Create Room');
  await palette.getByRole('option', { name: /Create Room/ }).click();
  const createRoomDialog = second.getByRole('dialog', { name: 'Create Room' });
  await expect(createRoomDialog).toHaveAttribute('aria-modal', 'true');
  const roomName = createRoomDialog.getByRole('textbox', { name: 'Name' });
  await roomName.fill('A room not yet created');
  // Keep the request pending so the form stays disabled until handoff.
  await second.route('**/createRoom', () => undefined, { times: 1 });
  await Promise.all([
    second.waitForRequest('**/createRoom'),
    createRoomDialog.getByRole('button', { name: 'Create', exact: true }).click(),
  ]);
  await expect(roomName).toBeDisabled();
  await hereButton(third).click();
  const force = third.getByRole('button', { name: 'Use here anyway' });
  await expect(force).toBeVisible();
  await expect(roomName).toHaveValue('A room not yet created');
  await force.click();
  await expect(reply(third)).toBeVisible({ timeout: 60_000 });
  await expect(paused(second)).toBeVisible();

  await chooseFromAccountMenu(third, new RegExp(`Switch to account .*${bob.username}`));
  await expect(activeAccountButton(third)).toHaveAccessibleName(new RegExp(bob.username));
  await hereButton(first).click();
  await expect(activeAccountButton(first)).toHaveAccessibleName(new RegExp(bob.username), {
    timeout: 60_000,
  });
  await expect(first.getByText('Bob’s desk', { exact: true }).first()).toBeVisible();
  await expect(first).not.toHaveURL((url) => decodeURIComponent(url.pathname).includes(roomId));
  // Typing a new address in the paused Alice tab opens Bob's link, not his last page.
  await fourth.goto(threadPath(bobRoom, bobThread.rootId));
  await expect(fourth.locator(`[data-message-id="${bobThread.replyId}"]`)).toBeVisible({
    timeout: 60_000,
  });
  await expect(paused(first)).toBeVisible();
  await chooseFromAccountMenu(fourth, new RegExp(`Switch to account .*${alice.username}`));
  await expect(activeAccountButton(fourth)).toHaveAccessibleName(new RegExp(alice.username));
};

const firstSignIn = async (context: BrowserContext, page: Page, engine: string) => {
  const account = await registerDisposableUser(`first_tab_${engine}_${Date.now()}`, PASSWORD);
  const problems: string[] = [];
  await context.exposeBinding('noteFirstStartProblem', (_, text: string) => {
    problems.push(text);
  });
  await context.addInitScript(() => {
    const note = (window as unknown as { noteFirstStartProblem: (text: string) => void })
      .noteFirstStartProblem;
    const opened = new Set<string>();
    const { open, deleteDatabase } = IDBFactory.prototype;
    IDBFactory.prototype.open = function (this: IDBFactory, name, version) {
      opened.add(name);
      return version === undefined ? open.call(this, name) : open.call(this, name, version);
    };
    IDBFactory.prototype.deleteDatabase = function (this: IDBFactory, name) {
      if (opened.has(name)) note(`Opened and deleted ${name}`);
      return deleteDatabase.call(this, name);
    };
    new MutationObserver(() => {
      const failure = document.body?.innerText.match(
        /Encryption keys lost|Failed to start account/
      );
      if (failure) note(failure[0]);
    }).observe(document, { childList: true, subtree: true });
  });
  await page.addInitScript(() => {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (name, version) {
      if (name.includes('::matrix-sdk-crypto')) {
        document.documentElement.setAttribute('data-opening-stores', '');
        // Keep the real request pending by holding delivery of its success to the client.
        const opening =
          version === undefined ? open.call(this, name) : open.call(this, name, version);
        opening.addEventListener('success', (event) => event.stopImmediatePropagation(), {
          capture: true,
        });
        return opening;
      }
      return version === undefined ? open.call(this, name) : open.call(this, name, version);
    };
  });
  await page.goto(buildLoginPath(HOMESERVER));
  const login = page.getByRole('button', { name: 'Login', exact: true });
  await expect(login).toBeVisible();
  const other = await context.newPage();
  await other.addInitScript(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden' });
  });
  await other.goto('/home/');
  await expect(paused(other)).toBeVisible();
  await page.locator('input[name="usernameInput"]').fill(account.username);
  await page.locator('input[name="passwordInput"]').fill(PASSWORD);
  await login.click();
  await expect(page).toHaveURL(/\/home\/?$/);
  // The first tab holds its crypto startup lock before opening stores. Keep that work pending
  // until the signed-in tab asks; the second tab must be able to start after the handoff.
  await expect
    .poll(() => page.evaluate(() => document.documentElement.hasAttribute('data-opening-stores')))
    .toBe(true);
  await hereButton(other).click();
  await expect(activeAccountButton(other)).toBeVisible({ timeout: 60_000 });
  await expect(paused(page)).toBeVisible({ timeout: 30_000 });
  expect(problems).toEqual([]);
};

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.setTimeout(300_000);
});

test('four tabs hand off one live Matrix client (Chromium)', async ({ context, page }) => {
  await oneLiveTab(context, page, 'chromium');
});

test('four tabs hand off one live Matrix client (WebKit)', async ({ baseURL }) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  await onWebKitPage({ baseURL, viewport: { width: 1280, height: 800 } }, (page) =>
    oneLiveTab(page.context(), page, 'webkit')
  );
});

test('first sign-in with another tab does not lose encryption keys or delete freshly opened stores (Chromium)', async ({
  context,
  page,
}) => {
  await firstSignIn(context, page, 'chromium');
});

test('first sign-in with another tab does not lose encryption keys or delete freshly opened stores (WebKit)', async ({
  baseURL,
}) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  await onWebKitPage({ baseURL }, (page) => firstSignIn(page.context(), page, 'webkit'));
});
