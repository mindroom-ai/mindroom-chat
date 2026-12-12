import {
  createClient,
  MatrixEvent,
  RelationType,
  Room,
  Thread,
  ThreadEvent,
  THREAD_RELATION_TYPE,
} from 'matrix-js-sdk';
import { FeatureSupport } from 'matrix-js-sdk/lib/models/thread';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import * as cacheEdits from '../event-store/cache/eventCacheEditUtils';
import { createInitializedThreadForRoot } from '../event-store/sdk/threadBootstrapSdk';
import { useRoomLiveRenderController } from './roomLiveRenderController';
import { useThreadTimelineState } from './useThreadTimelineState';

const ROOM = '!room:example.org';
const ROOT = '$root';
const SENDER = '@sender:example.org';

const message = (
  eventId: string,
  ts: number,
  content: Record<string, unknown> = { body: eventId }
) => ({
  event_id: eventId,
  origin_server_ts: ts,
  room_id: ROOM,
  sender: SENDER,
  type: 'm.room.message',
  content: { msgtype: 'm.text', ...content } as Record<string, unknown>,
});

const rawReply = (i: number, age?: number) => {
  const id = `$reply-${i}`;
  const content = {
    body: id,
    'm.relates_to': { rel_type: THREAD_RELATION_TYPE.name, event_id: ROOT },
  };
  return {
    ...message(id, i + 50, content),
    unsigned: {
      'm.relations': {
        [RelationType.Replace]: {
          ...message(`$edit-${i}`, i + 100, {
            body: `* edited ${i}`,
            'm.new_content': { msgtype: 'm.text', body: `edited ${i}` },
            'm.relates_to': { rel_type: RelationType.Replace, event_id: id },
          }),
          unsigned: { age },
        },
      },
    },
  };
};

it.each([
  { path: 'context', count: 24, namespace: 'stable' },
  { path: 'context', count: 48, namespace: 'stable' },
  { path: 'reconcile history', count: 24, namespace: 'stable' },
  { path: 'reconcile history', count: 48, namespace: 'stable' },
  { path: 'reconcile history', count: 24, namespace: 'experimental' },
  { path: 'silent wake history', count: 24, namespace: 'stable' },
  { path: 'room history root', count: 24, namespace: 'stable' },
])(
  'hydrates the SDK $path arrival batch once for $count edited replies ($namespace threads)',
  async ({ path, count, namespace }) => {
    const previousSupport = Thread.hasServerSideSupport;
    const previousPreferUnstable = THREAD_RELATION_TYPE.name === THREAD_RELATION_TYPE.unstable;
    const experimental = namespace === 'experimental';
    Thread.hasServerSideSupport = experimental
      ? FeatureSupport.Experimental
      : FeatureSupport.Stable;
    THREAD_RELATION_TYPE.setPreferUnstable(experimental);
    const mx = createClient({
      baseUrl: 'https://example.org',
      timelineSupport: true,
      userId: SENDER,
    });
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const room = new Room(ROOM, mx, SENDER, { timelineSupport: true });
    mx.store.storeRoom(room);
    const root = new MatrixEvent(message(ROOT, 1));
    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(message(ROOT, 1));
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    const historyRoot = path === 'room history root';
    const thread =
      path === 'context' || historyRoot ? null : createInitializedThreadForRoot(room, root);
    const cached = Array.from({ length: count }, (_, i) => new MatrixEvent(rawReply(i)));
    const fresh = Array.from({ length: count }, (_, i) => rawReply(i, 50));
    const wakes =
      path === 'silent wake history'
        ? Array.from({ length: count }, (_, i) => ({
            ...message(`$wake-${i}`, i + 2, {
              body: 'Scheduled wake',
              'io.mindroom.silent_scheduled': true,
              'm.relates_to': { rel_type: THREAD_RELATION_TYPE.name, event_id: ROOT },
            }),
            sender: '@mindroom_fixture:example.org',
          }))
        : [];
    const newEdit = fresh[0]!.unsigned['m.relations'][RelationType.Replace];
    newEdit.origin_server_ts += 1;
    newEdit.content['m.new_content'] = { msgtype: 'm.text', body: 'new edit' };
    let state!: ReturnType<typeof useThreadTimelineState>;
    const append = vi.fn((id: string, events: MatrixEvent[]) =>
      state.setSupplementalThreadEvents(id, events)
    );
    const notifyThreadEventsChanged = vi.fn();
    const scrollToBottomRef = { current: { count: 0, smooth: false } };
    const gap = path === 'context' ? (count === 24 ? 60 : 140) : 0;
    const scroller = { scrollHeight: 1000, clientHeight: 500, scrollTop: 500 - gap };
    function Harness() {
      state = useThreadTimelineState({ room, threadId: ROOT, threadInitialCacheHydrated: true });
      useRoomLiveRenderController({
        room,
        mx,
        threadId: ROOT,
        atBottomRef: { current: true },
        atLiveEndRef: { current: true },
        timelineAtLiveEnd: true,
        hideActivity: false,
        hideMembershipEvents: false,
        hideNickAvatarEvents: false,
        ignoredUsersSet: new Set(),
        markLiveExpansionCandidate: () => {},
        onStoreThreadSummary: () => {},
        scrollRef: { current: scroller as HTMLDivElement },
        scrollToBottomRef,
        setTimeline: () => {},
        setSupplementalThreadEvents: append,
        notifyThreadEventsChanged,
        threadEventIndexMapRef: state.ownThreadEventIndexMapRef,
        showHiddenEvents: false,
      });
      return null;
    }
    const announced: MatrixEvent[] = [];
    room.on(ThreadEvent.NewReply, (_thread, event) => {
      announced.push(event);
    });
    let renderer: ReactTestRenderer | undefined;
    let editClones = 0;
    const clones = vi.spyOn(globalThis, 'structuredClone');
    const hydrateCachedEvents = cacheEdits.hydrateCachedEvents;
    const hydrate = vi.spyOn(cacheEdits, 'hydrateCachedEvents').mockImplementation((args) => {
      const before = clones.mock.calls.length;
      const result = hydrateCachedEvents(args);
      editClones += clones.mock.calls.length - before;
      return result;
    });
    try {
      act(() => {
        renderer = create(<Harness />);
      });
      act(() => state.setSupplementalThreadEvents(ROOT, [root, ...cached]));
      hydrate.mockClear();
      editClones = 0;

      await act(async () => {
        if (historyRoot) {
          expect(room.getThread(ROOT)).toBeNull();
          room.processThreadRoots([root], false);
          expect(append).toHaveBeenCalledExactlyOnceWith(ROOT, cached);
        } else if (thread) {
          thread.addEventsAsHistory([...wakes, ...fresh].map(mx.getEventMapper()));
          expect(append).toHaveBeenCalledTimes(1);
          expect(notifyThreadEventsChanged).not.toHaveBeenCalled();
        } else {
          vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({
            event: message(ROOT, 1),
            events_before: [],
            events_after: [...fresh],
            state: [],
          });
          await mx.getEventTimeline(room.getUnfilteredTimelineSet(), ROOT);
        }
        expect(
          state
            .getThreadRenderEvents(ROOT)
            .slice(1)
            .map((event) => event.getContent().body)
        ).toEqual(cached.map((_, i) => (!historyRoot && i === 0 ? 'new edit' : `edited ${i}`)));
      });
      expect(scrollToBottomRef.current.count).toBe(0);
      expect(announced).toHaveLength(count + wakes.length);
      expect(announced.filter((event) => cached.includes(event))).toHaveLength(
        historyRoot ? count : 0
      );
      expect(hydrate).toHaveBeenCalledTimes(1);
      expect(editClones).toBe(count);
      expect(hydrate.mock.calls.map(([{ events }]) => events.length)).toEqual([
        count + wakes.length + 1,
      ]);

      // A genuine individual reply still reaches the render port before addEvent returns.
      append.mockClear();
      act(() => {
        const live = new MatrixEvent(rawReply(count));
        room.getThread(ROOT)!.addEvent(live, false);
        expect(append).toHaveBeenCalledWith(ROOT, [live]);
      });
    } finally {
      hydrate.mockRestore();
      clones.mockRestore();
      act(() => renderer?.unmount());
      Thread.hasServerSideSupport = previousSupport;
      THREAD_RELATION_TYPE.setPreferUnstable(previousPreferUnstable);
    }
  }
);
