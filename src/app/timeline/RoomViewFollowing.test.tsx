// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { EventEmitter } from 'events';
import {
  EventType,
  MatrixEvent,
  ReceiptType,
  RelationType,
  type Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { synthesizeReceipt } from 'matrix-js-sdk/lib/models/read-receipt';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AVERY, ME, message, readerRoom } from '../messages/test-utils/readerRoom';
import { RoomViewFollowing } from './RoomViewFollowing';

vi.mock('./RoomViewFollowing.css', () => ({
  Following: 'following',
  FollowingButton: 'following-button',
  FollowingLabel: 'following-label',
}));
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({ getUserId: () => '@me:example.org' }),
}));
const settings = vi.hoisted(() => ({ hideActivity: false }));
vi.mock('../preferences/useSetting', () => ({
  useSetting: (_atom: unknown, key: 'hideActivity') => [settings[key]],
}));
vi.mock('../ui/Modal500', () => ({
  Modal500: ({ children }: { children: React.ReactNode }) => <div role="dialog">{children}</div>,
}));
vi.mock('../messages/EventReaders', () => ({
  EventReaders: ({ eventId, readers }: { eventId: string; readers?: string[] }) => (
    <p data-readers-of={eventId}>{readers?.join(',')}</p>
  ),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NAMES: Record<string, string> = {
  '@me:example.org': 'Me',
  '@avery:example.org': 'Avery',
  '@sam:example.org': 'Sam',
};

type FakeRoom = EventEmitter & {
  joined: Set<string>;
  getJoinedMembers: () => { userId: string }[];
  read: Set<string>;
  latest: { id: string; sender: string };
  liveTimeline: { getEvents: () => MatrixEvent[] };
};

/** A room whose latest event is `latest` and whose members in `read` have read it. */
const makeRoom = (): FakeRoom => {
  const emitter = new EventEmitter() as FakeRoom;
  emitter.joined = new Set(Object.keys(NAMES));
  emitter.read = new Set();
  emitter.latest = { id: '$latest', sender: '@sam:example.org' };
  emitter.liveTimeline = {
    getEvents: () => [
      message(emitter.latest.id, 1, undefined, emitter.latest.sender),
      message('~local', 2, undefined, ME),
    ],
  };
  Object.assign(emitter, {
    roomId: '!room:example.org',
    getLiveTimeline: () => emitter.liveTimeline,
    getThread: () => null,
    getJoinedMembers: () => [...emitter.joined].map((userId) => ({ userId })),
    getMember: (userId: string) => ({ rawDisplayName: NAMES[userId] }),
    getReadReceiptForUserId: (userId: string) =>
      emitter.read.has(userId) ? { eventId: emitter.latest.id, data: { ts: 1 } } : null,
  });
  return emitter;
};

let root: Root | undefined;
let container: HTMLDivElement | undefined;

beforeEach(() => {
  settings.hideActivity = false;
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = undefined;
});

const render = (room: FakeRoom | Room, threadId?: string) => {
  container = document.createElement('div');
  document.body.append(container);
  act(() => {
    root = createRoot(container!);
    root.render(<RoomViewFollowing room={room as Room} threadId={threadId} />);
  });
  return container;
};

const strip = (view: HTMLElement) => view.querySelector('[data-room-following="true"]');
/** The names it shows; none while it renders nothing. */
const names = (view: HTMLElement) => strip(view)?.textContent ?? '';

/** Emits as the SDK does, then lets the row read once, as it does after the SDK's synchronous work. */
const emitting = async (emit: () => void) => {
  await act(async () => {
    emit();
  });
};

it('shows nothing while nobody else has read the latest message', () => {
  const room = makeRoom();
  // The user's own receipt and the sender's do not count.
  room.read.add('@me:example.org').add('@sam:example.org');
  const view = render(room);
  expect(strip(view)).toBeNull();
});

it('names a reader as their receipt arrives and lists the readers on press', async () => {
  const room = makeRoom();
  const view = render(room);
  expect(names(view)).toBe('');

  room.read.add('@avery:example.org');
  await emitting(() => room.emit('Room.receipt'));
  const button = strip(view)?.querySelector('button');
  expect(button?.textContent).toBe('Avery is following the conversation.');

  act(() => button?.click());
  expect(view.querySelector('[data-readers-of="$latest"]')?.textContent).toBe('@avery:example.org');

  room.joined.delete('@avery:example.org');
  await emitting(() => room.emit('RoomState.members'));
  expect(strip(view)).toBeNull();
});

const deletionOf = (target: MatrixEvent, ts = target.getTs() + 1) =>
  new MatrixEvent({
    ...target.event,
    event_id: '$deletion',
    type: EventType.RoomRedaction,
    origin_server_ts: ts,
    redacts: target.getId(),
    content: { redacts: target.getId() },
  });

it('opens the readers of the last surviving message after a deletion', async () => {
  const { room } = readerRoom();
  const latest = message('$latest', 1);
  const deleted = message('$deleted', 2);
  await room.addLiveEvents([latest, deleted], { addToState: false });
  room.addReceipt(synthesizeReceipt(AVERY, latest, ReceiptType.Read));

  const deletion = deletionOf(deleted);
  await room.addLiveEvents([deletion], { addToState: false });
  // The SDK can leave thread metadata on a deletion in the room timeline.
  deletion.setThreadId('$thread');
  const view = render(room);
  const button = strip(view)?.querySelector('button');
  expect(button?.textContent).toBe('Avery is following the conversation.');
  act(() => button?.click());
  expect(view.querySelector('[data-readers-of="$latest"]')?.textContent).toBe(AVERY);
});

it('hides followers when the only message is redacted in place', async () => {
  const { room } = readerRoom();
  const deleted = message('$deleted', 1, undefined, ME);
  await room.addLiveEvents([deleted], { addToState: false });
  room.addReceipt(synthesizeReceipt(AVERY, deleted, ReceiptType.Read));
  const view = render(room);
  expect(names(view)).toBe('Avery is following the conversation.');

  const deletion = deletionOf(deleted);
  await emitting(() => {
    deleted.makeRedacted(deletion, room);
    room.emit(RoomEvent.Redaction, deletion, room);
  });
  expect(strip(view)).toBeNull();
});

it('stops following an edit when its original message is deleted', async () => {
  const { room } = readerRoom();
  const original = message('$original', 1, undefined, ME);
  const edit = new MatrixEvent({
    ...message('$edit', 2, undefined, ME).event,
    content: {
      msgtype: 'm.text',
      body: '* Edited',
      'm.new_content': { msgtype: 'm.text', body: 'Edited' },
      'm.relates_to': { rel_type: RelationType.Replace, event_id: '$original' },
    },
  });
  await room.addLiveEvents([original, edit], { addToState: false });
  room.addReceipt(synthesizeReceipt(AVERY, edit, ReceiptType.Read));
  const view = render(room);
  act(() => strip(view)?.querySelector('button')?.click());
  expect(view.querySelector('[data-readers-of="$edit"]')?.textContent).toBe(AVERY);

  await act(async () => {
    await room.addLiveEvents([deletionOf(original, 3)], { addToState: false });
  });
  expect(strip(view)).toBeNull();
});

it('follows the newest event, so a new message hides the names again', async () => {
  const room = makeRoom();
  room.read.add('@avery:example.org');
  const view = render(room);
  expect(names(view)).toContain('Avery');

  room.latest = { id: '$newer', sender: '@sam:example.org' };
  room.read.clear();
  await emitting(() => room.emit('Room.timeline'));
  expect(names(view)).toBe('');
});

it('stays empty while the user keeps their own activity private', () => {
  settings.hideActivity = true;
  const room = makeRoom();
  room.read.add('@avery:example.org');
  expect(names(render(room))).toBe('');
});

it('does not draw the row again for events that leave the same readers', async () => {
  const room = makeRoom();
  room.read.add('@avery:example.org');
  const getMember = vi.spyOn(room as unknown as { getMember: () => unknown }, 'getMember');
  render(room);
  const namedOnFirstDraw = getMember.mock.calls.length;
  expect(namedOnFirstDraw).toBeGreaterThan(0);

  // A streamed reply's edits arrive as timeline events and change nobody's receipt.
  await emitting(() => room.emit('Room.timeline'));
  await emitting(() => room.emit('Room.timeline'));
  expect(getMember.mock.calls.length).toBe(namedOnFirstDraw);
});

it('reads once for a page of older history, which brings an event for each of its events', async () => {
  const room = makeRoom();
  room.read.add('@avery:example.org');
  const view = render(room);
  const scans = vi.spyOn(room, 'getJoinedMembers');
  const older = () =>
    room.emit('Room.timeline', {}, room, true, false, { timeline: room.liveTimeline });

  await emitting(older);
  expect(scans).toHaveBeenCalledTimes(1);

  scans.mockClear();
  await emitting(() => {
    for (let event = 0; event < 50; event += 1) older();
  });
  expect(scans).toHaveBeenCalledTimes(1);
  expect(names(view)).toContain('Avery');
});

it('asks no receipts for the events and receipts of threads the room view does not show', async () => {
  const room = makeRoom();
  room.read.add('@avery:example.org');
  const view = render(room);
  const scans = vi.spyOn(room, 'getJoinedMembers');

  // A streamed reply's edits land in its thread's timeline, which the room passes on, and give
  // the agent a receipt in that thread.
  const threadTimeline = { getEvents: () => [] };
  const threadReceipt = {
    getContent: () => ({
      $edit: { 'm.read': { '@agent:example.org': { ts: 1, thread_id: '$thread' } } },
    }),
  };
  await emitting(() => {
    for (let edit = 0; edit < 20; edit += 1) {
      room.emit('Room.timeline', {}, room, false, false, { timeline: threadTimeline });
      room.emit('Thread.update', { id: '$thread' });
      room.emit('Room.receipt', threadReceipt, room);
    }
  });
  expect(scans).not.toHaveBeenCalled();

  // A receipt in the main timeline still counts.
  const mainReceipt = {
    getContent: () => ({
      $latest: { 'm.read': { '@avery:example.org': { ts: 2, thread_id: 'main' } } },
    }),
  };
  await emitting(() => room.emit('Room.receipt', mainReceipt, room));
  expect(scans).toHaveBeenCalledTimes(1);

  // An event of the room's own timeline still refreshes the row.
  room.latest = { id: '$newer', sender: '@sam:example.org' };
  room.read.clear();
  await emitting(() =>
    room.emit('Room.timeline', {}, room, false, false, { timeline: room.liveTimeline })
  );
  expect(names(view)).toBe('');
});

it('names a member the SDK announces before it sets their membership', async () => {
  const room = makeRoom();
  room.joined.delete('@avery:example.org');
  room.read.add('@avery:example.org');
  const view = render(room);
  expect(names(view)).toBe('');

  // Members load lazily. The SDK emits `RoomState.newMember` for a member it did not know, then
  // sets their membership.
  await emitting(() => {
    room.emit('RoomState.newMember');
    room.joined.add('@avery:example.org');
  });
  expect(names(view)).toContain('Avery');
});

it('in a thread, reads once for a burst of updates, and again for each later one', async () => {
  const room = makeRoom();
  const thread = { id: '$thread', liveTimeline: room.liveTimeline };
  Object.assign(room, { getThread: (id: string) => (id === thread.id ? thread : null) });
  const view = render(room, thread.id);
  const scans = vi.spyOn(room, 'getJoinedMembers');
  expect(names(view)).toBe('');

  // The SDK adds the thread's first page in one go, with an update for each of its events.
  await emitting(() => room.emit('Thread.update', thread));
  expect(scans).toHaveBeenCalledTimes(1);
  scans.mockClear();
  await emitting(() => {
    for (let update = 0; update < 20; update += 1) room.emit('Thread.update', thread);
  });
  expect(scans).toHaveBeenCalledTimes(1);

  // A later update reads again even when the newest event stays, as when a reply that held a
  // receipt is found again after a redaction moved it.
  room.read.add('@avery:example.org');
  await emitting(() => room.emit('Thread.update', thread));
  expect(names(view)).toContain('Avery');
});
