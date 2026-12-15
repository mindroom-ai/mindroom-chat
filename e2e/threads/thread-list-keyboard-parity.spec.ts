import { expect, test, type Page, type Request } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { expectCompactCardCount, walkCompactCards } from '../helpers/compactCards';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  addRoomToSpace,
  createPrivateRoom,
  createPrivateSpace,
  seedRoomOverviewState,
  sendThreadInRoom,
} from '../helpers/matrix';
import { showResolvedThreads } from '../helpers/threadOverview';

const COUNT = 36;
const RUN = Date.now().toString(36);
const cardSelector = (id: string) => `[data-thread-root-id=${JSON.stringify(id)}]`;
const banner = (page: Page) => page.locator('[data-thread-context-banner]');

for (const scope of ['compact', 'all', 'space'] as const) {
  test(`${scope}: keyboard return, step, resolve and reopen a focused thread card`, async ({
    page,
  }) => {
    test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
    const { accessToken, userId, username, password } = await registerDisposableUser(
      `thread_key_parity_${scope}_${RUN}`,
      'thread-key-parity-e2e-password'
    );
    const roomId = await createPrivateRoom(HOMESERVER, accessToken, {
      name: 'Keyboard parity room',
    });
    const spaceId = await createPrivateSpace(HOMESERVER, accessToken, {
      name: 'Keyboard parity space',
    });
    await addRoomToSpace(HOMESERVER, accessToken, spaceId, roomId);
    const roots: string[] = [];
    for (let index = 0; index < COUNT; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      const thread = await sendThreadInRoom(HOMESERVER, accessToken, roomId, {
        rootBody: `Review item ${index}`,
        replyBody: `A reply to item ${index}`,
      });
      roots.push(thread.rootId);
    }

    await loginWithPassword(page, { homeserver: HOMESERVER, username, password });
    await seedRoomOverviewState({ page, roomId, userId, viewMode: 'compact' });
    const paths = {
      compact: `/home/${encodeURIComponent(roomId)}/`,
      all: '/threads/',
      space: `/${encodeURIComponent(spaceId)}/threads`,
    };
    await page.goto(paths[scope]);
    await showResolvedThreads(page);
    const list = page.locator(
      scope === 'compact' ? '[data-compact-room-view]' : '[data-space-threads-list]'
    );
    await expectCompactCardCount(list, COUNT, { timeout: 25_000 });
    await expect.poll(() => list.locator('[data-thread-root-id]').count()).toBeLessThan(COUNT);
    const order = await walkCompactCards(list, roots);
    expect(order).toHaveLength(COUNT);
    const id = order[16]!;
    const card = list.locator(cardSelector(id));
    const next = list.locator(cardSelector(order[17]!));
    await walkCompactCards(list, cardSelector(id));
    await card.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await card.focus();
    const position = () =>
      card.evaluate((element) => ({
        top: element.closest('[data-compact-card-count]')?.scrollTop,
        y: element.getBoundingClientRect().y,
      }));
    const before = await position();
    expect(before.top).toBeGreaterThan(0);

    await page.keyboard.press('Enter');
    await expect(banner(page)).toBeVisible();
    expect(new URL(page.url()).searchParams.get('threadId')).toBe(id);
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(banner(page)).toHaveCount(0);
    await expect.poll(position).toEqual(before);
    await expect
      .soft(card, 'keyboard exit restores the originating card')
      .toBeFocused({ timeout: 3_000 });

    // Re-focus for an independent assertion of the commands, even if the return regresses.
    await card.focus();
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect.soft(next, 'step down from a focused card').toBeFocused({ timeout: 3_000 });
    await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
    await expect.soft(card, 'step back to the original card').toBeFocused({ timeout: 3_000 });

    const isResolveWrite = (request: Request) =>
      request.method() === 'PUT' &&
      decodeURIComponent(request.url()).includes(
        `/rooms/${roomId}/state/com.mindroom.thread.tags/${JSON.stringify([id, 'resolved'])}`
      );
    let writes = 0;
    page.on('request', (request) => {
      if (isResolveWrite(request)) writes += 1;
    });
    // Scroll while the primary button keeps focus. Part of its rect is still inside the
    // scrollport, but nothing is visible on the content side of the floating chrome.
    const atBottom = scope === 'all';
    const cover = page.locator(atBottom ? '[data-space-composer]' : '[data-room-thread-overview]');
    const view = (await list.boundingBox())!;
    const chrome = (await cover.boundingBox())!;
    const edge = atBottom ? chrome.y : chrome.y + chrome.height;
    const boundary = atBottom ? view.y + view.height : view.y;
    const cardEdge = async () => {
      const { y, height } = (await card.boundingBox())!;
      return atBottom ? y : y + height;
    };
    await page.mouse.move(view.x + view.width / 2, view.y + view.height / 2);
    await page.mouse.wheel(0, (await cardEdge()) - (edge + boundary) / 2);
    await expect
      .poll(async () => (atBottom ? 1 : -1) * ((await cardEdge()) - edge))
      .toBeGreaterThan(0);
    await expect(card).toBeInViewport();
    await expect(card).toBeFocused();
    await page.keyboard.press('ControlOrMeta+Shift+Enter');
    await expect(card, 'resolve ignores a card covered by floating chrome').toBeFocused();
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect(card, 'step ignores a card covered by floating chrome').toBeFocused();

    await page.mouse.wheel(0, (await cardEdge()) - boundary + (atBottom ? -2 : 2));
    await expect(card).not.toBeInViewport();
    await expect(card).toBeFocused();
    const offscreen = await position();
    await page.keyboard.press('ControlOrMeta+Shift+Enter');
    await expect(card).toBeFocused();
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect(card).toBeFocused();
    expect(await position()).toEqual(offscreen);
    await card.evaluate((element) => element.scrollIntoView({ block: 'center' }));

    const badge = card.locator('[data-compact-card-resolved-badge]');
    const toggle = async () => {
      const saved = page.waitForResponse(
        (response) => response.ok() && isResolveWrite(response.request()),
        { timeout: 8_000 }
      );
      await page.keyboard.press('ControlOrMeta+Shift+Enter');
      await saved;
      await expect(next).toBeFocused();
    };
    await card.focus();
    await toggle();
    await expect(badge).toBeVisible();
    await expect(
      card.locator('xpath=ancestor::*[@data-scroll-anchor]').locator('[data-compact-thread-pin]')
    ).toBeEnabled();
    await card.focus();
    await toggle();
    await expect(badge).toHaveCount(0);
    expect(writes).toBe(2); // Only the two chords from a visible card wrote.

    await card.click();
    await banner(page).getByRole('button', { name: 'Back', exact: true }).click();
    await expect(card).toBeVisible();
    await expect(card, 'pointer Back does not take focus to a card').not.toBeFocused();

    if (scope !== 'compact') {
      await card.press('Enter');
      await expect(banner(page)).toBeVisible();
      const home = page.getByRole('button', { name: 'Home', exact: true });
      await home.focus();
      await page.keyboard.press('Alt+ArrowLeft');
      await expect(banner(page)).toHaveCount(0);
      await expect(home, 'keyboard return leaves claimed focus alone').toBeFocused();
    }
  });
}
