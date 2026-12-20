import { captureCacheStoreWriteLease } from '../../event-store/cache/db';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RelationType } from 'matrix-js-sdk';
import { makeEvent, makeRoom } from '../../timeline/test-utils/RoomTimeline.test.shared';
import { createThreadOpenSeedSession } from './threadOpenSeedController';
import { saveThreadOpenSeedSnapshot } from '../../event-store/cache/threadOpenSeedCache';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';

vi.mock('../../event-store/cache/eventCacheEditUtils', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../../event-store/cache/eventCacheEditUtils')>();
  return { ...original, hydrateCachedEvents: vi.fn(original.hydrateCachedEvents) };
});

describe('createThreadOpenSeedSession', () => {
  beforeEach(() => {
    vi.mocked(hydrateCachedEvents).mockClear();
  });

  it('applies visible room thread events immediately for targeted opens', () => {
    const root = makeEvent('$root', { isThreadRoot: true, ts: 1 });
    const reply = makeEvent('$reply', { threadRootId: '$root', ts: 2 });
    const edit = makeEvent('$edit', {
      associatedId: '$reply',
      relation: { rel_type: RelationType.Replace, event_id: '$reply' },
      threadRootId: '$root',
      ts: 3,
    });
    const room = makeRoom({ liveEvents: [root, reply, edit] });
    const findRoot = vi.spyOn(room, 'findEventById');
    const supplemental = vi.fn();

    const session = createThreadOpenSeedSession({
      cacheLease: captureCacheStoreWriteLease('test'),
      debugTraceId: 'test',
      threadId: '$root',
      room: room as never,
      roomTimelineSet: room.getUnfilteredTimelineSet() as never,
      setSupplementalThreadEvents: supplemental,
      shouldScrollToLatestOnOpen: false,
    });

    expect(findRoot).toHaveBeenCalledTimes(1);
    session.applyInitialRoomThreadSeed();
    expect(supplemental).toHaveBeenCalledWith('$root', [root, reply]);
    // The edit is hydrated into the room's timeline set with the visible events.
    expect(vi.mocked(hydrateCachedEvents)).toHaveBeenCalledWith(
      expect.objectContaining({
        events: [root, reply, edit],
        timelineSets: [room.getUnfilteredTimelineSet()],
      })
    );
  });

  it.each([false, true])('keeps the captured seed unless the reread is longer (%s)', (longer) => {
    const cached = makeEvent('$cached', { threadRootId: '$root', ts: 2 });
    const late = makeEvent('$late', { threadRootId: '$root', ts: 3 });
    const root = makeEvent('$root', { isThreadRoot: true, ts: 1 });
    const reply = makeEvent('$reply', { threadRootId: '$root', ts: 4 });
    const room = makeRoom({ liveEvents: [root, reply] });
    saveThreadOpenSeedSnapshot(room as never, '$root', [cached] as never);
    const apply = vi.fn();

    const session = createThreadOpenSeedSession({
      cacheLease: captureCacheStoreWriteLease('test'),
      debugTraceId: 'test',
      threadId: '$root',
      room: room as never,
      roomTimelineSet: room.getUnfilteredTimelineSet() as never,
      setSupplementalThreadEvents: apply,
      shouldScrollToLatestOnOpen: true,
    });
    saveThreadOpenSeedSnapshot(room as never, '$root', (longer ? [cached, late] : [late]) as never);

    session.applyUntargetedThreadSeed({ reread: true });
    expect(apply).toHaveBeenNthCalledWith(1, '$root', [root, reply]);
    expect(apply).toHaveBeenNthCalledWith(
      2,
      '$root',
      longer ? [cached, late] : [cached],
      expect.objectContaining({ sessionId: 'test' })
    );
    session.applyUntargetedThreadSeed({ reread: true });
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it('finds a gap where the first open knows of replies its rows leave out, and none on the next open', () => {
    const root = makeEvent('$root', {
      isThreadRoot: true,
      ts: 1,
      unsigned: { 'm.relations': { 'm.thread': { count: 2 } } },
    });
    const middle = makeEvent('$middle', { threadRootId: '$root', ts: 2 });
    const latest = makeEvent('$latest', { threadRootId: '$root', ts: 3 });
    // Sync knows the root and the newest reply, not the one before it.
    const room = makeRoom({ liveEvents: [root, latest] });
    const open = () =>
      createThreadOpenSeedSession({
        cacheLease: captureCacheStoreWriteLease('test'),
        debugTraceId: 'test',
        threadId: '$root',
        room: room as never,
        roomTimelineSet: room.getUnfilteredTimelineSet() as never,
        setSupplementalThreadEvents: vi.fn(),
        shouldScrollToLatestOnOpen: true,
      });

    expect(open().hasGap()).toBe(true);
    // The first open's page stays for the session, so the next open has every reply.
    saveThreadOpenSeedSnapshot(room as never, '$root', [middle, latest] as never);
    expect(open().hasGap()).toBe(false);
  });
});
