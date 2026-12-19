import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { COMPACT_VIEW, walkCompactCards } from '../helpers/compactCards';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  addRoomToSpace,
  createPrivateSpace,
  joinRoom,
  sendStateEvent,
  sendThreadInRoom,
} from '../helpers/matrix';
import { setRoomCompact } from '../helpers/roomViewSwitch';

export const PASSWORD = 'thread-keys-spec-password';
export const RUN = Date.now().toString(36);
export const MAC = process.platform === 'darwin';
export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64'
);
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
export const backButton = (page: Page) =>
  banner(page).getByRole('button', { name: 'Back', exact: true });
export const openThread = (page: Page) => new URL(page.url()).searchParams.get('threadId');
export const composer = (page: Page) =>
  page.locator('[data-room-footer]').getByRole('textbox').last();
/** The composer's text, without its placeholder and the fillers of empty lines. */
const readComposerText = (editor: Locator) =>
  editor.evaluate((element) => {
    const copy = element.cloneNode(true) as HTMLElement;
    copy
      .querySelectorAll('[data-slate-placeholder]')
      .forEach((placeholder) => placeholder.remove());
    return (copy.textContent ?? '').replace(/[\u200B\uFEFF]/g, '');
  });
export const composerText = (page: Page) => readComposerText(composer(page));
export const clearComposer = async (editor: Locator) => {
  await editor.click();
  await editor.press('ControlOrMeta+a');
  await editor.press('Backspace');
  await expect.poll(() => readComposerText(editor)).toBe('');
};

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
    const { rootId } = await sendThreadInRoom(HOMESERVER, me.accessToken, roomId, {
      rootBody: topic,
      replyBody: `A first note on: ${topic}`,
    });
    roots.push(rootId);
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

export const seedAcrossRooms = async (page: Page, scope: 'all' | 'space', tag: string) => {
  const { accessToken, username, userId } = await registerDisposableUser(
    `thread_keys_${tag}_${RUN}`,
    PASSWORD
  );
  // Workflow layouts are offered to spaces with an agent.
  const agent =
    scope === 'space'
      ? await registerDisposableUser(`mindroom_thread_keys_${RUN}`, PASSWORD)
      : undefined;
  const rooms = await Promise.all([
    createRoom(HOMESERVER, accessToken, { name: 'Orchard', invite: agent && [agent.userId] }),
    createRoom(HOMESERVER, accessToken, { name: 'Workshop' }),
  ]);
  if (agent) await joinRoom(HOMESERVER, agent.accessToken, rooms[0]);
  const roots = new Map<string, string>();
  for (const [i, rootBody] of TOPICS.entries()) {
    const roomId = rooms[scope === 'space' ? Number(i === TOPICS.length - 1) : i % 2]!;
    // eslint-disable-next-line no-await-in-loop
    const { rootId } = await sendThreadInRoom(HOMESERVER, accessToken, roomId, {
      rootBody,
      replyBody: `A first note on: ${rootBody}`,
    });
    roots.set(rootId, roomId);
  }
  let path = '/threads/';
  if (scope === 'space') {
    const space = await createPrivateSpace(HOMESERVER, accessToken, { name: 'Orchard Projects' });
    await Promise.all(rooms.map((id) => addRoomToSpace(HOMESERVER, accessToken, space, id)));
    const done = [...roots.keys()].at(-1)!;
    await sendStateEvent(
      HOMESERVER,
      accessToken,
      roots.get(done)!,
      'com.mindroom.thread.tags',
      JSON.stringify([done, 'resolved']),
      { set_by: userId, set_at: new Date().toISOString() }
    );
    path = `/${encodeURIComponent(space)}/threads`;
  }
  await page.setViewportSize({ width: 1440, height: 800 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username, password: PASSWORD });
  return { accessToken, roots, rooms, path };
};

export const openAcrossRooms = async (page: Page, scope: 'all' | 'space', tag: string = scope) => {
  const { accessToken, roots, path } = await seedAcrossRooms(page, scope, tag);
  await page.goto(path);
  const list = page.locator('[data-space-threads-list]');
  const listCards = list.locator('[data-thread-root-id]');
  const order = () =>
    listCards.evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-thread-root-id')!)
    );
  const listed = (id: string) => list.locator(`[data-thread-root-id=${JSON.stringify(id)}]`);
  await expect(listCards).toHaveCount(TOPICS.length, { timeout: 30_000 });
  return { accessToken, roots, list, order, listed, origin: page.url() };
};
