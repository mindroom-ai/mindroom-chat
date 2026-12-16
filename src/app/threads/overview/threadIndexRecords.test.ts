import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  createThreadRecordChanges,
  markThreadRecordChange,
} from '../../event-store/threads/threadRecord';
import {
  buildThreadIndexRecordMaps,
  type BuildThreadIndexRecordMapsOptions,
} from './threadIndexRecords';

const makeEvent = ({
  eventId,
  sender = '@sender:server',
  body = 'body',
  ts = 1000,
}: {
  eventId: string;
  sender?: string;
  body?: string;
  ts?: number;
}): MatrixEvent =>
  ({
    getId: () => eventId,
    getSender: () => sender,
    getContent: () => ({ body, msgtype: 'm.text' }),
    getType: () => 'm.room.message',
    getRelation: () => undefined,
    isRelation: () => false,
    getTs: () => ts,
    replacingEvent: () => undefined,
    getUnsigned: () => undefined,
    isRedacted: () => false,
    isRedaction: () => false,
  }) as unknown as MatrixEvent;

const makeRoom = (rootEvent?: MatrixEvent): Room =>
  ({
    roomId: '!room:server',
    getThread: vi.fn(() => undefined),
    findEventById: vi.fn((eventId: string) =>
      eventId === rootEvent?.getId() ? rootEvent : undefined
    ),
    getUnfilteredTimelineSet: vi.fn(() => ({
      relations: {
        getChildEventsForEvent: () => undefined,
      },
    })),
    getMember: vi.fn(() => undefined),
    currentState: { getStateEvents: vi.fn(() => []) },
  }) as unknown as Room;

const visibleRootData = {
  ids: ['$root'],
  indexMap: new Map([['$root', 42]]),
  eventMap: new Map(),
};

const compactRootData = {
  ids: ['$root'],
  indexMap: new Map([['$root', 7]]),
  eventMap: new Map(),
};

/** Options that give no thread anything but its place and preview. */
const emptyOptions = (room: Room): BuildThreadIndexRecordMapsOptions => ({
  threadId: undefined,
  compactViewRequested: true,
  room,
  visibleThreadRootData: visibleRootData,
  compactThreadRootData: compactRootData,
  summaryMap: new Map(),
  fallbackSummaryMap: new Map(),
  fallbackReplyCountMap: new Map(),
  cachedMetadata: { rows: new Map() },
  fallbackParticipantMap: new Map(),
  threadResolutionMap: new Map(),
  currentUserId: undefined,
  scheduledStatusMap: new Map(),
  changes: createThreadRecordChanges(),
});

describe('buildThreadIndexRecordMaps', () => {
  it('shares one record-building policy for normal and compact room surfaces', () => {
    const rootEvent = makeEvent({ eventId: '$root', body: 'root event body' });
    const records = buildThreadIndexRecordMaps({
      threadId: undefined,
      compactViewRequested: true,
      room: makeRoom(rootEvent),
      visibleThreadRootData: { ...visibleRootData, eventMap: new Map([['$root', rootEvent]]) },
      compactThreadRootData: { ...compactRootData, eventMap: new Map([['$root', rootEvent]]) },
      summaryMap: new Map([
        [
          '$root',
          {
            summaryText: 'AI summary',
            generatedTs: 1000,
            messageCount: 5,
          },
        ],
      ]),
      fallbackSummaryMap: new Map(),
      fallbackReplyCountMap: new Map([['$root', 2]]),
      cachedMetadata: {
        rows: new Map([
          [
            '$root',
            {
              root: {
                eventId: '$root',
                text: 'cached compact preview',
                edit: { eventId: '$edit', ts: 1000 },
              },
              reply: {
                eventId: '$reply',
                text: 'cached latest reply',
                senderId: '@agent:server',
                ts: 2000,
              },
              messageCount: 3,
              activity: 2000,
              coverage: {
                eventCount: 3,
                oldestTs: 1000,
                newestTs: 2000,
                relationSnapshotComplete: true,
                tailLoaded: true,
              },
            },
          ],
        ]),
      },
      fallbackParticipantMap: new Map([['$root', ['@agent:server']]]),
      threadResolutionMap: new Map([
        [
          '$root',
          {
            isResolved: true,
            tags: { bug: {}, resolved: {} },
          },
        ],
      ]),
      currentUserId: '@me:server',
      scheduledStatusMap: new Map([
        [
          '$root',
          {
            scheduledTaskCount: 1,
            nextScheduledTs: 3000,
          },
        ],
      ]),
      changes: createThreadRecordChanges(),
    });

    expect(records.normalThreadRecordMap.get('$root')).toMatchObject({
      absoluteIndex: 42,
      presentation: {
        summaryText: 'AI summary',
        rootPreviewText: 'cached compact preview',
        latestReplyPreviewText: 'cached latest reply',
      },
      status: {
        isResolved: true,
        tags: ['bug'],
        scheduledTaskCount: 1,
      },
      eventBounds: { oldestTs: 1000, newestTs: 2000 },
    });
    expect(records.compactThreadRecordMap.get('$root')).toMatchObject({
      absoluteIndex: 7,
      presentation: {
        rootPreviewText: 'cached compact preview',
        latestReplyPreviewText: 'cached latest reply',
      },
      status: {
        isResolved: true,
        tags: ['bug'],
        scheduledTaskCount: 1,
      },
      eventBounds: { oldestTs: 1000, newestTs: 2000 },
    });
  });

  it('does not build room overview records while inside a thread route', () => {
    const records = buildThreadIndexRecordMaps({
      ...emptyOptions(makeRoom()),
      threadId: '$thread',
    });

    expect(records.normalThreadRecordMap.size).toBe(0);
    expect(records.compactThreadRecordMap.size).toBe(0);
  });

  it('keeps the records of both surfaces from the build before when nothing changed', () => {
    const rootEvent = makeEvent({ eventId: '$root' });
    const options = {
      ...emptyOptions(makeRoom(rootEvent)),
      visibleThreadRootData: { ...visibleRootData, eventMap: new Map([['$root', rootEvent]]) },
      compactThreadRootData: { ...compactRootData, eventMap: new Map([['$root', rootEvent]]) },
      currentUserId: '@me:server',
    };
    const first = buildThreadIndexRecordMaps(options);

    const second = buildThreadIndexRecordMaps({ ...options, previous: first });

    expect(second.normalThreadRecordMap.get('$root')).toBe(
      first.normalThreadRecordMap.get('$root')
    );
    expect(second.compactThreadRecordMap.get('$root')).toBe(
      first.compactThreadRecordMap.get('$root')
    );
    expect(second.compactThreadRecordMap.get('$root')).not.toBe(
      second.normalThreadRecordMap.get('$root')
    );
  });
});

// One build gives two maps. A thread both list with the same values has one record built, which
// the Compact map takes with its own place; every other record is built on its own. Either way
// each map holds what a build of that map alone gives.
describe('the Compact records of a build that also builds the normal ones', () => {
  const events = new Map(
    ['$a', '$b', '$c', '$d'].map(
      (id) => [id, makeEvent({ eventId: id, body: `preview of ${id}` })] as const
    )
  );
  /** The normal map lists A, B, C; the Compact one C, A, B and D, each at another place. */
  const bothLists = (): BuildThreadIndexRecordMapsOptions => ({
    ...emptyOptions(makeRoom()),
    visibleThreadRootData: {
      ids: ['$a', '$b', '$c'],
      indexMap: new Map([
        ['$a', 10],
        ['$b', 11],
        ['$c', 12],
      ]),
      eventMap: events,
    },
    compactThreadRootData: {
      ids: ['$c', '$a', '$b', '$d'],
      indexMap: new Map([
        ['$c', 3],
        ['$a', 1],
        ['$b', 2],
        ['$d', 0],
      ]),
      eventMap: events,
    },
    fallbackReplyCountMap: new Map([
      ['$a', 2],
      ['$b', 5],
    ]),
    currentUserId: '@me:server',
  });
  /** Each map as a build of that map alone gives it: nothing of the other to take. */
  const builtAlone = (options: BuildThreadIndexRecordMapsOptions) => ({
    normal: buildThreadIndexRecordMaps({
      ...options,
      compactViewRequested: false,
      previous: undefined,
      changes: createThreadRecordChanges(),
    }).normalThreadRecordMap,
    compact: buildThreadIndexRecordMaps({
      ...options,
      visibleThreadRootData: { ...options.visibleThreadRootData, ids: [] },
      previous: undefined,
      changes: createThreadRecordChanges(),
    }).compactThreadRecordMap,
  });
  /** Both maps hold, in order, what `builtAlone` holds. */
  const expectAsBuiltAlone = (
    options: BuildThreadIndexRecordMapsOptions,
    built = buildThreadIndexRecordMaps(options)
  ) => {
    const alone = builtAlone(options);
    expect([...built.normalThreadRecordMap]).toEqual([...alone.normal]);
    expect([...built.compactThreadRecordMap]).toEqual([...alone.compact]);
    expect([...built.normalThreadRecordMap.keys()]).toEqual(options.visibleThreadRootData.ids);
    expect([...built.compactThreadRecordMap.keys()]).toEqual(options.compactThreadRootData.ids);
    return built;
  };
  /** Whether the Compact map took the normal map's record of `id`: a build makes its own parts. */
  const taken = (built: ReturnType<typeof buildThreadIndexRecordMaps>, id: string) =>
    built.compactThreadRecordMap.get(id)?.presentation ===
    built.normalThreadRecordMap.get(id)?.presentation;

  it('takes the record of a thread both maps list with the same values, at its own place', () => {
    const options = bothLists();
    const built = expectAsBuiltAlone(options);

    expect(['$a', '$b', '$c', '$d'].map((id) => taken(built, id))).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(built.normalThreadRecordMap.get('$a')?.absoluteIndex).toBe(10);
    expect(built.compactThreadRecordMap.get('$a')?.absoluteIndex).toBe(1);
    expect(built.compactThreadRecordMap.get('$a')).not.toBe(built.normalThreadRecordMap.get('$a'));
    // Two builds on their own share nothing.
    const alone = builtAlone(options);
    expect(alone.compact.get('$a')?.presentation).not.toBe(alone.normal.get('$a')?.presentation);
  });

  it('holds one record for a thread with the same values at the same place', () => {
    const options = bothLists();
    const built = expectAsBuiltAlone({
      ...options,
      compactThreadRootData: {
        ...options.compactThreadRootData,
        indexMap: new Map([...options.compactThreadRootData.indexMap, ['$a', 10]]),
      },
    });

    expect(built.compactThreadRecordMap.get('$a')).toBe(built.normalThreadRecordMap.get('$a'));
    expect(built.compactThreadRecordMap.get('$b')).not.toBe(built.normalThreadRecordMap.get('$b'));
  });

  it('builds the record of a thread given another value in Compact, or listed only there', () => {
    const options = bothLists();
    const built = expectAsBuiltAlone({
      ...options,
      // A's preview differs, B's root is another event, and D is not in the normal map.
      compactThreadRootData: {
        ...options.compactThreadRootData,
        eventMap: new Map([
          ...events,
          ['$a', makeEvent({ eventId: '$a', body: 'cached preview of $a' })],
          ['$b', makeEvent({ eventId: '$b' })],
        ]),
      },
    });

    expect(['$a', '$b', '$c', '$d'].map((id) => taken(built, id))).toEqual([
      false,
      false,
      true,
      false,
    ]);
    expect(built.normalThreadRecordMap.get('$a')?.presentation.rootPreviewText).toBe(
      'preview of $a'
    );
    expect(built.compactThreadRecordMap.get('$a')?.presentation.rootPreviewText).toBe(
      'cached preview of $a'
    );
    expect(built.normalThreadRecordMap.size).toBe(3);
    expect(built.compactThreadRecordMap.size).toBe(4);
  });

  it('takes only records freshly built in the same pass, never older records kept by normal', () => {
    // A and B's roots can be redacted in place, as a redaction that no listener marks leaves them.
    let redactedA = false;
    let redactedB = false;
    const makeMutableRoot = (eventId: string, isRedacted: () => boolean) =>
      ({
        ...makeEvent({ eventId }),
        getContent: () => (isRedacted() ? {} : { body: 'body', msgtype: 'm.text' }),
        getUnsigned: () => (isRedacted() ? { redacted_because: {} } : undefined),
        isRedacted,
      }) as unknown as MatrixEvent;
    const rootOfA = makeMutableRoot('$a', () => redactedA);
    const rootOfB = makeMutableRoot('$b', () => redactedB);
    const withRoots = new Map([...events, ['$a', rootOfA], ['$b', rootOfB]]);
    const lists = bothLists();
    const options = {
      ...lists,
      visibleThreadRootData: { ...lists.visibleThreadRootData, eventMap: withRoots },
      compactThreadRootData: {
        ...lists.compactThreadRootData,
        eventMap: new Map([
          ...withRoots,
          ['$b', makeEvent({ eventId: '$b', body: 'cached preview of $b' })],
        ]),
      },
    };
    const first = expectAsBuiltAlone(options);
    expect(['$a', '$b', '$c'].map((id) => taken(first, id))).toEqual([true, false, true]);

    // A change of A alone: each map keeps its own records of the other threads, and A is rebuilt
    // once in normal and shared into Compact within this same pass.
    markThreadRecordChange(options.changes, '$a');
    const second = expectAsBuiltAlone(
      options,
      buildThreadIndexRecordMaps({ ...options, previous: first })
    );
    ['$b', '$c', '$d'].forEach((id) => {
      expect(second.normalThreadRecordMap.get(id)).toBe(first.normalThreadRecordMap.get(id));
      expect(second.compactThreadRecordMap.get(id)).toBe(first.compactThreadRecordMap.get(id));
    });
    expect(second.normalThreadRecordMap.get('$a')).not.toBe(first.normalThreadRecordMap.get('$a'));
    expect(taken(second, '$a')).toBe(true);

    // B's root is redacted with no mark, and Compact's preview of B becomes the normal one. The
    // normal map keeps its record of B from `first`; the Compact map must not take that older
    // record and instead builds B fresh from the room as it is now.
    redactedB = true;
    const later = {
      ...options,
      compactThreadRootData: { ...lists.compactThreadRootData, eventMap: withRoots },
    };
    const third = buildThreadIndexRecordMaps({ ...later, previous: second });
    const keptB = third.normalThreadRecordMap.get('$b');
    expect(keptB).toBe(first.normalThreadRecordMap.get('$b'));
    expect(keptB?.status.isUnread).toBe(true);
    expect(third.compactThreadRecordMap.get('$b')?.status.isUnread).toBe(false);
    expect([...third.compactThreadRecordMap]).toEqual([...builtAlone(later).compact]);
    expect(taken(third, '$b')).toBe(false);
    ['$a', '$c', '$d'].forEach((id) =>
      expect(third.compactThreadRecordMap.get(id)).toBe(second.compactThreadRecordMap.get(id))
    );

    // Even for A — whose normal record was built at the current `changes.count` in `second` —
    // a later pass with no new mark must not let Compact take `second`'s kept normal record.
    redactedA = true;
    const compactOnlyA = {
      ...later,
      compactThreadRootData: {
        ...lists.compactThreadRootData,
        eventMap: new Map([
          ...withRoots,
          ['$a', makeEvent({ eventId: '$a', body: 'cached preview of $a' })],
        ]),
      },
    };
    const fourth = buildThreadIndexRecordMaps({ ...compactOnlyA, previous: third });
    const fifth = buildThreadIndexRecordMaps({ ...later, previous: fourth });
    expect(fifth.normalThreadRecordMap.get('$a')).toBe(second.normalThreadRecordMap.get('$a'));
    expect(fifth.normalThreadRecordMap.get('$a')?.status.isUnread).toBe(true);
    expect(fifth.compactThreadRecordMap.get('$a')?.status.isUnread).toBe(false);
    expect(taken(fifth, '$a')).toBe(false);
  });

  it('builds every shared thread once on a room-wide invalidation instead of doubling the work', () => {
    const options = bothLists();
    const first = expectAsBuiltAlone(options);

    markThreadRecordChange(options.changes);
    const second = expectAsBuiltAlone(
      options,
      buildThreadIndexRecordMaps({ ...options, previous: first })
    );

    expect(['$a', '$b', '$c', '$d'].map((id) => taken(second, id))).toEqual([
      true,
      true,
      true,
      false,
    ]);
    ['$a', '$b', '$c', '$d'].forEach((id) => {
      expect(second.compactThreadRecordMap.get(id)).not.toBe(first.compactThreadRecordMap.get(id));
    });
  });
});
