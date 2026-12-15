import { EventEmitter } from 'events';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
  RoomMemberEvent,
} from 'matrix-js-sdk';
import type { MatrixClient } from 'matrix-js-sdk';
import {
  exactThreadReceiptState,
  keepUnthreadedReceiptEvents,
  rememberReceiptTargetTs,
} from '../../matrix/receiptReadTs';
import { closeClient } from '../../matrix/client/closeClient';
import { forgetReadThreadRoots, rememberSeenThreadRoot } from '../../matrix/seenThreadRoots';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CrossRoomThreadIndexEntry, ThreadSignalsEntry } from './crossRoomThreadIndex';
import type { ThreadSignals } from './threadSignals';
import {
  createThreadSignalsReader,
  getThreadChangeVersion,
  getThreadSignalsReader,
  subscribeRoomSignals,
} from './threadSignalsReader';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  receiptEvents: { version: 0 },
  forgotten: new Set<(messageId: string) => void>(),
}));
vi.mock('../../matrix/client/syncedEdits', async (load) => ({
  ...(await load<typeof import('../../matrix/client/syncedEdits')>()),
  onSyncedEditForgotten: (listener: (messageId: string) => void) => {
    mocks.forgotten.add(listener);
    return () => mocks.forgotten.delete(listener);
  },
}));
vi.mock('./threadSignals', () => ({ readThreadSignals: mocks.read }));
vi.mock('../../matrix/receiptReadTs', async (load) => ({
  ...(await load<typeof import('../../matrix/receiptReadTs')>()),
  receiptEventsVersion: () => mocks.receiptEvents.version,
}));

const NOW = Date.UTC(2026, 10, 9, 12);
const quiet: ThreadSignals = {
  mentionedMe: false,
  newCount: 0,
  newSenderIds: [],
  automation: false,
};

const entry = (generation = 1, isInvolved = true) =>
  ({
    key: 'k',
    roomId: '!r:x',
    threadRootId: '$root',
    generation,
    isInvolved,
  }) as CrossRoomThreadIndexEntry;

const makeRoom = () => {
  const thread: {
    events: { getId: () => string }[];
    rootEvent?: MatrixEvent;
    replyToEvent?: MatrixEvent;
  } = {
    events: [{ getId: () => '$a' }],
  };
  const counts = { highlight: 0 };
  const room = {
    roomId: '!r:x',
    getThread: () => thread,
    getThreadUnreadNotificationCount: () => counts.highlight,
    getOldestThreadedReceiptTs: () => Infinity,
  } as unknown as Room;
  return { room, thread, counts };
};

afterEach(() => {
  mocks.read.mockReset();
  // Every client's reader hears the one store of kept edits: no client of an earlier test stays.
  mocks.forgotten.clear();
});

describe('createThreadSignalsReader', () => {
  it('reads a thread once while nothing about it changes', () => {
    mocks.read.mockReturnValue(quiet);
    const { room } = makeRoom();
    const reader = createThreadSignalsReader();
    reader.read(room, entry(), '@me:x', NOW);
    reader.read(room, entry(), '@me:x', NOW + 60_000);
    expect(mocks.read).toHaveBeenCalledTimes(1);
    reader.read(room, entry(2), '@me:x', NOW);
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });

  it('reuses both the live and checkpoint signals until their shared inputs change', () => {
    const { room, counts } = makeRoom();
    const reader = createThreadSignalsReader();
    const threadBundle = { bundle: {} };
    const live = { ...entry(1), threadBundle, isUnread: true };
    const projected = { ...entry(-2, false), threadBundle, isResolved: true, resolvedTs: NOW - 1 };
    const read = (row: CrossRoomThreadIndexEntry) => reader.read(room, row, '@me:x', NOW);
    const question = { eventId: '$q', senderId: '@mindroom_a:x', text: 'q', options: [] };
    mocks.read.mockImplementation(() => ({ ...quiet, pendingQuestion: question }));

    const liveSignals = read(live);
    const projectedSignals = read(projected);
    expect(liveSignals.pendingQuestion).toBe(question);
    expect(projectedSignals.pendingQuestion).toBeUndefined();
    expect(read(live)).toBe(liveSignals);
    expect(read(projected)).toBe(projectedSignals);
    expect(mocks.read.mock.calls.map((call) => call.slice(4))).toEqual([
      [undefined, { threadBundle, repliesRead: false }],
      [NOW - 1, { threadBundle, repliesRead: true }],
    ]);

    // A value that goes back to its original value must not revive the untouched slot.
    counts.highlight = 1;
    read(live);
    counts.highlight = 0;
    expect(read(projected)).not.toBe(projectedSignals);

    expect(read({ ...projected, isInvolved: true }).pendingQuestion).toBe(question);
    const current = read(projected);
    expect(current.pendingQuestion).toBeUndefined();
    read(entry(2));
    expect(read(projected)).not.toBe(current);
  });

  it('keeps detached events out of both slots and does not reuse pruned or replaced rooms', () => {
    const { room } = makeRoom();
    const reader = createThreadSignalsReader();
    const live = entry(0);
    const projected = entry(-1);
    const read = (row: CrossRoomThreadIndexEntry) => reader.read(room, row, '@me:x', NOW);
    mocks.read.mockImplementation(() => ({ ...quiet }));
    const liveSignals = read(live);
    const projectedSignals = read(projected);
    expect(reader.read(room, projected, '@me:x', NOW, { waiting: [] })).not.toBe(projectedSignals);
    expect(read(live)).toBe(liveSignals);
    expect(read(projected)).toBe(projectedSignals);
    reader.prune(new Set());
    expect(read(live)).not.toBe(liveSignals);
    const afterPrune = read(projected);
    expect(afterPrune).not.toBe(projectedSignals);
    expect(reader.read(makeRoom().room, projected, '@me:x', NOW)).not.toBe(afterPrune);
  });

  it('reads the SDK replyToEvent getter only once on a cache hit', () => {
    mocks.read.mockReturnValue(quiet);
    const { room, thread } = makeRoom();
    const reply = new MatrixEvent({ event_id: '$summary-reply' });
    const getReplyToEvent = vi.fn(() => reply);
    Object.defineProperty(thread, 'replyToEvent', { get: getReplyToEvent });
    const reader = createThreadSignalsReader();
    const target = entry();
    reader.read(room, target, '@me:x', NOW);
    getReplyToEvent.mockClear();

    reader.read(room, target, '@me:x', NOW);

    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(getReplyToEvent).toHaveBeenCalledTimes(1);
  });

  it('reads again when the thread gains an event the index entry does not show', () => {
    mocks.read.mockReturnValue(quiet);
    const { room, thread } = makeRoom();
    const reader = createThreadSignalsReader();
    reader.read(room, entry(), '@me:x', NOW);
    thread.events.push({ getId: () => '$reaction' });
    reader.read(room, entry(), '@me:x', NOW);
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });

  it('reads again when the root, summary reply or its edit arrives without a timeline change', () => {
    mocks.read.mockReturnValue(quiet);
    const { room, thread } = makeRoom();
    const reader = createThreadSignalsReader();
    const target = entry(0);
    const read = () => reader.read(room, target, '@me:x', NOW);
    read();
    thread.rootEvent = new MatrixEvent({ event_id: '$root' });
    read();
    expect(mocks.read).toHaveBeenCalledTimes(2);

    const reply = new MatrixEvent({ event_id: '$summary-reply' });
    thread.replyToEvent = reply;
    read();
    expect(mocks.read).toHaveBeenCalledTimes(3);

    reply.makeReplaced(new MatrixEvent({ event_id: '$reply-edit' }));
    read();
    expect(mocks.read).toHaveBeenCalledTimes(4);
    read();
    expect(mocks.read).toHaveBeenCalledTimes(4);
  });

  it('reads again once the count of changes of its thread goes up, in its room', () => {
    mocks.read.mockReturnValue(quiet);
    const { room } = makeRoom();
    const heard = new Map<string, number>();
    const reader = createThreadSignalsReader(
      (changedRoom, threadRootId) => heard.get(`${changedRoom.roomId} ${threadRootId}`) ?? 0
    );
    reader.read(room, entry(), '@me:x', NOW);
    heard.set('!r:x $other', 1);
    heard.set('!other:x $root', 1);
    reader.read(room, entry(), '@me:x', NOW);
    expect(mocks.read).toHaveBeenCalledTimes(1);
    heard.set('!r:x $root', 1);
    reader.read(room, entry(), '@me:x', NOW);
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });

  it('reads again once the room holds or loses an event a receipt names', () => {
    mocks.read.mockReturnValue(quiet);
    const { room } = makeRoom();
    const reader = createThreadSignalsReader();
    reader.read(room, entry(), '@me:x', NOW);
    reader.read(room, entry(), '@me:x', NOW);
    expect(mocks.read).toHaveBeenCalledTimes(1);
    mocks.receiptEvents.version += 1;
    reader.read(room, entry(), '@me:x', NOW);
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });

  it("reads again when the server counts the thread's mentions anew, with no event", () => {
    mocks.read.mockReturnValue(quiet);
    const { room, counts } = makeRoom();
    const reader = createThreadSignalsReader();
    counts.highlight = 1;
    reader.read(room, entry(), '@me:x', NOW);
    reader.read(room, entry(), '@me:x', NOW);
    expect(mocks.read).toHaveBeenCalledTimes(1);
    // A sync after Mark all read clears the count; no event or receipt comes with it.
    counts.highlight = 0;
    reader.read(room, entry(), '@me:x', NOW);
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });

  it('reads again once what the thread waits on lapses: an approval expires, a question ages out', () => {
    const question = { eventId: '$q', senderId: '@mindroom_a:x', text: 'q', options: [] };
    mocks.read.mockReturnValue({ ...quiet, pendingQuestion: question, waitsUntil: NOW + 30_000 });
    const { room } = makeRoom();
    const reader = createThreadSignalsReader();
    reader.read(room, entry(), '@me:x', NOW);
    reader.read(room, entry(), '@me:x', NOW + 10_000);
    expect(mocks.read).toHaveBeenCalledTimes(1);
    reader.read(room, entry(), '@me:x', NOW + 60_000);
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });

  it('asks the user only the questions of threads they take part in', () => {
    const question = { eventId: '$q', senderId: '@mindroom_a:x', text: 'q', options: [] };
    mocks.read.mockReturnValue({
      ...quiet,
      pendingQuestion: question,
      hasUnansweredQuestion: true,
    });
    const { room } = makeRoom();
    // Someone else's thread in a shared room: the agent asks them, not the user.
    const theirs = createThreadSignalsReader().read(room, entry(1, false), '@me:x', NOW);
    expect(theirs.pendingQuestion).toBeUndefined();
    expect(theirs.hasUnansweredQuestion).toBe(true);
    expect(createThreadSignalsReader().read(room, entry(), '@me:x', NOW).pendingQuestion).toBe(
      question
    );
  });

  it('shows a pending question when replacing a fallback entry with an involved index entry', () => {
    const question = {
      eventId: '$q',
      senderId: '@mindroom_a:x',
      text: 'Which color?',
      options: [],
    };
    mocks.read.mockReturnValue({ ...quiet, pendingQuestion: question });
    const { room } = makeRoom();
    const reader = createThreadSignalsReader();
    const fallback: ThreadSignalsEntry = {
      key: 'k',
      threadRootId: '$root',
      generation: 0,
      isInvolved: false,
    };

    expect(reader.read(room, fallback, '@me:x', NOW).pendingQuestion).toBeUndefined();
    expect(reader.read(room, entry(0), '@me:x', NOW).pendingQuestion).toBe(question);
  });

  it('tells the signals when the thread was resolved, so a request asked before waits no more', () => {
    mocks.read.mockReturnValue(quiet);
    const { room } = makeRoom();
    const resolved = (generation: number, resolvedTs?: number) =>
      ({ ...entry(generation), isResolved: true, resolvedTs }) as CrossRoomThreadIndexEntry;
    // One warm reader: resolving changes the entry's generation, which reads the thread again.
    const reader = createThreadSignalsReader();
    reader.read(room, entry(), '@me:x', NOW);
    reader.read(room, resolved(2, NOW - 1), '@me:x', NOW);
    reader.read(room, resolved(3), '@me:x', NOW);
    expect(mocks.read.mock.calls.map((call) => call[4])).toEqual([undefined, NOW - 1, Infinity]);
  });

  it('reads again when the resolve time changes without a generation change', () => {
    mocks.read.mockReturnValue(quiet);
    const { room } = makeRoom();
    const reader = createThreadSignalsReader();
    const target = { ...entry(0), isResolved: true, resolvedTs: NOW - 2 };
    reader.read(room, target, '@me:x', NOW);
    reader.read(room, { ...target, resolvedTs: NOW - 1 }, '@me:x', NOW);
    expect(mocks.read.mock.calls.map((call) => call[4])).toEqual([NOW - 2, NOW - 1]);
  });

  it('reads again when the same detached bundle is marked read', () => {
    mocks.read.mockReturnValue(quiet);
    const { room } = makeRoom();
    const reader = createThreadSignalsReader();
    const target = { ...entry(0), threadBundle: { bundle: {} }, isUnread: true };
    reader.read(room, target, '@me:x', NOW);
    reader.read(room, { ...target, isUnread: false }, '@me:x', NOW);
    expect(mocks.read.mock.calls.map((call) => call[5])).toEqual([
      { threadBundle: target.threadBundle, repliesRead: false },
      { threadBundle: target.threadBundle, repliesRead: true },
    ]);
  });

  it('forgets threads the index no longer lists', () => {
    mocks.read.mockReturnValue(quiet);
    const { room } = makeRoom();
    const reader = createThreadSignalsReader();
    reader.read(room, entry(), '@me:x', NOW);
    reader.prune(new Set());
    reader.read(room, entry(), '@me:x', NOW);
    expect(mocks.read).toHaveBeenCalledTimes(2);
  });
});

describe('getThreadSignalsReader', () => {
  it('notifies only the client whose room resolved a receipt target and stops on close', () => {
    const reader = '@me:x';
    const make = () => {
      const mx = createClient({ baseUrl: 'https://example.org', userId: reader });
      const room = new Room('!r:x', mx, reader);
      const stopReceipts = keepUnthreadedReceiptEvents(mx);
      const receipt = new MatrixEvent({
        type: 'm.receipt',
        content: { $target: { 'm.read': { [reader]: { thread_id: '$root', ts: 500 } } } },
      });
      mx.emit(RoomEvent.Receipt, receipt, room);
      expect(exactThreadReceiptState(room, reader, '$root').missingTargets.has('$target')).toBe(
        true
      );
      return { mx, room, stopReceipts };
    };
    const own = make();
    const other = make();
    const changed = vi.fn();
    const unsubscribe = subscribeRoomSignals(own.mx, own.room.roomId, changed);
    try {
      rememberReceiptTargetTs(other.room, '$target', 250, '$root');
      expect(changed).not.toHaveBeenCalled();
      rememberReceiptTargetTs(own.room, '$target', 250, '$root');
      expect(changed).toHaveBeenCalledOnce();
      closeClient(own.mx);
      rememberReceiptTargetTs(own.room, '$target', 251, '$root');
      expect(changed).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
      own.stopReceipts();
      other.stopReceipts();
      closeClient(other.mx);
    }
  });

  const ME = '@me:x';
  const threadEntry = (threadRootId: string) =>
    ({
      key: `!r:x ${threadRootId}`,
      roomId: '!r:x',
      threadRootId,
      generation: 1,
      isInvolved: true,
    }) as CrossRoomThreadIndexEntry;
  const A = threadEntry('$a');
  const B = threadEntry('$b');

  type EventInit = {
    id?: string;
    roomId?: string;
    threadRootId?: string;
    relatesTo?: string;
    replacement?: boolean;
    state?: boolean;
  };
  const event = ({
    id = '$event',
    roomId = '!r:x',
    threadRootId,
    relatesTo,
    replacement = false,
    state = false,
  }: EventInit = {}) =>
    ({
      getId: () => id,
      getRoomId: () => roomId,
      getType: () => (state ? 'm.room.name' : 'm.room.message'),
      isState: () => state,
      isRedacted: () => false,
      getWireContent: () =>
        replacement ? { 'm.relates_to': { rel_type: 'm.replace', event_id: relatesTo } } : {},
      threadRootId,
      getAssociatedId: () => relatesTo,
      getRelation: () => (relatesTo ? { event_id: relatesTo } : null),
    }) as unknown as MatrixEvent;
  /** An event without an ID: a live reply frame, typing. */
  const frame = { getId: () => undefined, getRoomId: () => '!r:x', isState: () => false };
  const receipt = (userId: string, threadId?: string) =>
    ({
      getContent: () => ({
        $read: { 'm.read': { [userId]: { ts: 1, ...(threadId ? { thread_id: threadId } : {}) } } },
      }),
    }) as unknown as MatrixEvent;

  /** A client with one room of two threads, each read once, and which threads a change reads again. */
  const setup = () => {
    mocks.read.mockReturnValue(quiet);
    const held = new Map<string, MatrixEvent>();
    /** The replies the summaries of unopened threads name, which no timeline holds. */
    const summarized: MatrixEvent[] = [];
    /** The roots of unopened threads that only their thread holds. */
    const rootOnly = new Set<string>();
    const receipts = { oldest: Infinity };
    const room = {
      roomId: '!r:x',
      getThread: (threadId: string) =>
        rootOnly.has(threadId) ? { id: threadId, events: [] } : null,
      getThreadUnreadNotificationCount: () => 0,
      findEventById: (eventId: string) => held.get(eventId),
      getThreads: () =>
        summarized.map((replyToEvent) => ({ replyToEvent, id: replyToEvent.threadRootId })),
      getOldestThreadedReceiptTs: () => receipts.oldest,
    } as unknown as Room;
    const mx = Object.assign(new EventEmitter(), {
      getRoom: (roomId: string) => (roomId === room.roomId ? room : null),
      getRooms: () => [
        { findEventById: () => undefined, getThreads: () => [], getThread: () => null },
        room,
      ],
      getSafeUserId: () => ME,
      stopClient: () => undefined,
      store: {},
    });
    const reader = getThreadSignalsReader(mx as unknown as MatrixClient);
    const readAgain = (): string[] => {
      mocks.read.mockClear();
      [A, B].forEach((thread) => reader.read(room, thread, ME, NOW));
      return mocks.read.mock.calls.map(([, threadRootId]) => threadRootId as string);
    };
    expect(readAgain()).toEqual(['$a', '$b']);
    expect(readAgain()).toEqual([]);
    return { mx, room, held, summarized, rootOnly, receipts, readAgain };
  };

  it('keeps sibling signals when a root is opened and when its seen mark is pruned', () => {
    const { room, readAgain } = setup();
    const root = { getId: () => '$a', getTs: () => 1000 } as MatrixEvent;
    rememberSeenThreadRoot(ME, room.roomId, root, 0);
    expect(readAgain()).toEqual(['$a']);
    forgetReadThreadRoots(ME, room.roomId, 2000);
    expect(readAgain()).toEqual(['$a']);
    expect(readAgain()).toEqual([]);
  });

  it('keeps one reader per client', () => {
    const mx = new EventEmitter() as unknown as MatrixClient;
    expect(getThreadSignalsReader(mx)).toBe(getThreadSignalsReader(mx));
    expect(getThreadSignalsReader(new EventEmitter() as unknown as MatrixClient)).not.toBe(
      getThreadSignalsReader(mx)
    );
  });

  it.each([
    ['an event the client hears', ClientEvent.Event],
    ['an event a timeline takes', RoomEvent.Timeline],
    ['an event that decrypts', MatrixEventEvent.Decrypted],
    ['an event an edit is put on or taken off', MatrixEventEvent.Replaced],
    ["a local echo's progress", RoomEvent.LocalEchoUpdated],
  ])('reads only the thread of %s', (_what, name) => {
    const { mx, readAgain } = setup();
    mx.emit(name, event({ threadRootId: '$a' }));
    expect(readAgain()).toEqual(['$a']);
    mx.emit(name, event({ roomId: '!other:x', threadRootId: '$a' }));
    expect(readAgain()).toEqual([]);
  });

  it('reads the thread of the event that an edit or a reaction relates to', () => {
    const { mx, held, readAgain } = setup();
    held.set('$reply', event({ id: '$reply', threadRootId: '$b' }));
    mx.emit(ClientEvent.Event, event({ relatesTo: '$reply' }));
    expect(readAgain()).toEqual(['$b']);
  });

  it('targets an unopened summary reply but still rereads the room for an unknown edit', () => {
    const { mx, summarized, readAgain } = setup();
    summarized.push(event({ id: '$summary-reply', threadRootId: '$b' }));
    mx.emit(ClientEvent.Event, event({ relatesTo: '$summary-reply', replacement: true }));
    expect(readAgain()).toEqual(['$b']);
    mx.emit(ClientEvent.Event, event({ relatesTo: '$unknown', replacement: true }));
    expect(readAgain()).toEqual(['$a', '$b']);
  });

  it('reads the thread whose root an event is or relates to', () => {
    const { mx, held, readAgain } = setup();
    mx.emit(ClientEvent.Event, event({ id: '$a' }));
    expect(readAgain()).toEqual(['$a']);
    held.set('$b', event({ id: '$b' }));
    mx.emit(ClientEvent.Event, event({ relatesTo: '$b' }));
    expect(readAgain()).toEqual(['$b']);
  });

  it('reads the thread a message starts that answers another message of the room', () => {
    const { mx, held, readAgain } = setup();
    held.set('$b', event({ id: '$b' }));
    mx.emit(ClientEvent.Event, event({ id: '$a', relatesTo: '$b' }));
    expect(readAgain()).toEqual(['$a', '$b']);
  });

  it('reads every thread for an event related to one the room does not hold', () => {
    const { mx, readAgain } = setup();
    mx.emit(ClientEvent.Event, event({ relatesTo: '$unheld' }));
    expect(readAgain()).toEqual(['$a', '$b']);
  });

  it('reads no thread for an event without an ID: typing, a live reply frame', () => {
    const { mx, readAgain } = setup();
    mx.emit(ClientEvent.Event, frame);
    expect(readAgain()).toEqual([]);
  });

  it('reads no thread for a state event, such as an agent writing its jobs', () => {
    const { mx, readAgain } = setup();
    mx.emit(ClientEvent.Event, event({ id: '$a', state: true }));
    expect(readAgain()).toEqual([]);
  });

  it('reads the thread a redacted event left', () => {
    const { mx, room, held, readAgain } = setup();
    // The redacted reply is no longer in its thread; the room names the thread it was in.
    held.set('$reply', event({ id: '$reply' }));
    mx.emit(RoomEvent.Redaction, event({ id: '$redaction', relatesTo: '$reply' }), room, '$a');
    expect(readAgain()).toEqual(['$a']);
    held.set('$reply', event({ id: '$reply', threadRootId: '$b' }));
    mx.emit(RoomEvent.Redaction, event({ id: '$redaction', relatesTo: '$reply' }), room);
    expect(readAgain()).toEqual(['$b']);
  });

  it('reads the thread of a message whose kept edits a full store drops', () => {
    const { held, summarized, rootOnly, readAgain } = setup();
    held.set('$card', event({ id: '$card', threadRootId: '$a' }));
    summarized.push(event({ id: '$latest', threadRootId: '$b' }));
    const forget = (messageId: string) =>
      mocks.forgotten.forEach((listener) => listener(messageId));

    forget('$card');
    expect(readAgain()).toEqual(['$a']);
    // Signals also read the reply an unopened thread's summary names, which no timeline holds.
    forget('$latest');
    expect(readAgain()).toEqual(['$b']);
    // And the root of an unopened thread, which only its thread may hold.
    rootOnly.add('$a');
    forget('$a');
    expect(readAgain()).toEqual(['$a']);
    // A message no room holds or names is in no thread whose signals were read.
    forget('$unheld');
    expect(readAgain()).toEqual([]);
  });

  // Every client shares the store of kept edits: a listener left there keeps its client in memory.
  it('hears of no dropped kept edit once its client is closed', () => {
    const { mx } = setup();
    expect(mocks.forgotten.size).toBe(1);

    closeClient(mx as unknown as MatrixClient);

    expect(mocks.forgotten.size).toBe(0);
  });

  it('reads every thread when a timeline of the room starts over, and one thread when its own does', () => {
    const { mx, room, readAgain } = setup();
    mx.emit(RoomEvent.TimelineReset, room, {});
    expect(readAgain()).toEqual(['$a', '$b']);
    mx.emit(RoomEvent.TimelineReset, room, { thread: { id: '$b' } });
    expect(readAgain()).toEqual(['$b']);
    mx.emit(RoomEvent.TimelineReset, undefined, {});
    expect(readAgain()).toEqual([]);
  });

  it('reads every thread when someone joins or leaves the room', () => {
    const { mx, readAgain } = setup();
    mx.emit(RoomMemberEvent.Membership, {}, { roomId: '!r:x' });
    expect(readAgain()).toEqual(['$a', '$b']);
    mx.emit(RoomMemberEvent.Membership, {}, { roomId: '!other:x' });
    expect(readAgain()).toEqual([]);
  });

  it("reads the thread of the user's receipt, and no thread for someone else's", () => {
    const { mx, room, readAgain } = setup();
    mx.emit(RoomEvent.Receipt, receipt(ME, '$b'), room);
    expect(readAgain()).toEqual(['$b']);
    mx.emit(RoomEvent.Receipt, receipt('@other:x', '$b'), room);
    mx.emit(RoomEvent.Receipt, receipt('@other:x'), room);
    expect(readAgain()).toEqual([]);
  });

  it("reads every thread for the user's receipt outside a thread", () => {
    const { mx, room, readAgain } = setup();
    mx.emit(RoomEvent.Receipt, receipt(ME), room);
    expect(readAgain()).toEqual(['$a', '$b']);
    mx.emit(RoomEvent.Receipt, receipt(ME, 'main'), room);
    expect(readAgain()).toEqual(['$a', '$b']);
  });

  it('exposes a receipt-free per-thread revision and treats minimal clients as unchanged', () => {
    const { mx, room, readAgain } = setup();
    const version = (id: string) =>
      getThreadChangeVersion(mx as unknown as MatrixClient, room.roomId, id);
    mx.emit(MatrixEventEvent.Replaced, event({ threadRootId: '$a' }));
    expect(version('$a')).toBe(1);
    expect(version('$b')).toBe(0);
    expect(readAgain()).toEqual(['$a']);
    mx.emit(RoomEvent.Receipt, receipt(ME), room);
    expect(readAgain()).toEqual(['$a', '$b']);
    expect(version('$a')).toBe(1);
    expect(version('$b')).toBe(0);
    mx.emit(RoomEvent.TimelineReset, room, {});
    expect(version('$a')).toBe(2);
    expect(version('$b')).toBe(2);
    expect(getThreadChangeVersion({} as MatrixClient, room.roomId, '$a')).toBe(0);
  });

  it('tells who listens to a room of an event, a reset, a receipt, a member change and a redaction', () => {
    const { mx, room } = setup();
    const onChange = vi.fn();
    const unsubscribe = subscribeRoomSignals(mx as unknown as MatrixClient, '!r:x', onChange);
    const elsewhere = vi.fn();
    subscribeRoomSignals(mx as unknown as MatrixClient, '!other:x', elsewhere);

    mx.emit(ClientEvent.Event, event({ threadRootId: '$a' }));
    mx.emit(RoomEvent.TimelineReset, room, {});
    mx.emit(RoomEvent.Receipt, receipt(ME, '$a'), room);
    mx.emit(RoomMemberEvent.Membership, {}, { roomId: '!r:x' });
    mx.emit(RoomEvent.Redaction, event({ id: '$redaction' }), room, '$a');
    expect(onChange).toHaveBeenCalledTimes(6);
    // A live reply frame and someone else's receipt change no thread's signals.
    mx.emit(ClientEvent.Event, frame);
    mx.emit(RoomEvent.Receipt, receipt('@other:x', '$a'), room);
    expect(onChange).toHaveBeenCalledTimes(6);

    unsubscribe();
    mx.emit(ClientEvent.Event, event({ threadRootId: '$a' }));
    expect(onChange).toHaveBeenCalledTimes(6);
    expect(elsewhere).not.toHaveBeenCalled();
  });

  it("reads every thread when the user's oldest thread receipt of the room changes", () => {
    const { receipts, readAgain } = setup();
    receipts.oldest = 1000;
    expect(readAgain()).toEqual(['$a', '$b']);
    expect(readAgain()).toEqual([]);
  });
});
