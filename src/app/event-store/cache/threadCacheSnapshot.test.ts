import {
  EventStatus,
  THREAD_RELATION_TYPE,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import {
  getAuthoritativeCachedThreadReplyCount,
  getRoomDerivedThreadSnapshotState,
  isCompleteCachedThreadSnapshot,
  mergeThreadBackfillEvents,
} from './threadCacheSnapshot';
import {
  makeEvent as makeMockEvent,
  makeRoom as makeMockRoom,
} from '../../timeline/test-utils/RoomTimeline.test.shared';

// The shared helpers build partial mocks; type them once as the SDK objects they stand in for.
const makeEvent = makeMockEvent as unknown as (
  ...args: Parameters<typeof makeMockEvent>
) => MatrixEvent;
const makeRoom = makeMockRoom as unknown as () => Room;

describe('threadCacheSnapshot', () => {
  it('marks room-derived snapshots complete only when the room covers start, tail, and known replies', () => {
    const room = makeRoom();
    const rootEvent = makeEvent('$root', {
      isThreadRoot: true,
      unsigned: { 'm.relations': { 'm.thread': { count: 2 } } },
    });
    const replies = [
      makeEvent('$reply-1', { threadRootId: '$root', ts: 200 }),
      makeEvent('$reply-2', { threadRootId: '$root', ts: 300 }),
    ];

    expect(
      getRoomDerivedThreadSnapshotState({
        room,
        threadId: '$root',
        rootEvent,
        threadEvents: replies,
        roomStartKnown: true,
        roomTailLoaded: true,
      })
    ).toMatchObject({
      beforeTokenForEarliest: null,
      expectedReplyCount: 2,
      loadedReplyCount: 2,
      snapshotComplete: true,
      tailLoaded: true,
    });
  });

  it('does not treat a sparse cached thread snapshot as complete', () => {
    const room = makeRoom();
    const rootEvent = makeEvent('$root', {
      isThreadRoot: true,
      unsigned: { 'm.relations': { 'm.thread': { count: 2 } } },
    });
    const cachedEvents = [makeEvent('$reply-1', { threadRootId: '$root', ts: 200 })];

    expect(
      isCompleteCachedThreadSnapshot({
        room,
        threadId: '$root',
        rootEvent,
        cachedEvents,
        beforeToken: null,
        hasMoreBefore: false,
        snapshotComplete: true,
        tailLoaded: true,
      })
    ).toBe(false);
  });

  it('prefers live root counts over cached and persisted expected counts', () => {
    expect(
      getAuthoritativeCachedThreadReplyCount({
        rootEvent: makeEvent('$root', {
          isThreadRoot: true,
          unsigned: { 'm.relations': { 'm.thread': { count: 5 } } },
        }),
        cachedRootEvent: makeEvent('$root', {
          isThreadRoot: true,
          unsigned: { 'm.relations': { 'm.thread': { count: 2 } } },
        }),
        expectedReplyCount: 1,
      })
    ).toBe(5);
  });

  it('merges backfill events by id and cache order', () => {
    const existing = [makeEvent('$b', { ts: 200 }), makeEvent('$a', { ts: 100 })];
    const incoming = [
      makeEvent('$b', { ts: 300, content: { body: 'newer duplicate' } }),
      makeEvent('$c', { ts: 150 }),
    ];

    expect(mergeThreadBackfillEvents(existing, incoming).map((event) => event.getId())).toEqual([
      '$a',
      '$c',
      '$b',
    ]);
  });

  it('does not promote a count-less incomplete cached tail when SDK thread.length is 0', () => {
    const rootEvent = makeEvent('$root', { isThreadRoot: true });
    const cachedEvents = Array.from({ length: 30 }, (_, index) =>
      makeEvent(`$reply-${index + 1}`, { threadRootId: '$root', ts: 200 + index })
    );
    const room = {
      ...makeRoom(),
      getThread: (threadId: string) =>
        threadId === '$root' ? ({ id: '$root', length: 0, events: [] } as unknown as Thread) : null,
    } as unknown as Room;

    expect(
      isCompleteCachedThreadSnapshot({
        room,
        threadId: '$root',
        rootEvent,
        cachedEvents,
        beforeToken: undefined,
        hasMoreBefore: false,
        expectedReplyCount: undefined,
        snapshotComplete: false,
        tailLoaded: true,
      })
    ).toBe(false);
  });

  it('ignores failed/unsent local echoes that inflate SDK thread.length when validating a complete cache', () => {
    const rootEvent = makeEvent('$root', {
      isThreadRoot: true,
      unsigned: { 'm.relations': { 'm.thread': { count: 2 } } },
    });
    const r1 = makeEvent('$reply-1', { threadRootId: '$root', ts: 200 });
    const r2 = makeEvent('$reply-2', { threadRootId: '$root', ts: 300 });
    const failedLocal = Object.assign(
      makeEvent('~local-failed', { threadRootId: '$root', ts: 400 }),
      {
        status: EventStatus.NOT_SENT,
        isRelation: (relType?: string) => relType === THREAD_RELATION_TYPE.name,
        isRedacted: () => false,
      }
    );
    const room = {
      ...makeRoom(),
      getThread: (threadId: string) =>
        threadId === '$root'
          ? ({
              id: '$root',
              length: 3,
              events: [rootEvent, r1, r2, failedLocal],
            } as unknown as Thread)
          : null,
    } as unknown as Room;

    expect(
      isCompleteCachedThreadSnapshot({
        room,
        threadId: '$root',
        rootEvent,
        cachedEvents: [rootEvent, r1, r2],
        beforeToken: null,
        hasMoreBefore: false,
        expectedReplyCount: 2,
        snapshotComplete: true,
        tailLoaded: true,
      })
    ).toBe(true);
  });

  it('rejects stale caches against live SDK confirmed reply counts by default and allows opting out', () => {
    const rootEvent = makeEvent('$root', { isThreadRoot: true });
    const threadRelation = { rel_type: THREAD_RELATION_TYPE.name, event_id: '$root' };
    const r1 = makeEvent('$reply-1', { threadRootId: '$root', ts: 200, relation: threadRelation });
    const r2 = makeEvent('$reply-2', { threadRootId: '$root', ts: 300, relation: threadRelation });
    const r3 = makeEvent('$reply-3', { threadRootId: '$root', ts: 400, relation: threadRelation });
    const room = {
      ...makeRoom(),
      getThread: (threadId: string) =>
        threadId === '$root'
          ? ({
              id: '$root',
              length: 3,
              events: [rootEvent, r1, r2, r3],
            } as unknown as Thread)
          : null,
    } as unknown as Room;

    const baseArgs = {
      room,
      threadId: '$root',
      rootEvent,
      cachedEvents: [rootEvent, r1, r2],
      beforeToken: null,
      hasMoreBefore: false,
      expectedReplyCount: 2,
      snapshotComplete: true,
      tailLoaded: true,
    };

    expect(isCompleteCachedThreadSnapshot(baseArgs)).toBe(false);
    expect(
      isCompleteCachedThreadSnapshot({
        ...baseArgs,
        checkLiveSdkReplyCount: false,
      })
    ).toBe(true);
  });
});
