import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom, matrixFetch, seedRoomOverviewState, sendRoomMessage } from '../helpers/matrix';

test.use({ viewport: { width: 1280, height: 800 } });
test.describe.configure({ timeout: 120_000 });
test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

const fixture = async (kind: string, project: string) => {
  const run = `${kind}_${project}_${Date.now().toString(36)}`;
  const password = 'classic-unread-open-spec-password';
  const reader = await registerDisposableUser(`cuo_reader_${run}`, password);
  const writer = await registerDisposableUser(`cuo_writer_${run}`, password);
  const room = async (name: string) => {
    const id = await createRoom(HOMESERVER, reader.accessToken, { name, invite: [writer.userId] });
    await joinRoom(HOMESERVER, writer.accessToken, id);
    return id;
  };
  const send = (roomId: string, body: string, unread = false) =>
    sendRoomMessage(HOMESERVER, (unread ? writer : reader).accessToken, roomId, {
      msgtype: 'm.text',
      body,
    });
  const history = async (id: string, count: number, unread = false) => {
    let last = '';
    for (let index = 1; index <= count; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      last = await send(id, `Entry ${index}\nSecond line\nThird line`, unread);
    }
    return last;
  };
  const prompt = async (id: string) => {
    const event = await send(id, 'Prompt 1');
    await matrixFetch(
      HOMESERVER,
      `/rooms/${encodeURIComponent(id)}/receipt/m.read/${encodeURIComponent(event)}`,
      {
        method: 'POST',
        accessToken: reader.accessToken,
        body: JSON.stringify({ thread_id: 'main' }),
      }
    );
  };
  const login = async (page: Page, ids: string[]) => {
    await loginWithPassword(page, { homeserver: HOMESERVER, username: reader.username, password });
    for (const roomId of ids) {
      // eslint-disable-next-line no-await-in-loop
      await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode: 'classic' });
    }
  };
  return { room, send, history, prompt, login };
};

// Navigate within the app, so the second room can reuse the first room's scroller.
const open = (page: Page, roomId: string) =>
  page.evaluate((id) => {
    window.history.pushState({}, '', `/home/${encodeURIComponent(id)}/`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, roomId);

const scrollGeometry = (page: Page, replyId?: string) =>
  page.getByTestId('room-virtual-inner').evaluate((inner, eventId) => {
    let root = inner.parentElement;
    while (root && !/auto|scroll/.test(getComputedStyle(root).overflowY)) root = root.parentElement;
    if (!root) throw new Error('Timeline scroller missing');
    const rect = root.getBoundingClientRect();
    const padding = getComputedStyle(root);
    const viewTop = rect.top + Number.parseFloat(padding.scrollPaddingTop);
    const viewBottom = rect.bottom - Number.parseFloat(padding.scrollPaddingBottom);
    const divider = [...inner.querySelectorAll('[role="separator"]')]
      .find((node) => node.textContent?.includes('New Messages'))
      ?.getBoundingClientRect();
    const reply = eventId && inner.querySelector(`[data-message-id="${CSS.escape(eventId)}"]`);
    const composer = document.querySelector('[data-composer-expanded]');
    return {
      gap: root.scrollHeight - root.clientHeight - root.scrollTop,
      dividerInBand: !!divider && divider.top >= viewTop - 1 && divider.bottom <= viewBottom,
      dividerOffset: divider ? divider.top - viewTop : Infinity,
      replyAboveComposer:
        !!reply &&
        !!composer &&
        reply.getBoundingClientRect().bottom <= composer.getBoundingClientRect().top,
    };
  }, replyId);

const row = (page: Page, id: string) => page.locator(`[data-message-id="${id}"]`);

test(
  'Classic opens a short unread tail at the bottom after a longer room',
  { tag: '@webkit' },
  async ({ page }, testInfo) => {
    const seed = await fixture('short', testInfo.project.name);
    const longer = await seed.room('Room A');
    const previous = await seed.history(longer, 50);
    const shorter = await seed.room('Room B');
    await seed.history(shorter, 18);
    await seed.prompt(shorter);
    const reply = await seed.send(shorter, 'Answer 1\nSecond line\nFinal line', true);
    await seed.login(page, [longer, shorter]);

    await open(page, longer);
    await expect(row(page, previous)).toBeVisible({ timeout: 60_000 });
    await expect.poll(async () => (await scrollGeometry(page)).gap).toBeLessThanOrEqual(2);

    await open(page, shorter);
    await expect(row(page, reply)).toBeVisible({ timeout: 60_000 });
    await expect.poll(async () => (await scrollGeometry(page, reply)).gap).toBeLessThanOrEqual(2);
    expect(await scrollGeometry(page, reply)).toMatchObject({
      dividerInBand: true,
      replyAboveComposer: true,
    });
    await expect(page.getByRole('button', { name: 'Jump to Latest' })).toBeHidden();
  }
);

test(
  'Classic opens long unread history at the marker, not at the bottom',
  { tag: '@webkit' },
  async ({ page }, testInfo) => {
    const seed = await fixture('long', testInfo.project.name);
    const room = await seed.room('Room C');
    await seed.prompt(room);
    // Taller than the viewport, but the read anchor still fits in the startup sync window.
    await seed.history(room, 17, true);
    await seed.login(page, [room]);

    await open(page, room);
    await expect(page.getByRole('separator').filter({ hasText: 'New Messages' })).toBeVisible({
      timeout: 60_000,
    });
    const geometry = await scrollGeometry(page);
    expect(geometry.dividerInBand).toBe(true);
    expect(geometry.dividerOffset).toBeLessThanOrEqual(120);
    expect(geometry.gap).toBeGreaterThan(100);
  }
);
