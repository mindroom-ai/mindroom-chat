import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HS,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { matrixFetch, sendStateEvent, sendThreadInRoom } from '../helpers/matrix';
import { links, login, panel, threadPath, TIMEOUT } from './threadLinkTestHelpers';

test(
  'links from a cold All Threads card by searching for the destination’s edited summary',
  { tag: '@webkit' },
  async ({ page }) => {
    test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${HS}`);
    test.setTimeout(180_000);
    const password = 'thread-link-picker-spec';
    const user = await registerDisposableUser(
      `link_picker_${randomUUID().replaceAll('-', '')}`,
      password
    );
    const { accessToken } = user;
    const source = await createRoom(HS, accessToken, { name: 'Orchard workshop' });
    const destination = await createRoom(HS, accessToken, { name: 'Garden workshop' });
    const opening = 'Notes from the meeting';
    const content = { rootBody: opening, replyBody: 'Please review these notes.' };
    const { rootId: sourceRoot } = await sendThreadInRoom(HS, accessToken, source, content);
    const { rootId: destinationRoot } = await sendThreadInRoom(
      HS,
      accessToken,
      destination,
      content
    );
    // Move the source out of startup sync. Use the overview card without opening the thread.
    await Promise.all(
      Array.from({ length: 48 }, (_, i) =>
        sendStateEvent(HS, accessToken, source, 'm.room.topic', '', { topic: `Orchard visit ${i}` })
      )
    );
    await login(page, user);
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
    await page.getByRole('menuitem', { name: 'Link a thread…' }).click();
    const picker = page.getByRole('dialog', { name: 'Link a thread…' });
    await picker.getByRole('searchbox').fill(summary);
    const target = picker.getByRole('menuitemradio', { name: /Garden seed inventory/ });
    await expect(target).not.toContainText(opening);
    await target.click();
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

    // Reopen the source in a fresh document without ever opening the destination thread.
    await page.goto(threadPath(source, sourceRoot));
    await expect(links(page)).toHaveAccessibleName('Linked threads (1)', { timeout: TIMEOUT });
    await links(page).click();
    await expect(
      panel(page).getByRole('button', { name: new RegExp(`^${summary} Garden workshop · `) })
    ).toBeVisible({
      timeout: TIMEOUT,
    });
    await expect(panel(page)).not.toContainText(opening);
  }
);
