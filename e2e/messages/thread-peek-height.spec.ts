import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { sendRoomMessage, sendThreadInRoom } from '../helpers/matrix';

const TITLE = 'Harbor maintenance checklist for the crane repairs planned this weekend';
const REPLY = 'The replacement pulley arrives on Saturday.';

test('a short zoomed viewport can scroll the reply and footer into view', async ({ page }) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  const username = `tp_height_${Date.now().toString(36)}`;
  const password = randomUUID();
  const { accessToken } = await registerDisposableUser(username, password);
  const roomId = await createRoom(HOMESERVER, accessToken, { name: 'Harbor operations' });
  const targetRootId = await sendRoomMessage(HOMESERVER, accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Harbor maintenance',
  });
  await sendRoomMessage(HOMESERVER, accessToken, roomId, {
    msgtype: 'm.notice',
    body: TITLE,
    'io.mindroom.thread_summary': { version: 1, summary: TITLE },
    'm.relates_to': { rel_type: 'm.thread', event_id: targetRootId },
  });
  await sendRoomMessage(HOMESERVER, accessToken, roomId, {
    msgtype: 'm.text',
    body: REPLY,
    'm.relates_to': { rel_type: 'm.thread', event_id: targetRootId },
  });
  const source = await sendThreadInRoom(HOMESERVER, accessToken, roomId, {
    rootBody: 'Shift notes',
    replyBody: `Read https://matrix.to/#/${roomId}/${targetRootId}`,
    txnPrefix: 'peek-source',
  });
  await loginWithPassword(page, { homeserver: HOMESERVER, username, password });
  await page.goto(
    `/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(source.rootId)}`
  );
  const link = page.locator(`a[data-mention-event-id="${targetRootId}"][data-message-link]`);
  await expect(link).toBeVisible({ timeout: 30_000 });

  // Reproduce the CSS viewport at zoom and pin the actual host's link attributes to its center,
  // independent of where the source thread happens to have scrolled.
  await page.setViewportSize({ width: 600, height: 300 });
  await link.evaluate((original) => {
    const centered = original.cloneNode() as HTMLAnchorElement;
    centered.textContent = 'Centered permalink';
    Object.assign(centered.style, {
      position: 'fixed',
      insetBlockStart: '50%',
      insetInlineStart: '50%',
      transform: 'translate(-50%, -50%)',
      zIndex: '10',
    });
    document.body.append(centered);
  });
  await page.getByRole('link', { name: 'Centered permalink' }).hover();
  const peek = page.getByRole('dialog', { name: /Harbor maintenance checklist/ });
  await expect(peek).toBeVisible();
  expect(
    await peek.getByRole('heading').evaluate((heading) => {
      return (
        heading.getBoundingClientRect().height / parseFloat(getComputedStyle(heading).lineHeight)
      );
    })
  ).toBeGreaterThan(1.5);

  const reply = peek.getByText(REPLY);
  await expect(reply).not.toBeInViewport({ ratio: 0.9 });
  // Keep the wheel above Chromium's lower-viewport dead zone at 600×300.
  await peek.hover({ position: { x: 12, y: 12 } });
  await page.mouse.wheel(0, 300);
  await expect(reply).toBeInViewport({ ratio: 0.9 });
  await expect(peek.getByRole('link', { name: 'Open thread' })).toBeInViewport({ ratio: 0.9 });
});
