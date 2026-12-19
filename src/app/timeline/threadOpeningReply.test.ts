// @vitest-environment jsdom
import { createClient, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { getUnreadThreadOpeningRow } from './threadOpeningReply';

const roomId = '!room:example.org';
const viewerId = '@reader:example.org';
const rootId = '$root';
const message = (
  id: string,
  ts: number,
  content: Record<string, unknown>,
  sender = '@writer:example.org'
) =>
  new MatrixEvent({
    event_id: id,
    room_id: roomId,
    sender,
    origin_server_ts: ts,
    type: 'm.room.message',
    content: { body: id, msgtype: 'm.text', ...content },
  });
const relation = { 'm.relates_to': { rel_type: RelationType.Thread, event_id: rootId } };

it('uses the unread badge reply only when its own row can be shown', () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: viewerId });
  const room = new Room(roomId, mx, viewerId);
  const thread = room.createThread(rootId, message(rootId, 1, {}), [], false);
  const reply = message('$reply', 2, relation);
  const notice = message('$notice', 3, {
    ...relation,
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': true,
  });
  const edit = message('$edit', 4, {
    'm.relates_to': { rel_type: RelationType.Replace, event_id: '$reply' },
  });
  const events = [reply, notice, edit];
  vi.spyOn(thread, 'events', 'get').mockReturnValue(events);
  const scroller = document.createElement('div');
  scroller.innerHTML = ['$reply', '$notice', '$edit', '$own']
    .map((id) => `<div data-message-id="${id}"></div>`)
    .join('');
  const row = scroller.firstElementChild!;
  const select = (hiddenId?: string) =>
    getUnreadThreadOpeningRow(thread, viewerId, scroller, (_, id) => id === hiddenId);
  expect(select()).toBe(row);
  expect(select('$reply')).toBeNull();
  row.remove();
  expect(select()).toBeNull();
  scroller.append(row);

  const own = message('$own', 5, relation, viewerId);
  events.push(own);
  expect(select()).toBeNull();
  events.pop();

  room.addReceipt(
    new MatrixEvent({
      type: 'm.receipt',
      room_id: roomId,
      content: { $reply: { 'm.read': { [viewerId]: { ts: 6, thread_id: rootId } } } },
    })
  );
  expect(select()).toBeNull();
});
