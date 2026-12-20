// @vitest-environment jsdom
import { createClient, Room } from 'matrix-js-sdk';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearRoomCachedContent } from '../event-store/cache/db';
import { loadCachedRoomEvent } from '../event-store/cache/eventRepository';
import { useRoomEventOpenController } from './roomEventOpenController';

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

describe('opening a saved room permalink', () => {
  let renderer: ReactTestRenderer | undefined;
  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    vi.restoreAllMocks();
    vi.mocked(loadCachedRoomEvent).mockReset();
  });

  const mount = (online = false, hasMindroomAgents = false) => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online);
    const mx = createClient({ baseUrl: 'https://example.org', userId: '@reader:example.org' });
    const room = new Room(roomId, mx, '@reader:example.org');
    vi.spyOn(room, 'getMyMembership').mockReturnValue('join');
    const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue(new Error('Unavailable'));
    const context = vi.spyOn(mx, 'getEventTimeline').mockResolvedValue(null);
    const setFocusItem = vi.fn();
    const setTimeline = vi.fn();
    let open!: ReturnType<typeof useRoomEventOpenController>['openRoomEventRoute'];
    function Probe() {
      open = useRoomEventOpenController({
        alive: () => true,
        effectiveViewMode: 'threaded',
        hasMindroomAgents,
        hideMembershipEvents: false,
        hideNickAvatarEvents: false,
        ignoredUsersSet: new Set(),
        mx,
        room,
        sessionId,
        navigateRoomThread: vi.fn(),
        showHiddenEvents: false,
        scrollRef: { current: null },
        scrollToBottomRef: { current: { count: 0, smooth: false } },
        scrollToElement: () => false,
        setTimeline,
        setFocusItem,
      }).openRoomEventRoute;
      return null;
    }
    act(() => {
      renderer = create(createElement(Probe));
    });
    return { open, room, fetch, context, setFocusItem, setTimeline };
  };

  it.each([false, true])(
    'focuses a single detached saved row without network context (thread count: %s)',
    async (threadCount) => {
      vi.mocked(loadCachedRoomEvent).mockResolvedValue(
        threadCount ? { ...raw, unsigned: { 'm.relations': { 'm.thread': { count: 2 } } } } : raw
      );
      const view = mount();
      await act(async () => {
        await view.open(eventId, () => true, false);
      });
      expect(view.setFocusItem).toHaveBeenCalledWith({
        eventId,
        index: 0,
        highlight: true,
        scrollTo: true,
      });
      expect(loadCachedRoomEvent).toHaveBeenCalledExactlyOnceWith(sessionId, roomId, eventId);
      expect(view.fetch).not.toHaveBeenCalled();
      expect(view.context).not.toHaveBeenCalled();
      expect(view.room.findEventById(eventId)).toBeUndefined();
      expect(view.room.getUnfilteredTimelineSet().getTimelines()).toEqual([
        view.room.getLiveTimeline(),
      ]);
    }
  );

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
      if (change === 'clear') await clearRoomCachedContent(sessionId, roomId);
      resolve(raw);
      await opening;
      expect(view.setFocusItem).not.toHaveBeenCalled();
    }
  );

  it('keeps a saved room root in the room on explicit Back', async () => {
    vi.mocked(loadCachedRoomEvent).mockResolvedValue({
      ...raw,
      unsigned: { 'm.relations': { 'm.thread': { count: 2 } } },
    });
    const view = mount(false, true);
    expect(await view.open(eventId, () => true, true)).toBe(true);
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
    await view.open(eventId, () => true, false);
    expect(loadCachedRoomEvent).not.toHaveBeenCalled();
    expect(view.fetch).toHaveBeenCalledWith(roomId, eventId);
    expect(view.context).toHaveBeenCalledWith(view.room.getUnfilteredTimelineSet(), eventId);
  });
});
