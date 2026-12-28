import {
  ClientEvent,
  createClient,
  FeatureSupport,
  MatrixEvent,
  ReceiptType,
  Room,
  Thread,
  type IEvent,
} from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { keepSyncedEdits } from '../../matrix/client/syncedEdits';
import { MINDROOM_SECRET_REQUEST_KEY } from '../../matrix/protocol/secretRequest';
import {
  secretRequestEditContent,
  secretRequestPayload,
} from '../../matrix/protocol/secretRequest.test.shared';
import listedRoot from './fixtures/thread-summary-title-last.json';
import { getUnreadThreadReply } from './roomThreadList';
import { getFinishingEdit } from './streamFinish';
import { buildThreadRecord } from './threadRecord';

const { room_id: roomId, sender: reader, event_id: rootId } = listedRoot;
const bundle = listedRoot.unsigned['m.relations']['m.thread'];
const title = { ...bundle.latest_event, room_id: roomId };
const reply = { ...bundle['io.mindroom.latest_reply'], room_id: roomId };
const listedEdit = reply.unsigned['m.relations']['m.replace'];

const unsigned = (wire: object) => ({ 'm.relations': { 'm.thread': wire } });
const bundledReply = (event: Partial<IEvent>) => ({ ...bundle, 'io.mindroom.latest_reply': event });

const fixture = (wire: object = bundle, page = [title, reply]) => {
  const raw = { ...listedRoot, unsigned: unsigned(wire) };
  const fetchFn = vi.fn(async (url: RequestInfo | URL) =>
    Response.json(String(url).includes('/relations/') ? { chunk: page, next_batch: 'older' } : raw)
  );
  const mx = createClient({ baseUrl: 'https://example.org', userId: reader, fetchFn });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room(roomId, mx, reader, { timelineSupport: true });
  mx.store.storeRoom(room);
  room.processListedThreadRoots([mx.getEventMapper()(structuredClone(raw))], true, [raw]);
  const thread = room.getThread(rootId)!;
  const record = () => buildThreadRecord({ room, threadRootId: rootId, currentUserId: reader });
  return { room, thread, cardUnread: () => record().status.isUnread, record, fetchFn };
};

let support: FeatureSupport;
beforeEach(() => {
  support = Thread.hasServerSideSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
});
afterEach(() => {
  Thread.hasServerSideSupport = support;
  vi.restoreAllMocks();
});

const receipt = (room: Room, target: string) => {
  const pos = { thread_id: rootId, ts: listedEdit.origin_server_ts + 2 };
  const content = { [target]: { [ReceiptType.Read]: { [reader]: pos } } };
  room.addReceipt(new MatrixEvent({ type: 'm.receipt', room_id: roomId, content }));
};

it.each([
  { target: undefined, unread: true },
  { target: reply.event_id, unread: false },
  { target: listedEdit.event_id, unread: false },
  { target: '$unknown-edit', unread: true },
])('agrees before and after hydration (receipt on $target)', async ({ target, unread }) => {
  const { room, thread, fetchFn, cardUnread } = fixture();
  if (target) receipt(room, target);
  expect(thread.findEventById(reply.event_id)).toBeUndefined();
  expect(cardUnread()).toBe(unread);
  expect(fetchFn).not.toHaveBeenCalled();
  await thread.initialize();
  expect(thread.findEventById(reply.event_id)).toBeDefined();
  expect(cardUnread()).toBe(unread);
});

it('uses an ordinary reply when neither bundle has an edit', () => {
  const { cardUnread } = fixture(bundledReply({ ...reply, unsigned: {} }));
  expect(cardUnread()).toBe(true);
});

it.each([undefined, 0])('requires a positive wire count (%s)', (count) => {
  const { thread, cardUnread } = fixture();
  thread.setServerThreadSummary(
    count === undefined ? {} : { unsigned: unsigned({ ...bundle, count }) }
  );
  expect(cardUnread()).toBe(false);
});

it('leaves the first relations page in charge', async () => {
  const { thread, cardUnread } = fixture(bundle, [title]);
  await thread.initialize();
  expect(cardUnread()).toBe(false);
});

const replacement = (target: string, body: Record<string, unknown>) => ({
  ...listedEdit,
  origin_server_ts: reply.origin_server_ts,
  content: { 'm.relates_to': { rel_type: 'm.replace', event_id: target }, 'm.new_content': body },
});
const withEdit = (event: Partial<IEvent>, edit: Partial<IEvent>) => ({
  ...event,
  unsigned: { 'm.relations': { 'm.replace': edit } },
});
const finish = { msgtype: 'm.text', body: 'Done', 'io.mindroom.stream_status': 'completed' };

it('does not mark a reply unread when only the listing carries the receipted edit', () => {
  const { room, thread, cardUnread } = fixture();
  const mergedEdit = {
    ...listedEdit,
    event_id: '$merged-edit',
    origin_server_ts: listedEdit.origin_server_ts + 1,
  };
  thread.rootEvent!.setUnsigned(unsigned(bundledReply(withEdit(reply, mergedEdit))));
  receipt(room, listedEdit.event_id);
  expect(cardUnread()).toBe(false);
});

it('keeps the held reply and its finish on a tie', () => {
  const { thread } = fixture();
  const held = new MatrixEvent({
    ...reply,
    event_id: '$held',
    origin_server_ts: reply.origin_server_ts - 1,
    unsigned: {},
  });
  thread.addEvent(held, false);
  held.makeReplaced(new MatrixEvent(replacement('$held', finish)));
  expect(getUnreadThreadReply(thread, reader)).toBe(held);
});

it('does not treat a distinct held copy edited to a title as detached', () => {
  const { thread, cardUnread } = fixture();
  const held = new MatrixEvent({ ...reply, unsigned: {} });
  thread.addEvent(held, false);
  held.makeReplaced(new MatrixEvent(replacement(reply.event_id, title.content)));
  expect(cardUnread()).toBe(false);
});

it('still returns a finish only present on a different merged-root reply', () => {
  const { thread } = fixture();
  const edit = { ...replacement('$history', finish), origin_server_ts: title.origin_server_ts + 1 };
  const fromHistory = withEdit({ ...reply, event_id: '$history' }, edit);
  thread.rootEvent!.setUnsigned(unsigned(bundledReply(fromHistory)));
  const unread = getUnreadThreadReply(thread, reader)!;
  expect(unread.getId()).toBe('$history');
  expect(getFinishingEdit(unread, thread)?.getTs()).toBe(edit.origin_server_ts);
});

const syncEdit = (room: Room, edit: Partial<IEvent>) => {
  const stop = keepSyncedEdits(room.client);
  onTestFinished(() => {
    room.client.emit(ClientEvent.DeleteRoom, room.roomId);
    stop();
  });
  room.client.emit(ClientEvent.Event, new MatrixEvent({ ...edit, room_id: roomId }));
};

it.each(['root bundle', 'sync'])('does not use a listed request folded by %s', (source) => {
  const sender = '@mindroom_helper:example.org';
  const request = { [MINDROOM_SECRET_REQUEST_KEY]: secretRequestPayload() };
  const content = { ...reply.content, ...request, msgtype: 'm.notice' };
  const pending = { ...reply, sender, content, unsigned: {} };
  const { room, thread, record } = fixture(bundledReply(pending));
  const edit = {
    ...listedEdit,
    sender,
    content: secretRequestEditContent(reply.event_id),
  };
  if (source === 'sync') syncEdit(room, edit);
  else thread.rootEvent!.setUnsigned(unsigned(bundledReply(withEdit(pending, edit))));
  const card = record();
  expect(card.presentation.latestReplyPreviewText).toBeUndefined();
  expect(card.status.isUnread).toBe(false);
});

it('does not use a detached plain reply superseded by a separately synced title edit', () => {
  const { room, record } = fixture();
  const edit = replacement(reply.event_id, title.content);
  syncEdit(room, {
    ...edit,
    event_id: '$new-revision',
    origin_server_ts: title.origin_server_ts + 2,
  });
  const card = record();
  expect(card.presentation.latestReplyPreviewText).toBeUndefined();
  expect(card.status.isUnread).toBe(false);
});

it('keeps a plain reply unread when the synced edit is already bundled', () => {
  const { room, cardUnread } = fixture();
  syncEdit(room, listedEdit);
  expect(cardUnread()).toBe(true);
});
