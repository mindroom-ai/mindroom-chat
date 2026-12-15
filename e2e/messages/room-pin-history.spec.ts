import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  createDefaultThreadFilterState,
  matrixFetch,
  redactEvent,
  seedRoomOverviewState,
  sendRoomMessage,
  sendStateEvent,
} from '../helpers/matrix';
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
    await sendStateEvent(HS, river.token, roomId, 'm.room.pinned_events', '', {
      pinned: [original],
      reason: 'Pin list checkpoint',
    });
    const ordinary = await sendRoomMessage(HS, river.token, roomId, {
      msgtype: 'm.text',
      body: 'An ordinary message cannot be hidden by a setup hint.',
    });
    const ignoredOriginal = await say(fern, roomId, 'The spare jars are by the door.');
    const afterIgnoredOriginal = await say(river, roomId, 'Bring a bag for the seed packets.');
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
    const unchangedBatch = chunk.find(
      (event) => event.type === 'm.room.pinned_events' && event.event_id !== batch
    )!.event_id;
    const irisEvents = chunk.filter(
      (event) => event.type === 'm.room.member' && event.state_key === iris.userId
    );
    const leave = irisEvents.find((event) => event.content.membership === 'leave')!;
    const irisJoin = irisEvents.find((event) => event.content.membership === 'join')!;
    expect(leave.unsigned?.replaces_state).toBe(irisJoin.event_id);
    expect(leave.unsigned?.prev_content?.membership).toBe('join');
    const at = chunk.find((event) => event.event_id === reply)!.origin_server_ts + 1;
    const originalTs = chunk.find((event) => event.event_id === original)!.origin_server_ts;
    const ignoredTs = chunk.find((event) => event.event_id === ignoredOriginal)!.origin_server_ts;
    const initialName = initial.find(({ type }) => type === 'm.room.name')!.event_id;
    await loginWithPassword(page, { homeserver: HS, username: river.username, password: PASSWORD });
    // A thread permalink switches Classic to Threads. Seed the desired view on each fresh visit.
    await seedRoomOverviewState({
      page,
      roomId,
      userId: river.userId,
      viewMode: view,
      filterState: { ...createDefaultThreadFilterState(), sortBy: 'natural', sortDirection: 'asc' },
    });
    const roomPath = `/home/${encodeURIComponent(roomId)}`;
    await page.goto(roomPath);
    const card = page.locator('[data-pin-history-card]');
    const row = (id: string) => page.locator(`[data-message-id=${JSON.stringify(id)}]`);
    await expect(card).toHaveCount(1);
    await expect(row(batch).locator('button')).toContainText('River pinned a message');

    const history = {
      version: 1,
      pins: [
        { id: 'notice-1', at, actor: null, target: original, after: earlier },
        { id: 'notice-2', at: originalTs, actor: fern.userId, target: original, after: original },
        {
          id: 'notice-3',
          at: ignoredTs,
          actor: iris.userId,
          target: ignoredOriginal,
          after: ignoredOriginal,
        },
      ],
      pin_batches: [unchangedBatch],
      setup: [ordinary, initialName, ...irisEvents.map(({ event_id }) => event_id)],
    };
    await sendStateEvent(HS, river.token, roomId, 'io.mindroom.import_history', '', history);
    const disclosure = row(batch).getByRole('button', { name: /^Pinned messages updated/ });
    const quote = row(batch).locator('[data-pin-history-card]');
    await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    await expect(disclosure.locator('time')).toHaveCount(1);
    await expect(quote).toHaveCount(0);
    await disclosure.focus();
    await disclosure.press('Enter');
    await expect(disclosure).toBeFocused();
    await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    await expect(quote).toHaveAccessibleName('River The seeds are in the wooden box.');
    await expect(quote.locator('time')).toHaveCount(0);
    await disclosure.press('Enter');
    await expect(quote).toHaveCount(0);

    await sendStateEvent(HS, river.token, roomId, 'io.mindroom.import_history', '', {
      ...history,
      pin_batches: [batch, unchangedBatch],
    });
    await expect(row(batch)).toHaveCount(0);
    await expect(row(ordinary)).toBeVisible();
    await expect(row(leave.event_id)).toHaveCount(0);
    await expect(row(initialName)).toHaveCount(0);
    await expect(row(unchangedBatch)).toHaveCount(0);
    await expect(card).toHaveCount(3);
    const atOriginal = page.getByRole('button', { name: /^Fern pinned a message/ });
    await expect(
      row(original).locator('xpath=following::button[@data-pin-history-card][1]')
    ).toContainText('Fern pinned a message');
    const historical = page.getByRole('button', { name: /A message was pinned.*wooden box/ });
    await expect(historical).toBeVisible();
    const owner = view === 'classic' ? reply : earlier;
    await expect(
      row(owner).locator('xpath=following::button[@data-pin-history-card][1]')
    ).toContainText('The seeds are in the wooden box.');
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

    await expect(row(original)).toBeInViewport();
    await expect(row(original)).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    // A pinned-event permalink is a focused history view, not the live room timeline.
    await page.goto(roomPath);
    await expect(historical).toBeVisible();

    // The very same creator later makes a real pin. It must not be treated as another batch.
    await sendStateEvent(HS, river.token, roomId, 'm.room.pinned_events', '', {
      pinned: [original, reply],
    });
    const replyPin = page.getByRole('button', {
      name: /River pinned a message.*labels on the shelves/,
    });
    await expect(replyPin).toBeVisible();

    // Leave the thread unopened while a remote edit to its pinned reply arrives.
    const updated = 'The labels are on the top shelf.';
    const edit = await sendRoomMessage(HS, fern.token, roomId, {
      msgtype: 'm.text',
      body: `* ${updated}`,
      'm.new_content': { msgtype: 'm.text', body: updated },
      'm.relates_to': { rel_type: 'm.replace', event_id: reply },
    });
    const editedPin = card.filter({ hasText: 'River pinned a message' });
    await expect(editedPin).toContainText(updated);
    await expect(editedPin).not.toContainText('I put labels on the shelves.');
    await redactEvent(HS, fern.token, roomId, edit);
    await expect(editedPin).toContainText('I put labels on the shelves.');
    await expect(editedPin).not.toContainText(updated);
    await replyPin.click();
    await expect(page).toHaveURL(
      (url) =>
        decodeURIComponent(url.pathname).endsWith(`/${reply}`) &&
        url.searchParams.get('threadId') === earlier
    );
    // Classic can still have an inline copy of this reply behind the panel.
    const threadRow = row(reply).filter({ visible: true }).last();
    await expect(threadRow).toBeInViewport();
    await expect(threadRow).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await page.goto(roomPath);
    await expect(atOriginal).toContainText('wooden box');
    await expect(row(reply)).toHaveCount(view === 'classic' ? 1 : 0);
    await redactEvent(HS, river.token, roomId, original);
    await expect(card.filter({ hasText: 'A message was pinned' })).toContainText(
      'This message has been deleted'
    );
    await expect(card.filter({ hasText: 'A message was pinned' })).not.toContainText('wooden box');
    await expect(row(original)).toHaveCount(0);
    await expect(atOriginal).toContainText('This message has been deleted');
    await expect
      .poll(() =>
        atOriginal.evaluate((pin) =>
          Array.from(document.querySelectorAll('[data-message-id]'))
            .find(
              (message) =>
                (pin.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
            )
            ?.getAttribute('data-message-id')
        )
      )
      .toBe(earlier);

    await page.evaluate(() => {
      const stored = JSON.parse(localStorage.getItem('settings') ?? '{}') as object;
      localStorage.setItem('settings', JSON.stringify({ ...stored, showHiddenEvents: true }));
    });
    await page.reload();
    await expect(row(initialName)).toBeVisible();
    await expect(row(batch)).toContainText('Pinned messages updated');
    await expect(row(batch).locator('time')).toHaveCount(1);
    await expect(row(batch).getByRole('button')).toHaveCount(0);
    await expect(row(unchangedBatch)).toContainText('Pinned messages updated');
    await expect(row(unchangedBatch).locator('[data-pin-history-card]')).toHaveCount(0);
    await expect(atOriginal).toContainText('This message has been deleted');

    // Keep the anchor's page loaded while its author is ignored. The unrelated pinner's
    // notice should stay at the same position, but no longer show or open the message.
    const ignoredPin = card.filter({ hasText: 'Iris pinned a message' });
    await expect(row(ignoredOriginal)).toBeVisible();
    await expect(ignoredPin).toContainText('The spare jars are by the door.');
    await matrixFetch(
      HS,
      `/user/${encodeURIComponent(river.userId)}/account_data/m.ignored_user_list`,
      {
        method: 'PUT',
        accessToken: river.token,
        body: JSON.stringify({ ignored_users: { [fern.userId]: {} } }),
      }
    );
    await expect(row(ignoredOriginal)).toHaveCount(0);
    await expect(ignoredPin).toContainText('Message unavailable');
    await expect(ignoredPin).not.toContainText('The spare jars are by the door.');
    await expect(ignoredPin.and(page.getByRole('button'))).toBeDisabled();
    await expect(ignoredPin).toHaveAttribute('tabindex', '-1');
    await expect(
      row(ordinary).locator('xpath=following::*[@data-pin-history-card][1]')
    ).toContainText('Iris pinned a message');
    await expect(row(afterIgnoredOriginal)).toBeVisible();
  });
}
