import { describe, expect, it, vi } from 'vitest';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { event, reply, setup } from '../../timeline/test-utils/matrixSdkContextTimelineFixture';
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
      isTimelineInLiveChain: () => true,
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
      targets: { queue: pending },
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

  it('leaves root permalinks and latest opens to the viewport lifecycle', async () => {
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
        targets: { queue: pending },
        showDetachedTarget: vi.fn(),
        threadId: '$root',
      });

    await targetSession().load();
    await targetSession('$root').load();
    expect(mx.getEventTimeline).not.toHaveBeenCalled();
    expect(pending).not.toHaveBeenCalled();
  });

  it('projects an indexed reply retained outside the live chain after limited sync', async () => {
    const { mx, room, sync } = await setup();
    room.updateMyMembership('join');
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({ start: 'back', end: 'end', chunk: [] });
    const threadId = '$old1';
    const eventId = '$target';
    const root = room.findEventById(threadId)!;
    const anchor = reply(eventId, 3);
    const thread = room.createThread(threadId, root, [anchor], false);
    const timelineSet = thread.getUnfilteredTimelineSet();
    const oldLive = timelineSet.getLiveTimeline();
    const index = threadLinkIndex(mx);
    index.record(root);
    index.record(anchor);

    await sync([event('$afterGap', 8)], { limited: true });
    await thread.flushPendingTimelineReset();
    expect(timelineSet.getTimelineForEvent(eventId)).toBe(oldLive);
    expect(timelineSet.isTimelineInLiveChain(oldLive)).toBe(false);
    expect(timelineSet.isDetachedContextTimeline(oldLive)).toBe(false);
    expect(index.locate(room.roomId, eventId, threadId)).toBeDefined();

    const showDetachedTarget = vi.fn();
    await createThreadOpenTargetSession({
      eventId,
      threadId,
      room,
      mx,
      isCurrentThreadOpen: () => true,
      notifyEventsChanged: vi.fn(),
      showDetachedTarget,
      targets: { queue: vi.fn() },
    }).load();

    expect(showDetachedTarget).toHaveBeenCalledExactlyOnceWith(
      anchor,
      expect.objectContaining({ event: anchor })
    );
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
      targets: { queue: pending },
      showDetachedTarget: vi.fn(),
      threadId: '$root',
    }).load();

    expect(pending).not.toHaveBeenCalled();
  });
});
