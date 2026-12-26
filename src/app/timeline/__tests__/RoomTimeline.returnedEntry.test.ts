import React from 'react';
import { act } from 'react-test-renderer';
import { NavigationType, UNSAFE_LocationContext } from 'react-router-dom';
import { withPendingThreadOriginState } from '../../routes/roomNavigateState';
import { describe, expect, it, vi } from 'vitest';
import {
  create,
  createControlledRoomTimelineHarness,
  flushAsyncWork,
  getRenderedEventIds,
  makeEvent,
  makeRoom,
  makeTimeline,
  matrixClientMock,
  navigatePathMock,
  navigateRoomThreadMock,
  roomThreadListThreadsMock,
} from '../test-utils/RoomTimeline.test.shared';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import type { OpenRoomEventHandler } from '../roomEventOpenController';
import { InRoomEventRouteContext } from '../inRoomEventRoute';

// Captures the timeline's own "open this event" handler, as a tapped quote invokes it.
const opener = vi.hoisted(() => ({ open: undefined as OpenRoomEventHandler | undefined }));
vi.mock('../roomEventOpenController', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../roomEventOpenController')>();
  return {
    ...actual,
    useRoomEventOpenController: (
      options: Parameters<typeof actual.useRoomEventOpenController>[0]
    ) => {
      const result = actual.useRoomEventOpenController(options);
      opener.open = result.handleOpenEvent;
      return result;
    },
  };
});

importBeforeTests(() => import('../RoomTimeline'));

const ROOT = '$thread-root';
const REPLY = '$reply';
const EDIT = '$edit';
const inThread = { content: { 'm.relates_to': { rel_type: 'm.thread', event_id: ROOT } } };
const replaces = { content: { 'm.relates_to': { rel_type: 'm.replace', event_id: REPLY } } };
const toThread = (eventId?: string, fromRoute = true) => [
  '!room:example.org',
  ROOT,
  eventId,
  { replace: true, ...(fromRoute && { resolvingRoomEventRoute: true }) },
];

/** A room mounted once: `show` moves it to another route. */
const mountRoom = async (
  events: ReturnType<typeof makeEvent>[] = [],
  {
    viewMode = 'compact',
    preloadThread = true,
  }: { viewMode?: 'compact' | 'classic'; preloadThread?: boolean } = {}
) => {
  const { RoomTimeline } = await import('../RoomTimeline');
  const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
  const threadRoot = makeEvent(ROOT, { isThreadRoot: true });
  const room = makeRoom({ liveEvents: preloadThread ? [threadRoot, ...events] : events });
  if (preloadThread) {
    roomThreadListThreadsMock.push({ id: ROOT, rootEvent: threadRoot, length: 2 } as never);
  }
  let renderer: ReturnType<typeof create> | undefined;
  const publishInRoomEvent = vi.fn();
  const show = async (
    eventId: string | undefined,
    {
      entryReturned = false,
      pending = false,
      threadId,
    }: { entryReturned?: boolean; pending?: boolean; threadId?: string } = {}
  ) => {
    const pathname = `/home/${room.roomId}/${eventId ?? ''}`;
    const search = threadId ? `?threadId=${encodeURIComponent(threadId)}` : '';
    const state =
      pending && eventId
        ? withPendingThreadOriginState(
            { source: 'mention' },
            {
              roomId: room.roomId,
              eventId,
              exitPath: '/threads/',
            }
          )
        : null;
    const route = React.createElement(
      UNSAFE_LocationContext.Provider,
      {
        value: {
          navigationType: NavigationType.Replace,
          location: { pathname, search, hash: '', key: 'entry', state },
        },
      },
      // The phone keeps the Compact room mounted when a thread fills the screen.
      // eslint-disable-next-line react/no-children-prop -- Activity requires children in its props type.
      React.createElement(React.Activity, {
        mode: threadId ? 'hidden' : 'visible',
        children: React.createElement(Harness, {
          room,
          eventId,
          initialViewMode: viewMode,
          extraProps: { entryReturned },
        }),
      })
    );
    const element = React.createElement(
      InRoomEventRouteContext,
      { value: publishInRoomEvent },
      route
    );
    await act(async () => {
      if (renderer) renderer.update(element);
      else renderer = create(element);
      await flushAsyncWork();
    });
  };
  return {
    room,
    show,
    publishInRoomEvent,
    renderedEventIds: () => (renderer ? getRenderedEventIds(renderer) : []),
  };
};

/** A promise the test settles. */
const held = <T>() => {
  let settle: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
};
const settled = async (settle: () => void) => {
  await act(async () => {
    settle();
    await flushAsyncWork();
  });
};

describe('RoomTimeline at the address the app’s Back returned to', () => {
  it('stays the room, and opens the thread for a link followed to the same address', async () => {
    const { show } = await mountRoom();

    await show(ROOT, { entryReturned: true });
    expect(navigateRoomThreadMock).not.toHaveBeenCalled();

    // A tapped push or a link to the same event: the same address, not marked as a return.
    await show(ROOT);
    expect(navigateRoomThreadMock).toHaveBeenCalledWith(...toThread());

    // A step back to the returned entry shows the room again.
    navigateRoomThreadMock.mockClear();
    await show(ROOT, { entryReturned: true });
    expect(navigateRoomThreadMock).not.toHaveBeenCalled();
  });

  it('stays the room after the thread of a reply whose first lookup failed was opened', async () => {
    const reply = makeEvent(REPLY, { threadRootId: ROOT });
    const lookup = held<unknown>();
    matrixClientMock.fetchRoomEvent.mockReturnValueOnce(lookup.promise);
    const { room, show } = await mountRoom();
    const findLoaded = room.findEventById;
    let replyLoaded = false;
    room.findEventById = (eventId: string) =>
      eventId === REPLY && replyLoaded ? reply : findLoaded(eventId);

    // The link's own visit: the server does not say which thread the reply is in.
    await show(REPLY);
    await settled(() => lookup.settle({}));
    expect(navigateRoomThreadMock).not.toHaveBeenCalled();

    // The thread opened from its card loads the reply; Back puts the link's address in its place.
    await show(undefined, { threadId: ROOT });
    replyLoaded = true;
    await show(REPLY, { entryReturned: true });
    expect(navigateRoomThreadMock).not.toHaveBeenCalled();
  });

  it('asks the server nothing about the thread, and stays the room once the event loads', async () => {
    const context = held<ReturnType<typeof makeTimeline>>();
    matrixClientMock.getEventTimeline.mockReturnValue(context.promise);
    const { show } = await mountRoom();

    await show(REPLY, { entryReturned: true });
    expect(matrixClientMock.fetchRoomEvent).not.toHaveBeenCalled();
    await settled(() => context.settle(makeTimeline([makeEvent(REPLY, { threadRootId: ROOT })])));
    expect(navigateRoomThreadMock).not.toHaveBeenCalled();
  });

  it('leads into the thread of an event opened there by hand, once that event loads', async () => {
    const context = held<ReturnType<typeof makeTimeline>>();
    const { show } = await mountRoom();
    await show(ROOT, { entryReturned: true });
    matrixClientMock.getEventTimeline.mockReturnValue(context.promise);

    await act(async () => {
      void opener.open?.(REPLY);
      await flushAsyncWork();
    });
    await settled(() => context.settle(makeTimeline([makeEvent(REPLY, { threadRootId: ROOT })])));

    expect(navigateRoomThreadMock).toHaveBeenCalledWith(...toThread(REPLY, false));
  });

  it.each(['success', 'failure'])(
    'keeps the live Classic rows after backing out of a permalink before a late %s',
    async (result) => {
      const context = held<void>();
      matrixClientMock.getEventTimeline.mockReturnValueOnce(
        context.promise.then(() => {
          if (result === 'failure') throw new Error('Event context unavailable');
          return makeTimeline([makeEvent(REPLY)]);
        })
      );
      const live = makeEvent('$live');
      const { room, show, renderedEventIds } = await mountRoom([live], { viewMode: 'classic' });
      await show(undefined);
      const liveEventIds = renderedEventIds();
      expect(liveEventIds).toContain(live.getId());

      await show(REPLY);
      expect(matrixClientMock.getEventTimeline).toHaveBeenCalledExactlyOnceWith(
        room.getUnfilteredTimelineSet(),
        REPLY
      );
      await show(undefined);
      await settled(() => context.settle());

      expect(renderedEventIds()).toEqual(liveEventIds);
    }
  );
});

describe('RoomTimeline at the address of an edit of a thread reply', () => {
  it('opens the thread at the reply, from the server’s copies of the edit and the reply', async () => {
    const edit = held<unknown>();
    const reply = held<unknown>();
    matrixClientMock.fetchRoomEvent.mockImplementation((_roomId: string, eventId: string) =>
      eventId === EDIT ? edit.promise : reply.promise
    );
    const { room, show } = await mountRoom();

    await show(EDIT);
    expect(matrixClientMock.fetchRoomEvent.mock.calls).toEqual([[room.roomId, EDIT]]);
    await settled(() => edit.settle(replaces));
    expect(matrixClientMock.fetchRoomEvent.mock.calls).toEqual([
      [room.roomId, EDIT],
      [room.roomId, REPLY],
    ]);
    expect(navigateRoomThreadMock).not.toHaveBeenCalled();
    await settled(() => reply.settle(inThread));

    expect(navigateRoomThreadMock).toHaveBeenCalledWith(...toThread(REPLY));
    expect(matrixClientMock.getEventTimeline).not.toHaveBeenCalled();
  });

  it('opens the thread when the edit is loaded without the reply it replaces', async () => {
    matrixClientMock.fetchRoomEvent.mockImplementation(async (_roomId: string, eventId: string) =>
      eventId === EDIT ? replaces : inThread
    );
    const { room, show } = await mountRoom([
      makeEvent(EDIT, { relation: { rel_type: 'm.replace', event_id: REPLY } }),
    ]);

    await show(EDIT);

    // The room's copy of the edit names the reply: only the reply is asked for.
    expect(matrixClientMock.fetchRoomEvent.mock.calls).toEqual([[room.roomId, REPLY]]);
    expect(navigateRoomThreadMock).toHaveBeenCalledWith(...toThread(REPLY));
  });

  it('shows the room without asking the server when it holds the edit and a room message it replaces', async () => {
    const { show } = await mountRoom([
      makeEvent(REPLY),
      makeEvent(EDIT, { relation: { rel_type: 'm.replace', event_id: REPLY } }),
    ]);

    await show(EDIT);

    expect(matrixClientMock.fetchRoomEvent).not.toHaveBeenCalled();
    expect(navigateRoomThreadMock).not.toHaveBeenCalled();
    expect(matrixClientMock.getEventTimeline).toHaveBeenCalledWith(expect.anything(), EDIT);
  });

  it('shows the room when the event the edit replaces is in no thread', async () => {
    matrixClientMock.fetchRoomEvent.mockImplementation(async (_roomId: string, eventId: string) =>
      eventId === EDIT ? replaces : {}
    );
    const { show } = await mountRoom();

    await show(EDIT);

    expect(navigateRoomThreadMock).not.toHaveBeenCalled();
    expect(matrixClientMock.getEventTimeline).toHaveBeenCalledWith(expect.anything(), EDIT);
  });
});

describe('RoomTimeline resolving an event link from a parked overview', () => {
  const promotion = (eventId?: string) => [
    '!room:example.org',
    ROOT,
    eventId,
    { replace: true, resolvingRoomEventRoute: true, preserveOverviewOrigin: true },
  ];
  const cleared = (eventId: string) => [
    `/home/!room:example.org/${eventId}`,
    { replace: true, state: { source: 'mention' } },
  ];

  it('promotes the same event link again after parking the Compact room in Activity', async () => {
    const { show } = await mountRoom();
    await show(ROOT, { pending: true });
    expect(navigateRoomThreadMock).toHaveBeenCalledExactlyOnceWith(...promotion());

    // The first promotion replaces the address while the room's effects are disconnected.
    await show(undefined, { threadId: ROOT });
    await show(ROOT, { pending: true });

    expect(navigateRoomThreadMock.mock.calls).toEqual([promotion(), promotion()]);
    expect(navigatePathMock).not.toHaveBeenCalled();
  });

  it('promotes a historical first root in Compact without clearing the origin', async () => {
    const context = held<ReturnType<typeof makeTimeline>>();
    matrixClientMock.getEventTimeline.mockReturnValueOnce(context.promise);
    const { room, show } = await mountRoom([makeEvent('$live')], { preloadThread: false });
    await show(ROOT, { pending: true });
    expect(matrixClientMock.getEventTimeline).toHaveBeenCalledExactlyOnceWith(
      room.getUnfilteredTimelineSet(),
      ROOT
    );
    expect(navigatePathMock).not.toHaveBeenCalled();
    expect(navigateRoomThreadMock).not.toHaveBeenCalled();

    await settled(() => context.settle(makeTimeline([makeEvent(ROOT, { isThreadRoot: true })])));

    expect(navigatePathMock).not.toHaveBeenCalled();
    expect(navigateRoomThreadMock).toHaveBeenCalledExactlyOnceWith(...promotion());
  });

  it.each([REPLY, EDIT])(
    'promotes a server-resolved %s at the reply permalink',
    async (eventId) => {
      matrixClientMock.fetchRoomEvent.mockImplementation(async (_roomId: string, target: string) =>
        target === EDIT ? replaces : inThread
      );
      const { show } = await mountRoom();
      await show(eventId, { pending: true });
      expect(navigateRoomThreadMock).toHaveBeenCalledExactlyOnceWith(...promotion(REPLY));
      expect(navigatePathMock).not.toHaveBeenCalled();
    }
  );

  it.each(['redirect', 'plain', 'missing', 'stale'] as const)(
    'keeps the origin until the event context settles: %s',
    async (result) => {
      const context = held<ReturnType<typeof makeTimeline> | undefined>();
      matrixClientMock.getEventTimeline.mockReturnValue(context.promise);
      const { room, show, publishInRoomEvent } = await mountRoom();
      await show(REPLY, { pending: true });
      expect(navigatePathMock).not.toHaveBeenCalled();
      expect(publishInRoomEvent).not.toHaveBeenCalled();
      if (result === 'stale') await show(undefined);
      const timeline =
        result === 'missing'
          ? undefined
          : makeTimeline([
              makeEvent(
                REPLY,
                result === 'redirect' || result === 'stale' ? { threadRootId: ROOT } : {}
              ),
            ]);
      await settled(() => context.settle(timeline));
      if (result === 'redirect')
        expect(navigateRoomThreadMock).toHaveBeenCalledExactlyOnceWith(...promotion(REPLY));
      else expect(navigateRoomThreadMock).not.toHaveBeenCalled();
      if (result === 'plain' || result === 'missing') {
        expect(navigatePathMock).toHaveBeenCalledExactlyOnceWith(...cleared(REPLY));
        expect(publishInRoomEvent).toHaveBeenCalledExactlyOnceWith({
          roomId: room.roomId,
          eventId: REPLY,
        });
      } else {
        expect(navigatePathMock).not.toHaveBeenCalled();
        expect(publishInRoomEvent).not.toHaveBeenCalledWith(
          expect.objectContaining({ eventId: REPLY })
        );
      }
    }
  );

  it('clears the origin on an entry marked as a return to the room', async () => {
    const { show } = await mountRoom();
    await show(ROOT, { entryReturned: true, pending: true });
    expect(navigatePathMock).toHaveBeenCalledExactlyOnceWith(...cleared(ROOT));
    expect(navigateRoomThreadMock).not.toHaveBeenCalled();
  });

  it('clears the origin in Classic instead of redirecting a reply', async () => {
    const reply = makeEvent(REPLY, { threadRootId: ROOT });
    const { show } = await mountRoom([reply], { viewMode: 'classic' });
    await show(REPLY, { pending: true });
    expect(navigatePathMock).toHaveBeenCalledExactlyOnceWith(...cleared(REPLY));
    expect(navigateRoomThreadMock).not.toHaveBeenCalled();
  });
});
