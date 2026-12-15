import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HS,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { matrixFetch, sendRoomMessage, sendStateEvent, threadRelation } from '../helpers/matrix';

const TIMEOUT = 50_000;

test(
  'links from a cold All Threads card by searching for the destination’s edited summary',
  { tag: '@webkit' },
  async ({ page }) => {
    test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${HS}`);
    test.setTimeout(180_000);
    const password = 'thread-link-picker-spec';
    const { username, accessToken } = await registerDisposableUser(
      `link_picker_${randomUUID().replaceAll('-', '')}`,
      password
    );
    const source = await createRoom(HS, accessToken, { name: 'Orchard workshop' });
    const destination = await createRoom(HS, accessToken, { name: 'Garden workshop' });
    const opening = 'Notes from the meeting';
    const start = async (roomId: string) => {
      const root = await sendRoomMessage(HS, accessToken, roomId, {
        msgtype: 'm.text',
        body: opening,
      });
      await sendRoomMessage(HS, accessToken, roomId, {
        msgtype: 'm.text',
        body: 'Please review these notes.',
        ...threadRelation(root),
      });
      return root;
    };
    const sourceRoot = await start(source);
    const destinationRoot = await start(destination);
    // Move the source out of startup sync. The overview can still list the thread from its
    // bounded catalogue without opening it or registering its root with the SDK.
    await Promise.all(
      Array.from({ length: 48 }, (_, i) =>
        sendStateEvent(HS, accessToken, source, 'm.room.topic', '', { topic: `Orchard visit ${i}` })
      )
    );
    await loginWithPassword(page, { homeserver: HS, username, password });
    await page.goto('/threads/');
    const sourceCard = page.locator(`[data-thread-root-id="${sourceRoot}"]`);
    const destinationCard = page.locator(`[data-thread-root-id="${destinationRoot}"]`);
    const summary = 'Garden seed inventory';
    await destinationCard.click({ button: 'right', timeout: TIMEOUT });
    await page.getByRole('menuitem', { name: 'Edit summary', exact: true }).click();
    const editor = page.getByRole('dialog', { name: 'Edit summary' });
    await editor.getByRole('textbox', { name: 'Summary', exact: true }).fill(summary);
    await editor.getByRole('button', { name: 'Save summary', exact: true }).click();
    await expect(destinationCard).toContainText(summary, { timeout: TIMEOUT });

    const overviewUrl = page.url();
    await sourceCard.click({ button: 'right', timeout: TIMEOUT });
    const sourceRead = page.waitForResponse(
      (response) =>
        response.ok() &&
        decodeURIComponent(response.url()).endsWith(`/rooms/${source}/event/${sourceRoot}`)
    );
    await page.getByRole('menuitem', { name: 'Link a thread…' }).click();
    const picker = page.getByRole('dialog', { name: 'Link a thread…' });
    await picker.getByRole('searchbox').fill(summary);
    const target = picker.getByRole('menuitemradio', { name: /Garden seed inventory/ });
    await expect(target).toContainText(opening);
    await target.click();
    await sourceRead;
    await picker.getByRole('button', { name: 'Link thread', exact: true }).click();
    await expect(picker).toHaveCount(0, { timeout: TIMEOUT });
    expect(page.url()).toBe(overviewUrl);

    const relation = (roomId: string, rootId: string) =>
      matrixFetch<{ chunk: { content: { id: string; op: string } }[] }>(
        HS,
        `/rooms/${encodeURIComponent(roomId)}/relations/${encodeURIComponent(rootId)}/m.reference`,
        { accessToken, apiVersion: 'v1' }
      );
    const [first, second] = await Promise.all([
      relation(source, sourceRoot),
      relation(destination, destinationRoot),
    ]);
    expect(first.chunk).toHaveLength(1);
    expect(second.chunk).toHaveLength(1);
    expect(first.chunk[0]?.content).toMatchObject({
      op: 'link',
      id: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(second.chunk[0]?.content).toMatchObject({ op: 'link', id: first.chunk[0]?.content.id });
  }
);
