import { describe, expect, it, vi } from 'vitest';
import {
  makeEvent,
  makeRoom,
  makeTimeline,
} from '../../timeline/test-utils/RoomTimeline.test.shared';
import { createThreadOpenTargetSession } from './threadOpenTargetEvent';

describe('createThreadOpenTargetSession', () => {
  it('loads targeted event context into the thread timeline and queues pending scroll', async () => {
    const root = makeEvent('$root', { isThreadRoot: true });
    const threadTimeline = makeTimeline([]);
    const threadTimelineSet = {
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
    const mx = {
      getEventTimeline: vi.fn(async () => threadTimeline),
    };

    await createThreadOpenTargetSession({
      eventId: '$reply',
      notifyEventsChanged,
      isCurrentThreadOpen: () => true,
      mx: mx as never,
      room: room as never,
      targets: { queue: pending } as never,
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

  it('queues a root permalink without a second context lookup, but not a latest open', async () => {
    const room = makeRoom();
    const pending = vi.fn();
    const mx = { getEventTimeline: vi.fn() };

    const targetSession = (eventId?: string) =>
      createThreadOpenTargetSession({
        eventId,
        notifyEventsChanged: vi.fn(),
        isCurrentThreadOpen: () => true,
        mx: mx as never,
        room: room as never,
        targets: { queue: pending } as never,
        showDetachedTarget: vi.fn(),
        threadId: '$root',
      });

    await targetSession().load();
    expect(pending).not.toHaveBeenCalled();
    await targetSession('$root').load();
    expect(mx.getEventTimeline).not.toHaveBeenCalled();
    expect(pending).toHaveBeenCalledExactlyOnceWith({
      threadId: '$root',
      eventId: '$root',
      highlight: true,
    });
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
      room: room as never,
      targets: { queue: pending } as never,
      showDetachedTarget: vi.fn(),
      threadId: '$root',
    }).load();

    expect(pending).not.toHaveBeenCalled();
  });
});
