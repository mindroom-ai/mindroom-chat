import { expect, type Page } from '@playwright/test';
import { loginWithPassword } from './auth';
import { COMPOSER_NAME } from './composerName';
import { createRoom } from './createRoom';
import { DISPOSABLE_HOMESERVER as HOMESERVER, type DisposableUser } from './disposableAccounts';
import { roomViewSwitch, setRoomCompact } from './roomViewSwitch';

export const replyRow = (page: Page, id: string) =>
  page.locator(`[data-message-item][data-message-id="${id}"]`);

// Compact sends a root and opens its thread. Use only server-confirmed IDs and the app's keys.
export const seedEncryptedThreads = async (
  page: Page,
  reader: DisposableUser,
  query: string,
  rowCount = 48
) => {
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Seed exchange',
    encrypted: true,
  });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  await setRoomCompact(page, true);
  const banner = page.locator('[data-thread-context-banner]');
  const send = async (body: string, rootId?: string) => {
    await page.getByRole('textbox', { name: COMPOSER_NAME }).click();
    await page.keyboard.insertText(body);
    const [response] = await Promise.all([
      page.waitForResponse((r) => {
        const url = new URL(r.url());
        return (
          url.origin === HOMESERVER &&
          r.request().method() === 'PUT' &&
          decodeURIComponent(url.pathname).includes(`/rooms/${roomId}/send/m.room.encrypted/`)
        );
      }),
      page.keyboard.press('Enter'),
    ]);
    expect(response.ok()).toBe(true);
    const wire: unknown = response.request().postDataJSON();
    expect(wire).toMatchObject({
      algorithm: 'm.megolm.v1.aes-sha2',
      ciphertext: expect.stringMatching(/.+/),
      ...(rootId && { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } }),
    });
    const { event_id: id } = (await response.json()) as { event_id: string };
    return id;
  };

  // Root-only hits, reply-only hits and misses. The default exceeds saved sync coverage.
  const rows = [];
  for (let index = 0; index < rowCount; index += 1) {
    const suffix = String(index).padStart(2, '0');
    const root = `LarkspurPod${suffix}${index % 3 === 0 ? ` ${query}` : ''}`;
    const reply = `CitrineBud${suffix}${index % 3 === 1 ? ` ${query}` : ''}`;
    const id = await send(root);
    await expect(page).toHaveURL((url) => url.searchParams.get('threadId') === id);
    await expect(banner).toBeVisible();
    const replyId = await send(reply, id);
    await expect(replyRow(page, replyId)).toBeVisible();
    await banner.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(roomViewSwitch(page)).toHaveAttribute('aria-pressed', 'true');
    rows.push({ id, root, replyId, reply });
  }
  const hits = rows.filter(({ root, reply }) => root.includes(query) || reply.includes(query));
  return { rows, roomId, hits: hits.reverse() };
};
