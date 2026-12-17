import {
  createClient,
  MatrixEvent,
  ReceiptType,
  RoomEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import { describe, expect, it, onTestFinished } from 'vitest';
import { keepUnthreadedReceiptEvents } from '../matrix/receiptReadTs';
import { readThreadOpeningEvidence, resolveThreadOpening } from './threadOpeningUnread';

const rootId = '$root';
const roomId = '!room:test';
const reader = '@reader:test';
const writer = '@writer:test';
const message = (id: string, ts: number, sender = writer, content = {}) =>
  new MatrixEvent({
    event_id: id,
    room_id: roomId,
    type: 'm.room.message',
    origin_server_ts: ts,
    sender,
    content: {
      msgtype: 'm.text',
      body: id,
      ...(id !== rootId && { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } }),
      ...content,
    },
  });
const root = message(rootId, 10);
const first = message('$first', 20);
const later = message('$later', 30);
const own = message('$own', 40, reader);

const open = (
  events: MatrixEvent[],
  {
    threadReceipt,
    privateThreadReceipt,
    syntheticThreadReceipt,
    unthreadedReceipt,
    previewTail,
    checkPreviewWindow,
    unknownUnthreaded = false,
    rootRead = true,
    complete = true,
    requireReceiptInTail = false,
    connectedTail = events,
    visibleRow = (id: string) => id,
  }: {
    threadReceipt?: string;
    privateThreadReceipt?: string;
    syntheticThreadReceipt?: string;
    unthreadedReceipt?: string;
    previewTail?: MatrixEvent;
    checkPreviewWindow?: boolean;
    unknownUnthreaded?: boolean;
    rootRead?: boolean;
    complete?: boolean;
    requireReceiptInTail?: boolean;
    connectedTail?: MatrixEvent[];
    visibleRow?: (id: string) => string | undefined;
  } = {}
) => {
  const room = {
    roomId,
    findEventById: (id: string) => events.find((event) => event.getId() === id),
    getLastUnthreadedReceiptFor: () => (unknownUnthreaded ? { ts: 999 } : undefined),
    getReadReceiptForUserId: () =>
      rootRead ? { eventId: rootId, data: { ts: 10, thread_id: 'main' } } : undefined,
  } as unknown as Room;
  if (unthreadedReceipt) {
    const client = createClient({ baseUrl: 'https://example.org', userId: reader });
    onTestFinished(keepUnthreadedReceiptEvents(client));
    client.emit(
      RoomEvent.Receipt,
      new MatrixEvent({
        content: { [unthreadedReceipt]: { 'm.read': { [reader]: { ts: 999 } } } },
      }),
      room
    );
  }
  const thread = {
    room,
    id: rootId,
    rootEvent: root,
    events,
    getReadReceiptForUserId: (_user: string, real: boolean, type: ReceiptType) => {
      const eventId =
        type === ReceiptType.ReadPrivate
          ? privateThreadReceipt
          : ((real ? undefined : syntheticThreadReceipt) ?? threadReceipt);
      return eventId ? { eventId, data: { ts: 999, thread_id: rootId } } : undefined;
    },
  } as unknown as Thread;
  const evidence = readThreadOpeningEvidence({
    room,
    thread,
    threadId: rootId,
    viewerId: reader,
    events,
    backwardBoundaryConfirmed: complete,
    tailComplete: true,
    connectedTail,
    previewTailTs: previewTail?.getTs(),
    checkPreviewWindow,
  });
  return resolveThreadOpening({ evidence, requireReceiptInTail, visibleRow });
};

const unread = (eventId: string, incomplete = false) => ({ eventId, incomplete });

describe('ordinary thread opening evidence', () => {
  it('reads the root by the main timeline rules and puts it before unread replies', () => {
    expect(open([root, first, later], { rootRead: false })).toEqual(unread(rootId));
    expect(open([root, first, later])).toEqual(unread('$first'));
    expect(open([root], { rootRead: false })).toEqual(unread(rootId));
  });

  it('does not use receipt send time and ignores own replies', () => {
    expect(open([root, first, later, own], { threadReceipt: '$first' })).toEqual(unread('$later'));
    expect(open([root, first, later, own], { threadReceipt: '$later' })).toBe('latest');
  });

  it('checks newer preview replies against real scoped or named unthreaded receipts', () => {
    const events = [root, first, later, own];
    const preview = { previewTail: first, syntheticThreadReceipt: '$own' };
    expect(open(events, { ...preview, threadReceipt: '$first' })).toEqual(unread('$later'));
    expect(open(events, { ...preview, privateThreadReceipt: '$later' })).toBe('latest');
    expect(open(events, { ...preview, unthreadedReceipt: '$later' })).toBe('latest');
    expect(open(events, { ...preview, unthreadedReceipt: '$not-held' })).toBe('gap');
    expect(open([root, first, own], preview)).toBe('latest');
  });

  it('does not match a measured preview when another peer reply intervened before the same tail', () => {
    const options = {
      checkPreviewWindow: true,
      visibleRow: (id: string) => (id === '$first' ? '$anchor' : id),
    };
    const saved = open([root, first, later], options);
    expect(saved).toMatchObject({
      eventId: '$anchor',
      incomplete: false,
      previewWindow: expect.any(String),
    });
    expect(open([root, first, later], { ...options, previewTail: later })).toEqual(saved);
    const intervening = open([root, first, message('$intervening', 25), later], {
      ...options,
      previewTail: later,
    });
    expect(intervening).toMatchObject(unread('$anchor'));
    expect(intervening).not.toEqual(saved);
  });

  it('places a late finish at its original reply, not at the newer reply or the edit', () => {
    const answer = message('$answer', 11);
    const finish = message('$finish', 35, writer, {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$answer' },
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Finished.',
        'io.mindroom.stream_status': 'completed',
      },
      'io.mindroom.stream_status': 'completed',
    });
    answer.makeReplaced(finish);
    const events = [root, answer, first, later, finish];
    expect(open(events, { threadReceipt: '$first' })).toEqual(unread('$answer'));
    expect(open(events, { threadReceipt: '$finish' })).toBe('latest');
    const preview = { previewTail: later, syntheticThreadReceipt: '$own' };
    expect(open([...events, own], { ...preview, threadReceipt: '$later' })).toEqual(
      unread('$answer')
    );
    expect(open([...events, own], { ...preview, threadReceipt: '$finish' })).toBe('latest');
    const unknowns = [{ unknownUnthreaded: true }, { threadReceipt: '$missing-public' }];
    for (const unknown of unknowns) {
      const gap = { complete: false, ...unknown };
      expect(open(events, { ...gap, privateThreadReceipt: '$finish' })).toBe('latest');
      // Reading the last reply doesn't read the later finish of an older answer.
      expect(open(events, { ...gap, privateThreadReceipt: '$later' })).toBe('gap');
      expect(open(events, gap)).toBe('gap');
    }
    const unknownPrivate = { complete: false, privateThreadReceipt: '$missing-private' };
    expect(open(events, { ...unknownPrivate, threadReceipt: '$finish' })).toBe('latest');
    expect(open(events, { ...unknownPrivate, threadReceipt: '$first' })).toBe('gap');
  });

  it('excludes hidden and redacted rows, but uses the row that actually shows grouped content', () => {
    expect(open([root, first], { previewTail: root, visibleRow: () => undefined })).toBe('latest');
    const redacted = message('$redacted', 15);
    redacted.event.unsigned = {
      redacted_because: {
        event_id: '$redaction',
        type: 'm.room.redaction',
        sender: writer,
        origin_server_ts: 16,
        content: {},
        unsigned: {},
      },
    };
    expect(
      open([root, redacted, first, later], {
        visibleRow: (id) => (id === '$first' ? undefined : id === '$later' ? '$group' : id),
      })
    ).toEqual(unread('$group'));
  });

  it('knows the first unread after a receipt inside the connected live tail', () => {
    const newest = message('$newest', 35);
    const events = [root, first, later, newest];
    expect(open(events, { complete: false, threadReceipt: '$first' })).toEqual(unread('$later'));
    // The same verified target in detached/supplemental history doesn't join the tail.
    expect(
      open(events, { complete: false, threadReceipt: '$first', connectedTail: [later, newest] })
    ).toEqual(unread('$later', true));
  });

  it('can decide before refresh only with a verified receipt in the connected tail', () => {
    const events = [root, first, later];
    const early = { complete: false, requireReceiptInTail: true };
    expect(open(events, { ...early, threadReceipt: '$later' })).toBe('latest');
    expect(open(events, { ...early, threadReceipt: '$first' })).toEqual(unread('$later'));
    expect(open(events, { ...early, threadReceipt: '$missing' })).toBeUndefined();
    expect(open(events, { ...early, complete: true })).toBeUndefined();
    expect(
      open(events, { ...early, threadReceipt: '$later', connectedTail: [first] })
    ).toBeUndefined();
  });

  it('keeps a settled tail caught up when covered by a verified receipt outside the window', () => {
    expect(
      open([root, first, later], {
        complete: false,
        threadReceipt: '$later',
        connectedTail: [first],
      })
    ).toBe('latest');
  });

  it('distinguishes a verified gap candidate, an unknown receipt, and no receipt', () => {
    expect(open([root, first], { complete: false })).toEqual(unread('$first', true));
    expect(open([root, first], { complete: false, threadReceipt: '$first' })).toBe('latest');
    expect(open([root, first], { complete: false, threadReceipt: '$unknown' })).toBe('gap');
    expect(open([root, own], { complete: false })).toBe('gap');
    expect(open([root, first], { threadReceipt: '$unknown' })).toBe('gap');
    expect(open([root, first])).toEqual(unread('$first'));
  });
});
