// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { ClientEvent, createClient, MatrixEvent, Room, RoomEvent, SyncState } from 'matrix-js-sdk';
import { createElement, useRef, useState, type SetStateAction } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearRoomCachedContent,
  loadCachedRoomEvent as readSavedEvent,
  saveRoomEventsToCache,
} from '../event-store/cache/db';
import { loadCachedRoomEvent } from '../event-store/cache/eventRepository';
import { createSyncEngine } from '../event-store/engine/syncEngine';
import { getRenderableEventEntries } from '../event-store/timeline/roomTimelineEvents';
import { getEmptyTimeline, type Timeline } from '../event-store/timeline/timelinePagination';
import { receiptReadTs } from '../matrix/receiptReadTs';
import { createSessionId } from '../matrix/session/sessions';
import { useRoomEventOpenController } from './roomEventOpenController';
import { useRoomLiveRenderController } from './roomLiveRenderController';
import { useRoomTimelineResetRelink } from './roomTimelineResetRelink';

vi.mock(import('../event-store/cache/eventRepository'), async (importOriginal) => ({
  ...(await importOriginal()),
  loadCachedRoomEvent: vi.fn(),
}));

const roomId = '!room:example.org';
const eventId = '$old';
const sessionId = 'cached-room-permalink';
const raw = {
  event_id: eventId,
  room_id: roomId,
  sender: '@writer:example.org',
  origin_server_ts: 1,
  type: 'm.room.message',
  content: { msgtype: 'm.text', body: 'An older saved message.' },
};
const filters = {
  hideMembershipEvents: false,
  hideNickAvatarEvents: false,
  ignoredUsersSet: new Set<string>(),
  showHiddenEvents: false,
};

describe('opening a saved room permalink', () => {
  let renderer: ReactTestRenderer | undefined;
  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    vi.restoreAllMocks();
    vi.mocked(loadCachedRoomEvent).mockReset();
  });

  const mount = (online = false, hasMindroomAgents = false, cacheSessionId = sessionId) => {
    const setOnline = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online);
    const userId = '@reader:example.org';
    const mx = createClient({ baseUrl: 'https://example.org', userId, timelineSupport: true });
    const room = new Room(roomId, mx, userId, { timelineSupport: true });
    mx.store.storeRoom(room);
    vi.spyOn(room, 'getMyMembership').mockReturnValue('join');
    const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue(new Error('Unavailable'));
    const context = vi.spyOn(mx, 'getEventTimeline').mockResolvedValue(null);
    const setFocusItem = vi.fn();
    let changeTimeline!: (next: SetStateAction<Timeline>) => void;
    const setTimeline = vi.fn((next: SetStateAction<Timeline>) => changeTimeline(next));
    let open!: ReturnType<typeof useRoomEventOpenController>['openRoomEventRoute'];
    function Probe({ routeEventId }: { routeEventId?: string }) {
      const [timeline, setState] = useState(getEmptyTimeline);
      changeTimeline = setState;
      const scrollRef = useRef<HTMLDivElement>(null);
      const scrollToBottomRef = useRef({ count: 0, smooth: false });
      const liveTimelineLinked = timeline.linkedTimelines.includes(room.getLiveTimeline());
      const controller = useRoomEventOpenController({
        ...filters,
        alive: () => true,
        effectiveViewMode: 'threaded',
        eventId: routeEventId,
        hasMindroomAgents,
        mx,
        room,
        sessionId: cacheSessionId,
        navigateRoomThread: vi.fn(),
        scrollRef,
        scrollToBottomRef,
        scrollToElement: () => false,
        setTimeline,
        setFocusItem,
      });
      open = controller.openRoomEventRoute;
      useRoomTimelineResetRelink({
        room,
        eventId: routeEventId,
        timeline,
        liveTimelineLinked,
        focusItemRef: { current: undefined },
        applyLoadedEventTimeline: controller.applyLoadedEventTimeline,
        rebuildTimeline: getEmptyTimeline,
        setRelinkedTimeline: setTimeline,
        isViewportAtBottomNow: () => false,
        scrollToBottomRef,
      });
      useRoomLiveRenderController({
        ...filters,
        mx,
        room,
        roomTimelines: timeline.linkedTimelines,
        setTimeline,
        scrollRef,
        scrollToBottomRef,
        atBottomRef: useRef(false),
        atLiveEndRef: useRef(false),
        timelineAtLiveEnd: false,
        hideActivity: false,
        markLiveExpansionCandidate: () => undefined,
        onStoreThreadSummary: () => undefined,
      });
      return getRenderableEventEntries(
        timeline.linkedTimelines,
        room,
        undefined,
        filters.ignoredUsersSet,
        false,
        false,
        false
      ).map(({ event }) =>
        createElement('p', { key: event.getId() }, event.getContent<{ body?: string }>().body)
      );
    }
    act(() => {
      renderer = create(createElement(Probe, { routeEventId: eventId }));
    });
    const openSaved = (returned = false) =>
      act(async () => {
        await open(eventId, () => true, returned);
      });
    const shownBodies = () => renderer?.root.findAllByType('p').map((row) => row.children.join(''));
    const unmount = () => {
      act(() => renderer?.unmount());
      renderer = undefined;
    };
    const retarget = (routeEventId: string) => {
      act(() => renderer?.update(createElement(Probe, { routeEventId })));
    };
    return {
      open,
      openSaved,
      mx,
      room,
      fetch,
      context,
      setFocusItem,
      setOnline,
      shownBodies,
      retarget,
      unmount,
    };
  };

  it.each([false, true])(
    'focuses a single detached saved row without network context (thread count: %s)',
    async (threadCount) => {
      vi.mocked(loadCachedRoomEvent).mockResolvedValue(
        threadCount ? { ...raw, unsigned: { 'm.relations': { 'm.thread': { count: 2 } } } } : raw
      );
      const view = mount();
      await view.openSaved();
      expect(view.setFocusItem).toHaveBeenCalledWith({
        eventId,
        index: 0,
        highlight: true,
        scrollTo: true,
      });
      expect(loadCachedRoomEvent).toHaveBeenCalledExactlyOnceWith(sessionId, roomId, eventId);
      expect(view.fetch).not.toHaveBeenCalled();
      expect(view.context).not.toHaveBeenCalled();
      expect(view.room.getTimelineForEvent(eventId)).toBeNull();
      expect(view.room.getUnfilteredTimelineSet().getTimelines()).toEqual([
        view.room.getLiveTimeline(),
      ]);
    }
  );

  it('removes an open saved message on an accepted sync redaction and does not reopen it', async () => {
    const cacheSessionId = createSessionId('https://example.org', '@reader:example.org');
    const view = mount(false, false, cacheSessionId);
    const engine = createSyncEngine({
      mx: view.mx,
      getPrefetchConfig: () => ({ scope: 'current-room-only' }),
    });
    expect(engine.sessionId).toBe(cacheSessionId);
    const redact = (id: string, sender: string) =>
      new MatrixEvent({
        ...raw,
        event_id: id,
        type: 'm.room.redaction',
        sender,
        redacts: eventId,
        content: { redacts: eventId },
      });
    vi.mocked(loadCachedRoomEvent).mockImplementation(readSavedEvent);
    await saveRoomEventsToCache(cacheSessionId, roomId, [raw]);
    try {
      await view.openSaved();
      expect(view.shownBodies()).toEqual([raw.content.body]);

      view.setOnline.mockReturnValue(true);
      view.mx.reEmitter.reEmit(view.room, [RoomEvent.Timeline, RoomEvent.Redaction]);
      engine.start();
      view.mx.emit(ClientEvent.Sync, SyncState.Syncing, null, {});
      await act(async () =>
        view.room.addLiveEvents([redact('$denied', '@visitor:elsewhere.org')], {
          addToState: false,
        })
      );
      expect(view.shownBodies()).toEqual([raw.content.body]);

      await act(async () =>
        view.room.addLiveEvents([redact('$accepted', raw.sender)], { addToState: false })
      );
      expect(view.shownBodies()).toEqual([]);
      await vi.waitFor(async () => {
        expect((await readSavedEvent(cacheSessionId, roomId, eventId))?.content).toEqual({});
      });

      view.unmount();
      expect(view.room.getKnownEvent(eventId)).toBeUndefined();
      const reopened = mount(false, false, cacheSessionId);
      await reopened.openSaved();
      expect(reopened.shownBodies()).toEqual([]);
    } finally {
      engine.stop();
      await clearRoomCachedContent(cacheSessionId, roomId);
    }
  });

  it('retains a saved row through an unrelated reset and releases it when live context arrives', async () => {
    vi.mocked(loadCachedRoomEvent).mockResolvedValue(raw);
    const view = mount();
    await view.openSaved();
    expect(view.room.getKnownEvent(eventId)).toBeDefined();
    expect(receiptReadTs(view.room, view.room, eventId, 100)).toBe(100);
    await act(async () => {
      view.room.resetLiveTimeline('back');
      const unrelated = new MatrixEvent({
        ...raw,
        event_id: '$new',
        content: { ...raw.content, body: 'Unrelated live message.' },
      });
      await view.room.addLiveEvents([unrelated], { addToState: false });
    });
    expect(view.shownBodies()).toEqual([raw.content.body]);
    const live = new MatrixEvent({ ...raw, content: { ...raw.content, body: 'Live context.' } });
    await act(async () => view.room.addLiveEvents([live], { addToState: false }));
    expect(view.room.getTimelineForEvent(eventId)).toBe(view.room.getLiveTimeline());
    expect(view.shownBodies()).toEqual(['Unrelated live message.', 'Live context.']);
    expect(view.room.getKnownEvent(eventId)).toBeUndefined();
  });

  it('reopens a known-only message using its canonical copy without taking ownership', async () => {
    vi.mocked(loadCachedRoomEvent).mockResolvedValue(raw);
    const view = mount();
    const canonical = view.room.addKnownEvent(
      new MatrixEvent({ ...raw, content: { ...raw.content, body: 'Current copy.' } })
    );
    await view.openSaved();
    expect(view.shownBodies()).toEqual(['Current copy.']);
    expect(view.room.getTimelineForEvent(eventId)).toBeNull();
    view.unmount();
    expect(view.room.getKnownEvent(eventId)).toBe(canonical);
  });

  it('releases the old target on retargeting only while it still owns the registration', async () => {
    vi.mocked(loadCachedRoomEvent).mockResolvedValue(raw);
    const view = mount();
    await view.openSaved();
    expect(view.room.getKnownEvent(eventId)).toBeDefined();
    view.retarget('$another');
    expect(view.room.getKnownEvent(eventId)).toBeUndefined();

    view.retarget(eventId);
    await view.openSaved();
    view.room.forgetKnownEvent(eventId);
    const replacement = view.room.addKnownEvent(new MatrixEvent(raw));

    view.retarget('$another');
    expect(view.room.getKnownEvent(eventId)).toBe(replacement);
  });

  it.each(['route', 'clear', 'membership'] as const)(
    'does not publish a late read after %s changes',
    async (change) => {
      let resolve!: (value: typeof raw) => void;
      const read = new Promise<typeof raw>((finish) => {
        resolve = finish;
      });
      vi.mocked(loadCachedRoomEvent).mockReturnValue(read);
      const view = mount();
      let current = true;
      const opening = view.open(eventId, () => current, false);
      expect(loadCachedRoomEvent).toHaveBeenCalledOnce();
      if (change === 'route') current = false;
      if (change === 'membership') vi.mocked(view.room.getMyMembership).mockReturnValue('leave');
      await act(async () => {
        if (change === 'clear') await clearRoomCachedContent(sessionId, roomId);
        resolve(raw);
        await opening;
      });
      expect(view.setFocusItem).not.toHaveBeenCalled();
    }
  );

  it('keeps a saved room root in the room on explicit Back', async () => {
    vi.mocked(loadCachedRoomEvent).mockResolvedValue({
      ...raw,
      unsigned: { 'm.relations': { 'm.thread': { count: 2 } } },
    });
    const view = mount(false, true);
    await view.openSaved(true);
    expect(view.setFocusItem).toHaveBeenCalledWith({
      eventId,
      index: 0,
      highlight: true,
      scrollTo: true,
    });
  });

  it('keeps the server context path online', async () => {
    vi.mocked(loadCachedRoomEvent).mockResolvedValue(raw);
    const view = mount(true);
    await view.openSaved();
    expect(loadCachedRoomEvent).not.toHaveBeenCalled();
    expect(view.fetch).toHaveBeenCalledWith(roomId, eventId);
    expect(view.context).toHaveBeenCalledWith(view.room.getUnfilteredTimelineSet(), eventId);
  });
});
