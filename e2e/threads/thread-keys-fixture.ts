import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { COMPACT_VIEW, walkCompactCards } from '../helpers/compactCards';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { sendRoomMessage } from '../helpers/matrix';
import { setRoomCompact } from '../helpers/roomViewSwitch';

export const PASSWORD = 'thread-keys-spec-password';
export const RUN = Date.now().toString(36);
export const MAC = process.platform === 'darwin';
export const TOPICS = [
  'Prune the apple trees',
  'Order new ladders',
  'Fix the cider press',
  'Paint the barn',
];
export const cards = (page: Page) => page.locator('[data-compact-room-view] [data-thread-root-id]');
export const card = (page: Page, threadId: string) =>
  page.locator(`[data-compact-room-view] [data-thread-root-id="${threadId}"]`);
export const cardOrder = (page: Page) =>
  cards(page).evaluateAll((elements) =>
    elements.map((element) => element.getAttribute('data-thread-root-id') ?? '')
  );
export const banner = (page: Page) => page.locator('[data-thread-context-banner]');
export const nextThread = (page: Page) =>
  banner(page).getByRole('button', { name: 'Focus the next thread', exact: true });
export const openThread = (page: Page) => new URL(page.url()).searchParams.get('threadId');
export const composer = (page: Page) =>
  page.locator('[data-room-footer]').getByRole('textbox').last();
/** The composer's text, without its placeholder and the fillers of empty lines. */
export const composerText = (page: Page) =>
  composer(page).evaluate((element) => {
    const copy = element.cloneNode(true) as HTMLElement;
    copy
      .querySelectorAll('[data-slate-placeholder]')
      .forEach((placeholder) => placeholder.remove());
    return (copy.textContent ?? '').replace(/[\u200B\uFEFF]/g, '');
  });

/** Nothing happened after a key: give the app a moment to act on it first. */
export const settle = (page: Page) => page.waitForTimeout(400);

export const skipWithoutHomeserver = async () => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
};

/** A Compact room of one thread per topic, open on a page `width` wide: its cards' thread IDs. */
export const openOrchard = async (
  page: Page,
  tag: string,
  width: number,
  topics: readonly string[] = TOPICS
): Promise<string[]> => {
  const me = await registerDisposableUser(`thread_keys_${tag}_${RUN}`, PASSWORD);
  const roomId = await createRoom(HOMESERVER, me.accessToken, { name: 'Orchard' });
  const roots: string[] = [];
  for (const topic of topics) {
    // eslint-disable-next-line no-await-in-loop
    const rootId = await sendRoomMessage(HOMESERVER, me.accessToken, roomId, {
      msgtype: 'm.text',
      body: topic,
    });
    roots.push(rootId);
    // eslint-disable-next-line no-await-in-loop
    await sendRoomMessage(HOMESERVER, me.accessToken, roomId, {
      msgtype: 'm.text',
      body: `A first note on: ${topic}`,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: rootId },
      },
    });
  }

  await page.setViewportSize({ width, height: 800 });
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: me.username,
    password: PASSWORD,
  });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  await setRoomCompact(page, true);
  const view = page.locator(COMPACT_VIEW);
  await expect(view).toHaveAttribute('data-compact-card-count', String(topics.length), {
    timeout: 30_000,
  });
  const mounted = await cardOrder(page);
  if (mounted.length === topics.length) return mounted;
  const order = await walkCompactCards(view, roots);
  expect(order).toHaveLength(topics.length);
  await view.evaluate((element) => {
    element.scrollTop = 0;
  });
  return order;
};
