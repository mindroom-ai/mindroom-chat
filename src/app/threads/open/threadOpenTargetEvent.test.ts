import type { MatrixEvent } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  makeEvent,
  makeRoom,
  makeTimeline,
} from '../../timeline/test-utils/RoomTimeline.test.shared';
import { createThreadOpenTargetSession } from './threadOpenTargetEvent';
import { threadMessage } from './test-utils/threadOpenFixtures';

describe('createThreadOpenTargetSession', () => {
  it('loads targeted event context into the thread timeline and queues pending scroll', async () => {
    const root = makeEvent('$root', { isThreadRoot: true });
    const threadTimeline = makeTimeline([]);
    const threadTimelineSet = {
      findEventById: () => undefined,
      getLiveTimeline: () => threadTimeline,
    };
    const thread = {
      id: '$root',
      rootEvent: root,
      getUnfilteredTimelineSet: () => threadTimelineSet,
    };
    const room = makeRoom({ liveEvents: [root], threads: [thread] });
    const pending = vi.fn();
    const notifyEventsChanged = vi.fn();
    const reply = threadMessage(room.roomId, '$reply', 2, { threadId: '$root' });
    let rows: MatrixEvent[] = [];
    const mx = {
      getEventTimeline: vi.fn(async () => {
        rows = [reply];
        return threadTimeline;
      }),
      isUserIgnored: vi.fn(() => false),
    };

    await createThreadOpenTargetSession({
      eventId: '$reply',
      notifyEventsChanged,
      isCurrentThreadOpen: () => true,
      mx: mx as never,
      readRows: () => rows,
      room: room as never,
      targets: { queue: pending, getPending: () => undefined } as never,
      showDetachedTarget: vi.fn(),
      threadId: '$root',
    }).load();

    expect(mx.getEventTimeline).toHaveBeenCalledWith(threadTimelineSet, '$reply');
    expect(notifyEventsChanged).toHaveBeenCalledTimes(1);
    expect(pending).toHaveBeenCalledWith({
      threadId: '$root',
      eventId: '$reply',
      highlight: true,
    });
  });

  it('does not queue target scroll for latest opens or root-event opens', async () => {
    const room = makeRoom();
    const pending = vi.fn();
    const mx = { getEventTimeline: vi.fn() };

    await expect(
      createThreadOpenTargetSession({
        eventId: undefined,
        notifyEventsChanged: vi.fn(),
        isCurrentThreadOpen: () => true,
        mx: mx as never,
        readRows: () => [],
        room: room as never,
        targets: { queue: pending } as never,
        showDetachedTarget: vi.fn(),
        threadId: '$root',
      }).load()
    ).resolves.toBe(false);

    await expect(
      createThreadOpenTargetSession({
        eventId: '$root',
        notifyEventsChanged: vi.fn(),
        isCurrentThreadOpen: () => true,
        mx: mx as never,
        readRows: () => [],
        room: room as never,
        targets: { queue: pending } as never,
        showDetachedTarget: vi.fn(),
        threadId: '$root',
      }).load()
    ).resolves.toBe(false);

    expect(mx.getEventTimeline).not.toHaveBeenCalled();
    expect(pending).not.toHaveBeenCalled();
  });

  it('aborts without queuing scroll when the thread route changes during context load', async () => {
    const root = makeEvent('$root', { isThreadRoot: true });
    const thread = {
      id: '$root',
      rootEvent: root,
      getUnfilteredTimelineSet: () => ({
        getLiveTimeline: () => makeTimeline([]),
      }),
    };
    const room = makeRoom({ liveEvents: [root], threads: [thread] });
    const pending = vi.fn();
    const mx = {
      getEventTimeline: vi.fn(async () => makeTimeline([])),
    };

    await createThreadOpenTargetSession({
      eventId: '$reply',
      notifyEventsChanged: vi.fn(),
      isCurrentThreadOpen: () => false,
      mx: mx as never,
      readRows: () => [],
      room: room as never,
      targets: { queue: pending } as never,
      showDetachedTarget: vi.fn(),
      threadId: '$root',
    }).load();

    expect(pending).not.toHaveBeenCalled();
  });
});
