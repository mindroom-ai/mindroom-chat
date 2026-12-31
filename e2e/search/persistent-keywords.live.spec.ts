import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, getSecondaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import {
  createPrivateRoom,
  joinRoom,
  loginToMatrix,
  matrixFetch,
  redactEvent,
  sendRoomMessage,
  threadRelation,
} from '../helpers/matrix';
import { roomMoreOptions } from '../helpers/roomMenu';
import { findInHistory } from './recallFixture';

const archiveName = 'Quiet atlas archive';
const currentName = 'Current field notes';
const oldWord = 'wintercartography';
const beforeWord = 'bronzecompass';
const afterWord = 'silvercompass';
const removedWord = 'coppersextant';
const ordinaryWord = 'mossnotebook';

async function openRoomSettings(page: Page) {
  await roomMoreOptions(page).press('Enter');
  await page.getByRole('menuitem', { name: 'Room Settings', exact: true }).click();
}

async function paletteHit(page: Page, word: string) {
  const palette = await findInHistory(page, word);
  const input = palette.getByRole('combobox');
  const row = palette
    .getByRole('option')
    .filter({ has: page.locator('mark').filter({ hasText: new RegExp(`^${word}$`) }) });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(row).toBeEnabled();
  await expect(input).toHaveAttribute('aria-activedescendant', (await row.getAttribute('id'))!);
  return { palette, row, input };
}

async function expectHitAndClose(page: Page, word: string) {
  const { input } = await paletteHit(page, word);
  await input.press('Escape');
}

async function noHit(page: Page, word: string) {
  const palette = await findInHistory(page, word);
  const messages = palette.getByRole('group', { name: 'Messages', exact: true });
  await expect(messages).toBeVisible();
  await expect(messages).not.toHaveAttribute('aria-busy', 'true', { timeout: 30_000 });
  await expect(
    messages.locator('[data-kind="message"]'),
    `Unexpected message for ${word}`
  ).toHaveCount(0);
  await palette.getByRole('combobox').press('Escape');
}

/** Observe quiet filler event keys on the top-level page's by_room_event cache index. */
async function watchArchiveEventIndex(context: BrowserContext, roomId: string, ids: string[]) {
  await context.addInitScript(
    ({ roomId, ids }) => {
      if (window !== window.top) return;
      const historical = new Set(ids);
      const seen = new Set<string>();
      Object.defineProperty(window, 'quietArchiveEventKeysObserved', { get: () => seen.size });
      const isEventIndex = (index: IDBIndex) =>
        index.name === 'by_room_event' &&
        index.objectStore.name === 'events' &&
        index.objectStore.transaction.db.name.startsWith('mindroom-cache::');
      const observe = (key: unknown) => {
        if (!Array.isArray(key)) return;
        const [room, eventId]: unknown[] = key;
        if (room === roomId && typeof eventId === 'string' && historical.has(eventId))
          seen.add(eventId);
      };
      const openCursor = IDBIndex.prototype.openCursor;
      IDBIndex.prototype.openCursor = function (this: IDBIndex, ...args) {
        const request = openCursor.apply(this, args);
        if (isEventIndex(this))
          request.addEventListener('success', () => observe(request.result?.key));
        return request;
      };
      const openKeyCursor = IDBIndex.prototype.openKeyCursor;
      IDBIndex.prototype.openKeyCursor = function (this: IDBIndex, ...args) {
        const request = openKeyCursor.apply(this, args);
        if (isEventIndex(this))
          request.addEventListener('success', () => observe(request.result?.key));
        return request;
      };
      const getAll = IDBIndex.prototype.getAll;
      IDBIndex.prototype.getAll = function (this: IDBIndex, ...args) {
        const request = getAll.apply(this, args);
        if (isEventIndex(this)) observe(args[0]);
        return request;
      };
    },
    { roomId, ids }
  );
}

// Synchronize with the real cache, not palette hits that may still come from live memory.
async function readKeywordCache(page: Page, roomId: string, eventIds: string[] = []) {
  return page.evaluate(
    async ({ roomId, eventIds }) => {
      const database = (await indexedDB.databases()).find(({ name }) =>
        name?.startsWith('mindroom-cache::')
      );
      if (!database?.name) return undefined;
      const read = <T>(request: IDBRequest<T>) =>
        new Promise<T>((resolve, reject) => {
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      const db = await read(indexedDB.open(database.name));
      try {
        const stores = [
          'keyword_room_state',
          'keyword_shard_meta',
          'keyword_docs',
          'keyword_post',
          'keyword_pos',
          'keyword_dirty',
          'keyword_links',
        ];
        const txn = db.transaction([...stores, 'events']);
        const sources = txn.objectStore('events').index('by_room_event');
        const state = txn.objectStore('keyword_room_state');
        const docs = txn.objectStore('keyword_docs').index('by_key');
        const [gate, manifest, dirty, counts, downloaded, ...entries] = await Promise.all([
          read(state.get('')) as Promise<{ enabled: boolean } | undefined>,
          read(state.get(roomId)) as Promise<{ cursor?: string | null; epoch: string } | undefined>,
          read(txn.objectStore('keyword_dirty').count(IDBKeyRange.bound([roomId], [roomId, []]))),
          Promise.all(stores.map((name) => read(txn.objectStore(name).count()))),
          Promise.all(eventIds.map((id) => read(sources.getKey([roomId, id])))),
          ...eventIds.map(
            (id) =>
              read(docs.get([roomId, JSON.stringify(['message', roomId, id])])) as Promise<
                { entry: { revision: string } } | undefined
              >
          ),
        ]);
        return {
          enabled: gate?.enabled,
          dataRows: counts.reduce((sum, count) => sum + count, 0) - Number(gate !== undefined),
          downloaded: downloaded.every((key) => key !== undefined),
          complete: manifest?.cursor === null,
          epoch: manifest?.epoch,
          dirty,
          revisions: entries.map((doc) => doc?.entry.revision ?? null),
        };
      } finally {
        db.close();
      }
    },
    { roomId, eventIds }
  );
}

test('reopens downloaded keywords offline without revisiting quiet archive event keys', async ({
  baseURL,
  browserName,
  launchOptions,
}, testInfo) => {
  test.setTimeout(180_000);
  const homeserver = getHomeserver();
  test.skip(browserName !== 'chromium', 'Requires persistent Chromium and offline SW navigation');
  test.skip(!/^http:\/\/127\.0\.0\.1:\d+$/.test(homeserver), 'Disposable loopback Matrix required');
  const credentials = getPrimaryCredentials();
  const writerCredentials = getSecondaryCredentials();
  if (!writerCredentials) throw new Error('Disposable second account required');
  const reader = await loginToMatrix(homeserver, credentials.username, credentials.password);
  const writer = await loginToMatrix(
    homeserver,
    writerCredentials.username,
    writerCredentials.password
  );
  const createRoom = async (name: string) => {
    const id = await createPrivateRoom(homeserver, writer.accessToken, {
      name,
      invite: [reader.userId],
    });
    await joinRoom(homeserver, reader.accessToken, id);
    return id;
  };
  const archive = await createRoom(archiveName);
  const current = await createRoom(currentName);
  const send = (room: string, body: string, extra = {}) =>
    sendRoomMessage(homeserver, writer.accessToken, room, { msgtype: 'm.text', body, ...extra });
  const root = await send(archive, 'Draft atlas survey');
  const reply = await send(archive, `Look up ${oldWord} on the winter map.`, threadRelation(root));
  const changed = await send(archive, `Pack the ${beforeWord}.`);
  const removed = await send(archive, `Discard the ${removedWord}.`);
  const quietFiller: string[] = [];
  for (let index = 0; index < 160; index++) {
    // eslint-disable-next-line no-await-in-loop
    const id = await send(archive, `Survey inventory entry number ${index + 1}.`);
    if (index < 80) quietFiller.push(id);
  }
  await send(current, `Update the ${ordinaryWord}.`);
  const sync = await matrixFetch<{
    rooms: { join: Record<string, { timeline: { events: { event_id: string }[] } }> };
  }>(
    homeserver,
    `/sync?timeout=0&filter=${encodeURIComponent(JSON.stringify({ room: { timeline: { limit: 20 } } }))}`,
    {
      accessToken: reader.accessToken,
    }
  );
  const tail = new Set(sync.rooms.join[archive]!.timeline.events.map(({ event_id }) => event_id));
  expect(tail.size).toBe(20);
  for (const id of [reply, changed, removed, ...quietFiller]) expect(tail.has(id)).toBe(false);

  const profile = testInfo.outputPath('disposable-keywords-profile');
  const launch = async (offline: boolean) => {
    const browser = await chromium.launchPersistentContext(profile, {
      ...launchOptions,
      baseURL,
      offline,
    });
    browser.setDefaultTimeout(15_000);
    browser.setDefaultNavigationTimeout(30_000);
    return browser;
  };
  let context = await launch(false);
  try {
    // Neither successful query nor a revocation check may be answered by Matrix search.
    // Routing applies while online to /search only, leaving real history, sync and edits alone.
    await context.route('**/_matrix/client/**/search', (route) => route.abort());
    let page = context.pages()[0]!;
    await page.addLocatorHandler(page.locator('[data-tour-offer-action="dismiss"]'), (locator) =>
      locator.click()
    );
    await loginWithPassword(page, { homeserver, ...credentials, showToolCalls: false });
    await page.goto('/settings/storage');
    const mode = page.getByRole('group', { name: 'Search downloaded history' });
    const off = mode.getByRole('button', { name: 'Off', exact: true });
    const keywords = mode.getByRole('button', { name: 'Keywords', exact: true });
    await expect(off).toHaveAttribute('aria-pressed', 'true');
    const archiveUrl = `/home/${encodeURIComponent(archive)}`;
    const currentUrl = `/home/${encodeURIComponent(current)}`;
    await page.goto(archiveUrl);
    await openRoomSettings(page);
    await page.getByRole('button', { name: 'Download entire room', exact: true }).click();
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    const archiveState = () => readKeywordCache(page, archive, [reply, changed, removed]);
    // A fresh Off session has downloaded content, but no enabled gate or derivatives.
    await expect.poll(archiveState, { timeout: 30_000 }).toMatchObject({
      enabled: undefined,
      dataRows: 0,
      downloaded: true,
      revisions: [null, null, null],
    });
    await noHit(page, oldWord);
    await page.goto('/settings/storage');
    const indexed = {
      enabled: true,
      complete: true,
      dirty: 0,
      revisions: [reply, changed, removed],
    };
    await keywords.click();
    await expect(keywords).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(archiveState, { timeout: 30_000 }).toMatchObject(indexed);

    // Revoke an index that demonstrably contains the archive, not a never-used setting.
    await off.click();
    await expect(off).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(archiveState).toMatchObject({
      enabled: false,
      dataRows: 0,
      downloaded: true,
      epoch: undefined,
      dirty: 0,
      revisions: [null, null, null],
    });
    await page.goto(archiveUrl);
    await noHit(page, oldWord);

    await page.goto('/settings/storage');
    await keywords.click();
    await expect(keywords).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(archiveState, { timeout: 30_000 }).toMatchObject(indexed);
    await page.goto(archiveUrl);
    const epoch = (await archiveState())?.epoch;
    expect(epoch).toBeTruthy();
    await expectHitAndClose(page, beforeWord);
    await expectHitAndClose(page, removedWord);
    const { row, input } = await paletteHit(page, oldWord);
    await expect(row).toContainText(archiveName);
    await input.press('Escape');

    // Synced replacements/redactions of old messages, while reading a different room.
    await page.goto(currentUrl);
    const replacement = { msgtype: 'm.text', body: `Pack the ${afterWord}.` };
    const edit = await send(archive, `* ${replacement.body}`, {
      'm.new_content': replacement,
      'm.relates_to': { rel_type: 'm.replace', event_id: changed },
    });
    await redactEvent(homeserver, writer.accessToken, archive, removed);
    await expect.poll(archiveState, { timeout: 30_000 }).toMatchObject({
      complete: true,
      epoch,
      dirty: 0,
      revisions: [reply, edit, null],
    });
    await expectHitAndClose(page, afterWord);
    await noHit(page, beforeWord);
    await noHit(page, removedWord);
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

    await context.close();
    context = await launch(true);
    await watchArchiveEventIndex(context, archive, quietFiller);
    page = context.pages()[0]!;
    await page.goto(currentUrl, { waitUntil: 'domcontentloaded' });
    expect(await page.evaluate(() => navigator.onLine)).toBe(false);
    await expect(page.getByRole('heading', { name: currentName, exact: true })).toBeVisible();
    const hit = await paletteHit(page, oldWord);
    await expect(hit.palette.getByText('Showing downloaded history')).toBeVisible();
    await expect(hit.row).toContainText(archiveName);
    const quietArchiveKeys = await page.evaluate(
      () => Reflect.get(window, 'quietArchiveEventKeysObserved') as number
    );
    await hit.input.press('Enter');
    await expect(page).toHaveURL(
      (url) =>
        decodeURIComponent(url.pathname).replace(/\/$/, '') === `/home/${archive}/${reply}` &&
        url.searchParams.get('threadId') === root
    );
    const target = page.locator(`[data-message-id="${reply}"]`);
    await expect(target).toContainText(oldWord);
    await expect(target).toBeInViewport();
    await expect(target).toHaveAttribute('data-message-highlighted', 'true');
    await expectHitAndClose(page, afterWord);
    await noHit(page, beforeWord);
    await noHit(page, removedWord);

    await expectHitAndClose(page, ordinaryWord);

    // Clear the durable room copy without letting the server refill it.
    await page.goto(archiveUrl, { waitUntil: 'domcontentloaded' });
    await openRoomSettings(page);
    await page.getByRole('button', { name: 'Clear downloaded content', exact: true }).click();
    const confirmation = page.getByRole('alertdialog', { name: 'Clear downloaded content?' });
    await confirmation.getByRole('button', { name: 'Clear content', exact: true }).click();
    await expect(confirmation).toBeHidden();
    await expect.poll(archiveState, { timeout: 30_000 }).toMatchObject({
      dirty: 0,
      revisions: [null, null, null],
    });

    await context.close();
    context = await launch(true);
    page = context.pages()[0]!;
    await page.goto(currentUrl, { waitUntil: 'domcontentloaded' });
    expect(await page.evaluate(() => navigator.onLine)).toBe(false);
    await expectHitAndClose(page, ordinaryWord);
    await noHit(page, oldWord);
    await noHit(page, afterWord);

    expect(
      quietArchiveKeys,
      'Quiet archive keys observed via by_room_event in the top-level page before the first offline hit'
    ).toBe(0);
  } finally {
    await context.close();
  }
});
