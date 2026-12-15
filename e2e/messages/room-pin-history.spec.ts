import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { matrixFetch, redactEvent, sendRoomMessage, sendStateEvent } from '../helpers/matrix';
import { join, PASSWORD, register, say } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HS,
  disposableHomeserverIsUp,
} from '../helpers/disposableAccounts';

for (const view of ['threaded', 'classic'] as const) {
  test(`pin history in ${view} focuses originals and follows live metadata and redactions`, async ({
    page,
  }) => {
    test.skip(!(await disposableHomeserverIsUp()), 'Needs the disposable Matrix homeserver');
    const suffix = randomUUID().slice(0, 8);
    const river = await register(`river_${suffix}`, 'River');
    const fern = await register(`mindroom_fern_${suffix}`, 'Fern');
    const iris = await register(`iris_${suffix}`, 'Iris');
    const roomId = await createRoom(HS, river.token, {
      name: 'Seed exchange',
      invite: [fern.userId, iris.userId],
    });
    await join(fern, roomId);
    const original = await say(river, roomId, 'The seeds are in the wooden box.');
    await join(iris, roomId);
    const earlier = await say(river, roomId, 'Check the shelves after lunch.');
    const reply = await say(fern, roomId, 'I put labels on the shelves.', earlier);
    await matrixFetch(HS, `/rooms/${encodeURIComponent(roomId)}/leave`, {
      method: 'POST',
      accessToken: iris.token,
      body: '{}',
    });
    await sendStateEvent(HS, river.token, roomId, 'm.room.pinned_events', '', {
      pinned: [original],
    });
    const live = await say(river, roomId, 'Leave the window open for now.');
    const initial = await matrixFetch<{ event_id: string; type: string }[]>(
      HS,
      `/rooms/${encodeURIComponent(roomId)}/state`,
      { accessToken: river.token }
    );
    const batch = initial.find(({ type }) => type === 'm.room.pinned_events')!.event_id;
    const ordinary = await sendRoomMessage(HS, river.token, roomId, {
      msgtype: 'm.text',
      body: 'An ordinary message cannot be hidden by a setup hint.',
    });
    type MemberChange = {
      event_id: string;
      origin_server_ts: number;
      type: string;
      state_key?: string;
      content: { membership?: string };
      unsigned?: { replaces_state?: string; prev_content?: { membership?: string } };
    };
    const { chunk } = await matrixFetch<{ chunk: MemberChange[] }>(
      HS,
      `/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=40`,
      { accessToken: river.token }
    );
    const irisEvents = chunk.filter(
      (event) => event.type === 'm.room.member' && event.state_key === iris.userId
    );
    const leave = irisEvents.find((event) => event.content.membership === 'leave')!;
    const irisJoin = irisEvents.find((event) => event.content.membership === 'join')!;
    expect(leave.unsigned?.replaces_state).toBe(irisJoin.event_id);
    expect(leave.unsigned?.prev_content?.membership).toBe('join');
    const at = chunk.find((event) => event.event_id === reply)!.origin_server_ts + 1;
    const initialName = initial.find(({ type }) => type === 'm.room.name')!.event_id;
    await page.addInitScript(
      ({ room, mode }) => {
        localStorage.setItem(`roomViewMode:${room}`, JSON.stringify(mode));
      },
      { room: roomId, mode: view }
    );
    await loginWithPassword(page, { homeserver: HS, username: river.username, password: PASSWORD });
    await page.goto(`/home/${encodeURIComponent(roomId)}`);
    const card = page.locator('[data-pin-history-card]');
    const row = (id: string) => page.locator(`[data-message-id=${JSON.stringify(id)}]`);
    await expect(card).toHaveCount(1);
    await expect(row(batch).locator('button')).toContainText('River pinned a message');

    await sendStateEvent(HS, river.token, roomId, 'io.mindroom.import_history', '', {
      version: 1,
      pins: [{ id: 'notice-1', at, actor: null, target: original, after: earlier }],
      pin_batches: [batch],
      setup: [ordinary, initialName, ...irisEvents.map(({ event_id }) => event_id)],
    });
    await expect(row(batch)).toHaveCount(0);
    await expect(row(ordinary)).toBeVisible();
    await expect(row(leave.event_id)).toHaveCount(0);
    await expect(row(initialName)).toHaveCount(0);
    await expect(card).toHaveCount(1);
    const historical = page.getByRole('button', { name: /A message was pinned.*wooden box/ });
    await expect(historical).toBeVisible();
    const owner = view === 'classic' ? reply : earlier;
    await expect(
      row(owner).locator('xpath=following::button[@data-pin-history-card][1]')
    ).toContainText('River: The seeds are in the wooden box.');
    if (view === 'threaded') {
      await expect(historical.locator('xpath=following::*[@data-message-id][1]')).toHaveAttribute(
        'data-message-id',
        live
      );
    }
    await historical.focus();
    await historical.press('Enter');
    await expect(page).toHaveURL((url) =>
      decodeURIComponent(url.pathname).endsWith(`/${original}`)
    );

    // The very same creator later makes a real pin. It must not be treated as another batch.
    await sendStateEvent(HS, river.token, roomId, 'm.room.pinned_events', '', {
      pinned: [original, reply],
    });
    const replyPin = page.getByRole('button', {
      name: /River pinned a message.*labels on the shelves/,
    });
    await expect(replyPin).toBeVisible();
    await replyPin.click();
    await expect(page).toHaveURL(
      (url) =>
        decodeURIComponent(url.pathname).endsWith(`/${reply}`) &&
        url.searchParams.get('threadId') === earlier
    );
    await page.goto(`/home/${encodeURIComponent(roomId)}`);
    await redactEvent(HS, river.token, roomId, original);
    await expect(card.filter({ hasText: 'A message was pinned' })).toContainText(
      'This message has been deleted'
    );
    await expect(card.filter({ hasText: 'A message was pinned' })).not.toContainText('wooden box');

    await page.evaluate(() => {
      const stored = JSON.parse(localStorage.getItem('settings') ?? '{}') as object;
      localStorage.setItem('settings', JSON.stringify({ ...stored, showHiddenEvents: true }));
    });
    await page.reload();
    await expect(row(initialName)).toBeVisible();
    await expect(row(batch)).toContainText('Pinned messages updated');
  });
}
