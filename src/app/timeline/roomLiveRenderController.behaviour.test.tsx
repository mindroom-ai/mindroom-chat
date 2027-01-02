import { EventEmitter } from 'events';
import { useState, type Dispatch, type SetStateAction } from 'react';
import {
  EventStatus,
  MatrixEvent,
  MatrixEventEvent,
  RoomEvent,
  type EventTimeline,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { getDefaultStore } from 'jotai';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultThreadFilterState } from '../event-store/threads/roomThreadOverviewModel';
import {
  resolveTimelineWindow,
  type RoomUnreadInfo,
  type Timeline,
} from '../event-store/timeline/timelinePagination';
import { useRoomRowEntries } from './roomTimelineRows';
import {
  markMainTimelineAsRead,
  markShownThreadRepliesAsRead,
} from '../notifications/readReceipts';
import { phoneNavDrawerOpenAtom } from '../navigation/phoneNavDrawer';
import { PaneCollapsedContext, PassivePeekContext } from '../lib/hooks/usePaneCollapsed';
import { conversationCoveredAtom } from '../navigation/conversationCover';
import { MINDROOM_THREAD_LINK, linkRecordContent } from '../matrix/protocol/threadLinks';
import { useRoomLiveRenderController } from './roomLiveRenderController';
import { createBottomFollowOwner, type BottomFollowOwner } from './bottomFollowOwner';

vi.mock('../notifications/readReceipts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../notifications/readReceipts')>()),
  markMainTimelineAsRead: vi.fn(() => Promise.resolve()),
  markShownThreadRepliesAsRead: vi.fn(() => Promise.resolve()),
}));

const ROOM_ID = '!live:example.org';
const ME = '@me:example.org';
const HELPER = '@helper:example.org';
const THREAD_ID = '$thread-root';
const THREAD_ROW = '$thread-reply-1';
const READ_UP_TO = '$read';

const makeEvent = (id: string, overrides: Partial<IEvent> = {}): MatrixEvent =>
  new MatrixEvent({
    event_id: id,
    room_id: ROOM_ID,
    sender: HELPER,
    type: 'm.room.message',
    origin_server_ts: 2_000,
    content: { msgtype: 'm.text', body: `Message ${id}` },
    ...overrides,
  });

const threadReply = (id: string, rootId = THREAD_ID): MatrixEvent =>
  makeEvent(id, {
    content: {
      msgtype: 'm.text',
      body: `Reply ${id}`,
      'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
    },
  });

const editOf = (id: string, targetId: string): MatrixEvent =>
  makeEvent(id, {
    content: {
      msgtype: 'm.text',
      body: '* Streamed so far',
      'm.new_content': { msgtype: 'm.text', body: 'Streamed so far' },
      'm.relates_to': { rel_type: 'm.replace', event_id: targetId },
    },
  });

const reactionTo = (id: string, targetId: string): MatrixEvent =>
  makeEvent(id, {
    type: 'm.reaction',
    content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: targetId, key: '👍' } },
  });

const redactionOf = (id: string, targetId: string): MatrixEvent =>
  makeEvent(id, { type: 'm.room.redaction', redacts: targetId, content: { redacts: targetId } });

const summaryNotice = (id: string, summary: string): MatrixEvent =>
  makeEvent(id, {
    content: {
      msgtype: 'm.notice',
      body: summary,
      'io.mindroom.thread_summary': {
        version: 1,
        summary,
        generated_at: '2026-11-05T10:00:00Z',
        message_count: 4,
      },
      'm.relates_to': { rel_type: 'm.thread', event_id: THREAD_ID },
    },
  });

const pending = (event: MatrixEvent): MatrixEvent => {
  event.setStatus(EventStatus.SENDING);
  return event;
};

type Scenario = {
  bottomFollow?: BottomFollowOwner;
  threadId?: string;
  atBottom?: boolean;
  atLiveEnd?: boolean;
  /** How far the reader is above the bottom of the scroll area, in px. */
  fromBottom?: number;
  hideActivity?: boolean;
  unreadInfo?: RoomUnreadInfo;
  /** Row IDs of the open thread. */
  threadRows?: string[];
  newestRenderedThreadTs?: number;
  /** Events of the thread `THREAD_ID` as the room knows it. */
  knownThreadEvents?: MatrixEvent[];
  classicRows?: () => MatrixEvent[];
};

type Listener = (...args: unknown[]) => void;

/** The window every `setTimeline` updater is applied to: an open live room. */
const BASE_WINDOW: Timeline = { linkedTimelines: [], window: { anchors: [], followEnd: true } };

const roomFilters = (room: Room) => ({
  room,
  threadId: undefined,
  ignoredUsersSet: new Set<string>(),
  showHiddenEvents: false,
  hideMembershipEvents: false,
  hideNickAvatarEvents: false,
});

const visibleIds = (timeline: Timeline, rows: MatrixEvent[]) => {
  const { start, end } = resolveTimelineWindow(timeline.window, rows, true, 10);
  return rows.slice(start, end).map((event) => event.getId());
};

const renderers: ReactTestRenderer[] = [];

afterEach(() => {
  renderers.splice(0).forEach((renderer) => {
    act(() => renderer.unmount());
  });
  vi.unstubAllGlobals();
  vi.mocked(markMainTimelineAsRead).mockClear();
  vi.mocked(markShownThreadRepliesAsRead).mockClear();
});

const renderController = (scenario: Scenario = {}) => {
  const listeners = new Map<string, Set<Listener>>();
  const readEvent = makeEvent(READ_UP_TO, { sender: ME });
  const liveEvents = [readEvent];
  const live = { getEvents: () => liveEvents } as EventTimeline;
  const unfilteredSet = { getLiveTimeline: () => live };
  const room = {
    roomId: ROOM_ID,
    myUserId: ME,
    findEventById: (eventId: string) => liveEvents.find((event) => event.getId() === eventId),
    getThread: (rootId: string) => {
      const events = scenario.knownThreadEvents;
      if (rootId !== THREAD_ID || !events) return null;
      // The SDK's thread hands out the same array as `events` and `timeline`.
      return { id: rootId, events, timeline: events };
    },
    getEventReadUpTo: () => READ_UP_TO,
    getUnfilteredTimelineSet: () => unfilteredSet,
    on: (name: string, listener: Listener) => {
      const named = listeners.get(name) ?? new Set<Listener>();
      named.add(listener);
      listeners.set(name, named);
    },
    removeListener: (name: string, listener: Listener) => {
      listeners.get(name)?.delete(listener);
    },
  } as unknown as Room;
  const mx = Object.assign(new EventEmitter(), { getUserId: () => ME });
  const emit = (name: string, ...args: unknown[]) => {
    act(() => {
      listeners.get(name)?.forEach((listener) => listener(...args));
    });
  };

  // A scroll area 1000 px tall with 400 px in view.
  const scrollArea = {
    clientHeight: 400,
    scrollHeight: 1_000,
    scrollTop: 600 - (scenario.fromBottom ?? 0),
  } as HTMLDivElement;
  const scrollToBottomRef = { current: { count: 0, smooth: false } };
  let updateTimeline!: Dispatch<SetStateAction<Timeline>>;
  const setTimeline = vi.fn((update: SetStateAction<Timeline>) => updateTimeline(update));
  const setUnreadInfo = vi.fn<(update: SetStateAction<RoomUnreadInfo | undefined>) => void>();
  const onStoreThreadSummary = vi.fn();
  const setSupplementalThreadEvents = vi.fn();
  const observeLiveTail = vi.fn();
  const notifyThreadEventsChanged = vi.fn();
  const markLiveExpansionCandidate = vi.fn();

  const filters = roomFilters(room);
  let shown: ReturnType<typeof visibleIds>;
  const Harness = () => {
    const [timeline, setState] = useState(() => ({ ...BASE_WINDOW, linkedTimelines: [live] }));
    updateTimeline = setState;
    const { renderableEvents } = useRoomRowEntries(filters, timeline);
    shown = visibleIds(timeline, renderableEvents);
    useRoomLiveRenderController({
      bottomFollow: scenario.bottomFollow,
      atBottomRef: { current: scenario.atBottom ?? true },
      atLiveEndRef: { current: scenario.atLiveEnd ?? true },
      effectiveThreadFilterState: createDefaultThreadFilterState(),
      hideActivity: scenario.hideActivity ?? false,
      hideMembershipEvents: false,
      hideNickAvatarEvents: false,
      ignoredUsersSet: new Set(),
      markLiveExpansionCandidate,
      mx: mx as unknown as MatrixClient,
      normalThreadRecordMap: new Map(),
      onStoreThreadSummary,
      room,
      scrollRef: { current: scrollArea },
      scrollToBottomRef,
      setSupplementalThreadEvents,
      observeLiveTail,
      notifyThreadEventsChanged,
      setTimeline,
      setUnreadInfo,
      showHiddenEvents: false,
      threadEventIndexMapRef: {
        current: new Map((scenario.threadRows ?? []).map((rowId, index) => [rowId, index])),
      },
      threadId: scenario.threadId,
      newestRenderedThreadTs: scenario.newestRenderedThreadTs,
      threadResolutionMap: new Map(),
      classicRows: scenario.classicRows,
      unreadInfo: scenario.unreadInfo,
    });
    return null;
  };
  act(() => {
    renderers.push(create(<Harness />));
  });

  return {
    mx,
    liveEvents,
    shown: () => shown,
    observeLiveTail,
    notifyThreadEventsChanged,
    onStoreThreadSummary,
    setSupplementalThreadEvents,
    setTimeline,
    setUnreadInfo,
    /** Sync appends `event` (live) or a page, a cache restore or a pending echo adds it. */
    arrive: (event: MatrixEvent, liveEvent: boolean) => {
      if (liveEvent) liveEvents.push(event);
      emit(RoomEvent.Timeline, event, room, !liveEvent, false, { liveEvent });
    },
    /** Sync appends `event` live to the room's own timeline or to a thread's timeline. */
    arriveOn: (
      event: MatrixEvent,
      on: 'room' | 'thread',
      timelineReplay?: Map<unknown, MatrixEvent[]>,
      threadTimelineEvents: MatrixEvent[] = []
    ) => {
      if (on === 'room') liveEvents.push(event);
      const timeline = {
        getEvents: () => (on === 'room' ? liveEvents : threadTimelineEvents),
        getTimelineSet: () => (on === 'room' ? unfilteredSet : { thread: { timelineReplay } }),
      };
      emit(RoomEvent.Timeline, event, room, false, false, { liveEvent: true, timeline });
    },
    echoAdded: (event: MatrixEvent) => emit(RoomEvent.LocalEchoUpdated, event, room),
    echoStatusChanged: (event: MatrixEvent) =>
      emit(RoomEvent.LocalEchoUpdated, event, room, event.getId(), EventStatus.SENDING),
    pin: () => ({ ...scrollToBottomRef.current }),
    /** A repaint re-reads the SDK rows and never edits the mounted anchors. */
    repaints: () =>
      setTimeline.mock.calls.map(([update]) => {
        const next = typeof update === 'function' ? update(BASE_WINDOW) : update;
        expect(next).not.toBe(BASE_WINDOW);
        expect(next.window).toBe(BASE_WINDOW.window);
      }),
  };
};

const NO_PIN = { count: 0, smooth: false };

describe('useRoomLiveRenderController, room view', () => {
  it.each([MINDROOM_THREAD_LINK, 'm.room.encrypted'])(
    'does not read or move the room on a %s marker arrival or echo',
    (type) => {
      vi.stubGlobal('document', { hasFocus: () => true });
      const view = renderController();
      const content = linkRecordContent({
        op: 'link',
        id: 'a'.repeat(64),
        threadId: THREAD_ID,
        peerRoomId: '!peer:example.org',
        peerThreadId: '$peer',
      });
      view.arrive(makeEvent('$link', { type, content }), true);
      const echo = pending(makeEvent('~own-link', { type, content, sender: ME }));
      view.echoAdded(echo);
      echo.setStatus(null);
      view.echoStatusChanged(echo);
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();
      expect(view.repaints()).toHaveLength(0);
      expect(view.pin()).toEqual(NO_PIN);
    }
  );

  it('sends a read receipt for a live message the reader sees', () => {
    vi.stubGlobal('document', { hasFocus: () => true });
    const view = renderController({ hideActivity: true });

    view.arrive(makeEvent('$news'), true);

    expect(markMainTimelineAsRead).toHaveBeenCalledTimes(1);
    expect(markMainTimelineAsRead).toHaveBeenCalledWith(view.mx, ROOM_ID, true);
    expect(view.setUnreadInfo).not.toHaveBeenCalled();
    expect(view.repaints()).toHaveLength(1);
    expect(view.pin()).toEqual({ count: 1, smooth: true, followGrowth: true });
  });

  it.each([
    ['a phone navigation drawer covers', phoneNavDrawerOpenAtom],
    ["a plugin's cover hides", conversationCoveredAtom],
  ])('leaves a live message unread while %s the room', (_what, atom) => {
    vi.stubGlobal('document', { hasFocus: () => true });
    act(() => getDefaultStore().set(atom, true));
    try {
      const view = renderController();
      view.arrive(makeEvent('$news'), true);
      expect(markMainTimelineAsRead).not.toHaveBeenCalled();
      expect(view.setUnreadInfo).toHaveBeenCalledTimes(1);
    } finally {
      act(() => getDefaultStore().set(atom, false));
    }
  });

  it('records where the unread part starts when the window has no focus', () => {
    vi.stubGlobal('document', { hasFocus: () => false });
    const view = renderController();

    view.arrive(makeEvent('$news'), true);

    expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    expect(view.setUnreadInfo).toHaveBeenCalledTimes(1);
    expect(view.setUnreadInfo).toHaveBeenCalledWith({
      readUptoEventId: READ_UP_TO,
      inLiveTimeline: true,
      scrollTo: false,
    });
    // The reader still follows the live end, so the row comes in and the view follows it.
    expect(view.repaints()).toHaveLength(1);
    expect(view.pin()).toEqual({ count: 1, smooth: true, followGrowth: true });
  });

  it('counts a missing document as no focus', () => {
    const view = renderController();

    view.arrive(makeEvent('$news'), true);

    expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    expect(view.setUnreadInfo).toHaveBeenCalledTimes(1);
  });

  it('keeps a line the reader has not read past', () => {
    const view = renderController({
      unreadInfo: { readUptoEventId: READ_UP_TO, inLiveTimeline: true, scrollTo: true },
    });

    view.arrive(makeEvent('$news'), true);

    expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    expect(view.setUnreadInfo).not.toHaveBeenCalled();
  });

  it('moves a line the reader has read past above the first message they have not seen', () => {
    // The line stood above the messages the room opened with; the reader has read them since.
    const view = renderController({
      unreadInfo: { readUptoEventId: '$older', inLiveTimeline: true, scrollTo: true },
    });

    view.arrive(makeEvent('$news'), true);

    expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    expect(view.setUnreadInfo).toHaveBeenCalledWith({
      readUptoEventId: READ_UP_TO,
      inLiveTimeline: true,
      scrollTo: false,
    });
  });

  it('stores a live thread summary with the summaries the room knows for that thread', () => {
    const known = summaryNotice('$summary-1', 'Older summary');
    const view = renderController({ knownThreadEvents: [threadReply(THREAD_ROW), known] });

    view.arrive(summaryNotice('$summary-2', 'Newer summary'), true);

    expect(view.onStoreThreadSummary).toHaveBeenCalledTimes(1);
    expect(view.onStoreThreadSummary.mock.calls[0]).toEqual([
      THREAD_ID,
      expect.objectContaining({ summaryText: 'Newer summary', eventId: '$summary-2' }),
      expect.objectContaining({ summaryText: 'Older summary', eventId: '$summary-1' }),
    ]);
    // The thread's card changes; no room row comes in.
    expect(view.repaints()).toHaveLength(1);
    expect(view.setUnreadInfo).not.toHaveBeenCalled();
    expect(markMainTimelineAsRead).not.toHaveBeenCalled();
  });

  it('stores a summary alone when the room does not know its thread', () => {
    const view = renderController();

    view.arrive(summaryNotice('$summary-2', 'Newer summary'), true);

    expect(view.onStoreThreadSummary.mock.calls[0]).toEqual([
      THREAD_ID,
      expect.objectContaining({ summaryText: 'Newer summary' }),
    ]);
  });

  it('stores nothing for a thread summary without text', () => {
    const view = renderController();

    view.arrive(summaryNotice('$summary-blank', ' '), true);

    expect(view.onStoreThreadSummary).not.toHaveBeenCalled();
    expect(view.repaints()).toHaveLength(1);
  });

  it('only repaints for a live redaction', () => {
    vi.stubGlobal('document', { hasFocus: () => true });
    const view = renderController();

    view.arrive(redactionOf('$redaction', READ_UP_TO), true);

    expect(view.repaints()).toHaveLength(1);
    expect(view.pin()).toEqual(NO_PIN);
    expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    expect(view.setUnreadInfo).not.toHaveBeenCalled();
    expect(view.notifyThreadEventsChanged).not.toHaveBeenCalled();
  });

  it('pins once without growing for thread activity while the reader is at the bottom', () => {
    vi.stubGlobal('document', { hasFocus: () => true });
    const view = renderController();

    view.arrive(threadReply('$thread-reply-2'), true);

    expect(view.pin()).toEqual({ count: 1, smooth: true, followGrowth: true });
    expect(view.repaints()).toHaveLength(1);
    expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    expect(view.setUnreadInfo).not.toHaveBeenCalled();
  });

  it.each([30, 60, 85, 140])(
    'does not follow either type of room arrival at gap %d with stale at-bottom state',
    (fromBottom) => {
      const c = renderController({ fromBottom });
      c.arrive(threadReply('$neighbor'), true);
      c.arrive(makeEvent('$main'), true);
      expect(c.repaints()).toHaveLength(2);
      expect(c.pin()).toEqual(NO_PIN);
    }
  );

  it('does not mark live room messages or classic thread replies read when scrolled 60 px above the bottom in a focused window', () => {
    vi.stubGlobal('document', { hasFocus: () => true });
    const view = renderController({ fromBottom: 60, atBottom: true, classicRows: () => [] });

    view.arrive(threadReply('$classic-reply'), true);
    expect(markShownThreadRepliesAsRead).not.toHaveBeenCalled();
    expect(view.pin()).toEqual(NO_PIN);

    view.arrive(makeEvent('$main'), true);
    expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    expect(view.setUnreadInfo).toHaveBeenCalledExactlyOnceWith({
      readUptoEventId: READ_UP_TO,
      inLiveTimeline: true,
      scrollTo: false,
    });
    expect(view.pin()).toEqual(NO_PIN);
  });

  it('marks live room messages and classic thread replies read at the exact bottom edge in a focused window', () => {
    vi.stubGlobal('document', { hasFocus: () => true });
    const view = renderController({ fromBottom: 0, atBottom: true, classicRows: () => [] });

    view.arrive(makeEvent('$main'), true);
    expect(markMainTimelineAsRead).toHaveBeenCalledExactlyOnceWith(view.mx, ROOM_ID, false);
    expect(view.setUnreadInfo).not.toHaveBeenCalled();
    expect(view.pin()).toEqual({ count: 1, smooth: true, followGrowth: true });

    const reply = threadReply('$classic-reply');
    view.arrive(reply, true);
    expect(markShownThreadRepliesAsRead).toHaveBeenCalledExactlyOnceWith(
      view.mx,
      ROOM_ID,
      [reply],
      false
    );
    expect(view.pin()).toEqual({ count: 2, smooth: true, followGrowth: true });
  });

  it('reads a mounted Classic finish at the live edge without passing the whole thread', () => {
    vi.stubGlobal('document', { hasFocus: () => true });
    const reply = threadReply(THREAD_ROW);
    const later = makeEvent('$later', { ...threadReply('$later').event, origin_server_ts: 4_000 });
    const view = renderController({
      classicRows: () => [reply],
      knownThreadEvents: [reply, later],
    });
    const finish = makeEvent('$finish', {
      origin_server_ts: 3_000,
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: THREAD_ROW },
        'm.new_content': {
          ...reply.getContent(),
          'io.mindroom.stream_status': 'completed',
        },
      },
    });
    reply.makeReplaced(finish);

    view.mx.emit(MatrixEventEvent.Replaced, reply);

    expect(markShownThreadRepliesAsRead).toHaveBeenCalledExactlyOnceWith(
      view.mx,
      ROOM_ID,
      [reply],
      false
    );
  });

  it('does not pin for thread activity while the "at bottom" state is off', () => {
    const view = renderController({ atBottom: false });

    view.arrive(threadReply('$thread-reply-2'), true);

    expect(view.pin()).toEqual(NO_PIN);
    expect(view.repaints()).toHaveLength(1);
  });

  it('only repaints for a live message while the window stops short of the live end', () => {
    const view = renderController({ atLiveEnd: false });

    view.arrive(makeEvent('$news'), true);

    expect(view.repaints()).toHaveLength(1);
    expect(view.pin()).toEqual(NO_PIN);
  });

  it('grows the window once for a thread root that the thread timeline takes too', () => {
    vi.stubGlobal('document', { hasFocus: () => true });
    const view = renderController();
    const root = makeEvent('$root');

    view.arriveOn(root, 'room');
    view.arriveOn(root, 'thread');

    expect(view.shown()).toEqual([READ_UP_TO, '$root']);
  });

  it('grows the window but leaves a reader 100 px above the bottom in place', () => {
    const view = renderController({ fromBottom: 100 });

    view.arrive(makeEvent('$news'), true);

    expect(view.repaints()).toHaveLength(1);
    expect(view.pin()).toEqual(NO_PIN);
  });

  it('only repaints for a live reaction', () => {
    const view = renderController();

    view.arrive(reactionTo('$reaction', READ_UP_TO), true);

    expect(view.repaints()).toHaveLength(1);
    expect(view.pin()).toEqual(NO_PIN);
  });

  it('records no unread start for a reaction, an edit or a hidden event the reader does not see', () => {
    // Far above the bottom, the reader sees nothing that arrives.
    const view = renderController({ fromBottom: 1_000 });

    view.arrive(reactionTo('$reaction', READ_UP_TO), true);
    view.arrive(editOf('$edit', '$older-message'), true);
    view.arrive(
      makeEvent('$status', { type: 'org.example.status', content: { status: 'docked' } }),
      true
    );

    expect(view.setUnreadInfo).not.toHaveBeenCalled();
    expect(markMainTimelineAsRead).not.toHaveBeenCalled();
    expect(view.repaints()).toHaveLength(3);

    // A message the reader does not see still marks where the unread part starts.
    view.arrive(makeEvent('$news'), true);

    expect(view.setUnreadInfo).toHaveBeenCalledTimes(1);
    expect(view.setUnreadInfo).toHaveBeenCalledWith({
      readUptoEventId: READ_UP_TO,
      inLiveTimeline: true,
      scrollTo: false,
    });
  });

  it('sends a read receipt for a reaction and an edit the reader sees', () => {
    vi.stubGlobal('document', { hasFocus: () => true });
    const view = renderController();

    view.arrive(reactionTo('$reaction', READ_UP_TO), true);
    view.arrive(editOf('$edit', '$older-message'), true);

    expect(markMainTimelineAsRead).toHaveBeenCalledTimes(2);
    expect(view.setUnreadInfo).not.toHaveBeenCalled();
  });

  it('pins without animation for a live top-level edit while the reader is at the exact bottom edge', () => {
    const view = renderController({ fromBottom: 0 });

    view.arrive(makeEvent('$short'), true);
    expect(view.pin()).toEqual({ count: 1, smooth: true, followGrowth: true });

    view.arrive(editOf('$edit-long', '$short'), true);
    expect(view.repaints()).toHaveLength(2);
    expect(view.pin()).toEqual({ count: 2, smooth: false, followGrowth: true });
  });

  it('does not pin for a live top-level edit when the reader is 10 px above the bottom', () => {
    const view = renderController({ fromBottom: 10 });

    view.arrive(editOf('$edit-long', READ_UP_TO), true);

    expect(view.repaints()).toHaveLength(1);
    expect(view.pin()).toEqual(NO_PIN);
  });

  it('does not pin for a local-echo m.replace edit even when reported as live', () => {
    const view = renderController({ fromBottom: 0 });
    const topLevelLocalEdit = pending(editOf('~edit-top', READ_UP_TO));
    const groupedCaptionLocalEdit = pending(
      makeEvent('~edit-caption', {
        sender: ME,
        content: {
          msgtype: 'm.text',
          body: '* Updated meeting packet',
          'm.new_content': { msgtype: 'm.text', body: 'Updated meeting packet' },
          'm.relates_to': { rel_type: 'm.replace', event_id: THREAD_ROW },
        },
      })
    );
    // Mark the caption edit as thread-only room activity (like a grouped attachment caption).
    Object.defineProperty(groupedCaptionLocalEdit, 'threadRootId', {
      value: THREAD_ID,
      configurable: true,
    });

    view.arrive(topLevelLocalEdit, true);
    view.arrive(groupedCaptionLocalEdit, true);

    expect(view.pin()).toEqual(NO_PIN);
  });

  it('repaints for a local echo and its status changes, and never pins', () => {
    const view = renderController();
    const echo = pending(threadReply('~txn-1'));

    view.echoAdded(echo);
    view.echoStatusChanged(echo);

    expect(view.repaints()).toHaveLength(2);
    expect(view.pin()).toEqual(NO_PIN);
  });

  it('reads the room up to a message the reader sends at the bottom once it is sent', () => {
    vi.stubGlobal('document', { hasFocus: () => true });
    const view = renderController({ hideActivity: true });
    const echo = pending(makeEvent('~txn-own', { sender: ME }));

    view.echoAdded(echo);
    expect(markMainTimelineAsRead).not.toHaveBeenCalled();

    // The server's echo replaces it: the room has a row the reader wrote, and nothing above it
    // is unread any more.
    echo.setStatus(null);
    view.echoStatusChanged(echo);
    expect(markMainTimelineAsRead).toHaveBeenCalledTimes(1);
    expect(markMainTimelineAsRead).toHaveBeenCalledWith(view.mx, ROOM_ID, true);
  });

  it('leaves the read marker for a message sent while away from the bottom or unfocused', () => {
    vi.stubGlobal('document', { hasFocus: () => true });
    const away = renderController({ atBottom: false });
    const sentAway = makeEvent('$own-away', { sender: ME });
    away.echoStatusChanged(sentAway);

    vi.stubGlobal('document', { hasFocus: () => false });
    const unfocused = renderController();
    unfocused.echoStatusChanged(makeEvent('$own-unfocused', { sender: ME }));

    expect(markMainTimelineAsRead).not.toHaveBeenCalled();
  });

  it('leaves a page of history alone', () => {
    const view = renderController();

    view.arrive(makeEvent('$older-message'), false);

    expect(view.setTimeline).not.toHaveBeenCalled();
    expect(view.pin()).toEqual(NO_PIN);
    expect(view.setUnreadInfo).not.toHaveBeenCalled();
  });
});

describe('useRoomLiveRenderController, thread open', () => {
  it('paints live arrivals at the edge without following until the row layer closes', () => {
    const owner = createBottomFollowOwner();
    owner.commitThreadVisit(THREAD_ID, true);
    const release = owner.beginRowInteraction(THREAD_ID);
    const view = renderController({ bottomFollow: owner, threadId: THREAD_ID });
    view.arriveOn(threadReply('$while-menu-open'), 'thread');
    expect(view.notifyThreadEventsChanged).toHaveBeenCalledOnce();
    expect(view.pin()).toEqual(NO_PIN);
    release?.();
    expect(view.pin()).toEqual(NO_PIN);
    view.arriveOn(threadReply('$after-menu-close'), 'thread');
    expect(view.pin()).toEqual({ count: 1, smooth: true, followGrowth: true });
  });

  it('does not pin for a local-echo m.replace edit in an open thread', () => {
    const view = renderController({
      threadId: THREAD_ID,
      threadRows: [THREAD_ID, THREAD_ROW],
      fromBottom: 0,
    });
    const localEdit = pending(editOf('~thread-edit', THREAD_ROW));
    Object.defineProperty(localEdit, 'threadRootId', {
      value: THREAD_ID,
      configurable: true,
    });

    view.arrive(localEdit, true);

    expect(view.notifyThreadEventsChanged).toHaveBeenCalledTimes(1);
    expect(view.pin()).toEqual(NO_PIN);
  });

  it('only notifies the thread of a live redaction', () => {
    const view = renderController({ threadId: THREAD_ID, threadRows: [THREAD_ID, THREAD_ROW] });

    view.arrive(redactionOf('$redaction', THREAD_ROW), true);

    expect(view.notifyThreadEventsChanged).toHaveBeenCalledTimes(1);
    expect(view.setSupplementalThreadEvents).not.toHaveBeenCalled();
    expect(view.observeLiveTail).not.toHaveBeenCalled();
    expect(view.setTimeline).not.toHaveBeenCalled();
    expect(view.pin()).toEqual(NO_PIN);
  });

  it('hands the open thread the redacted copy of a row a live redaction removed', () => {
    const view = renderController({ threadId: THREAD_ID, threadRows: [THREAD_ID, THREAD_ROW] });
    const redaction = redactionOf('$redaction', THREAD_ROW);
    // The SDK's copy of the row, redacted and moved to the room's timeline.
    const redacted = makeEvent(THREAD_ROW, {
      content: {},
      unsigned: { redacted_because: redaction.event as IEvent },
    });
    view.liveEvents.push(redacted);

    view.arrive(redaction, true);

    expect(view.setSupplementalThreadEvents).toHaveBeenCalledTimes(1);
    expect(view.setSupplementalThreadEvents).toHaveBeenCalledWith(THREAD_ID, [redacted]);
    expect(view.notifyThreadEventsChanged).toHaveBeenCalledTimes(1);
  });

  it('keeps the reader at the bottom while a reply streams in as edits, without a new row', () => {
    const view = renderController({ threadId: THREAD_ID, threadRows: [THREAD_ID, THREAD_ROW] });

    view.arrive(editOf('$edit-1', THREAD_ROW), true);

    expect(view.setSupplementalThreadEvents).not.toHaveBeenCalled();
    expect(view.notifyThreadEventsChanged).toHaveBeenCalledTimes(1);
    expect(view.pin()).toEqual({ count: 1, smooth: false, followGrowth: true });
  });

  it.each([30, 60, 85, 140])(
    'does not pin a reader %d px above the bottom for an edit or new reply',
    (fromBottom) => {
      const view = renderController({
        threadId: THREAD_ID,
        threadRows: [THREAD_ID, THREAD_ROW],
        fromBottom,
      });

      view.arrive(editOf('$edit-1', THREAD_ROW), true);

      expect(view.pin()).toEqual(NO_PIN);
      view.arriveOn(threadReply('$new-reply'), 'thread');
      expect(view.notifyThreadEventsChanged).toHaveBeenCalledTimes(2);
      expect(view.pin()).toEqual(NO_PIN);
    }
  );

  it('paints replay, duplicate and historical replies without pinning even at the edge', () => {
    const c = renderController({
      threadId: THREAD_ID,
      threadRows: ['$known'],
      newestRenderedThreadTs: 2_001,
    });
    const historical = threadReply('$old');
    const duplicate = threadReply('$known');
    duplicate.event.origin_server_ts = 2_001;
    const replayed = threadReply('$replayed');
    replayed.event.origin_server_ts = 2_002;
    const replay = new Map<unknown, MatrixEvent[]>();
    c.arriveOn(replayed, 'thread', replay);
    c.arriveOn(duplicate, 'thread');
    c.arriveOn(historical, 'thread');
    expect([...replay.values()].flat()).toEqual([replayed]);
    expect(c.setSupplementalThreadEvents).toHaveBeenCalledWith(THREAD_ID, [historical]);
    expect(c.pin()).toEqual(NO_PIN);
    const live = threadReply('$new');
    live.event.origin_server_ts = 2_000;
    c.arriveOn(live, 'thread', undefined, [historical, duplicate, live]);
    expect(c.pin().count).toBe(1);
  });

  it('observes the live tail for a reply in the thread, not for a reaction to one of its rows', () => {
    const view = renderController({ threadId: THREAD_ID, threadRows: [THREAD_ID, THREAD_ROW] });
    const reply = threadReply('$thread-reply-2');

    view.arrive(reply, true);

    expect(view.setSupplementalThreadEvents).toHaveBeenLastCalledWith(THREAD_ID, [reply]);
    expect(view.observeLiveTail).toHaveBeenCalledTimes(1);
    expect(view.observeLiveTail).toHaveBeenCalledWith(THREAD_ID);
    expect(view.pin()).toEqual({ count: 1, smooth: true, followGrowth: true });

    const reaction = reactionTo('$reaction', THREAD_ROW);
    view.arrive(reaction, true);

    expect(view.setSupplementalThreadEvents).toHaveBeenLastCalledWith(THREAD_ID, [reaction]);
    expect(view.observeLiveTail).toHaveBeenCalledTimes(1);
    expect(view.notifyThreadEventsChanged).toHaveBeenCalledTimes(2);
    // Not a reply: the reader stays at the bottom without an animation.
    expect(view.pin()).toEqual({ count: 2, smooth: false, followGrowth: true });
  });

  it('does not observe the live tail while the window stops short of it', () => {
    const view = renderController({
      threadId: THREAD_ID,
      threadRows: [THREAD_ID, THREAD_ROW],
      atLiveEnd: false,
    });

    view.arrive(threadReply('$thread-reply-2'), true);

    expect(view.setSupplementalThreadEvents).toHaveBeenCalledTimes(1);
    expect(view.notifyThreadEventsChanged).toHaveBeenCalledTimes(1);
    expect(view.observeLiveTail).not.toHaveBeenCalled();
    expect(view.pin()).toEqual(NO_PIN);
  });

  it('ignores live events of the room outside the open thread', () => {
    const view = renderController({ threadId: THREAD_ID, threadRows: [THREAD_ID, THREAD_ROW] });

    view.arrive(makeEvent('$room-message'), true);
    view.arrive(threadReply('$other-reply', '$other-root'), true);

    expect(view.setSupplementalThreadEvents).not.toHaveBeenCalled();
    expect(view.notifyThreadEventsChanged).not.toHaveBeenCalled();
    expect(view.setTimeline).not.toHaveBeenCalled();
    expect(view.pin()).toEqual(NO_PIN);
  });

  it.each(['live', 'pending'])(
    'ignores a %s reply to a parent thread shown in the fork',
    (kind) => {
      const view = renderController({ threadId: '$fork', threadRows: ['$parent', '$fork'] });
      const liveEvent = kind === 'live';
      const reply = threadReply(liveEvent ? '$parent-reply' : '~txn-parent-reply', '$parent');

      view.arrive(liveEvent ? reply : pending(reply), liveEvent);

      expect(view.setSupplementalThreadEvents).not.toHaveBeenCalled();
      expect(view.notifyThreadEventsChanged).not.toHaveBeenCalled();
      expect(view.pin()).toEqual(NO_PIN);
    }
  );

  it('adds a pending reply before the server confirms it, but not a pending edit', () => {
    const view = renderController({ threadId: THREAD_ID, threadRows: [THREAD_ID, THREAD_ROW] });
    const reply = pending(threadReply('~txn-reply'));

    view.arrive(reply, false);
    view.arrive(pending(editOf('~txn-edit', THREAD_ROW)), false);

    expect(view.setSupplementalThreadEvents).toHaveBeenCalledTimes(1);
    expect(view.setSupplementalThreadEvents).toHaveBeenCalledWith(THREAD_ID, [reply]);
    expect(view.notifyThreadEventsChanged).toHaveBeenCalledTimes(2);
    expect(view.observeLiveTail).not.toHaveBeenCalled();
    expect(view.pin()).toEqual(NO_PIN);
  });
});

describe('useRoomLiveRenderController, a paused timeline', () => {
  it('defers room repaints while collapsed and flushes once when uncollapsed', () => {
    const listeners = new Map<string, Set<Listener>>();
    const liveEvents: MatrixEvent[] = [];
    const live = { getEvents: () => liveEvents } as EventTimeline;
    const room = {
      roomId: ROOM_ID,
      myUserId: ME,
      findEventById: () => undefined,
      getThread: () => null,
      getEventReadUpTo: () => READ_UP_TO,
      getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => live }),
      on: (name: string, listener: Listener) => {
        const named = listeners.get(name) ?? new Set<Listener>();
        named.add(listener);
        listeners.set(name, named);
      },
      removeListener: (name: string, listener: Listener) => {
        listeners.get(name)?.delete(listener);
      },
    } as unknown as Room;
    const mx = {
      getUserId: () => ME,
      on: vi.fn(),
      removeListener: vi.fn(),
    } as unknown as MatrixClient;
    const filters = roomFilters(room);
    let shown: ReturnType<typeof visibleIds> | undefined;
    let updateTimeline!: Dispatch<SetStateAction<Timeline>>;
    const setTimeline = vi.fn((update: SetStateAction<Timeline>) => updateTimeline(update));
    const arrive = (id: string) => {
      const event = makeEvent(id);
      liveEvents.push(event);
      listeners
        .get(RoomEvent.Timeline)
        ?.forEach((fn) => fn(event, room, false, false, { liveEvent: true }));
    };
    const scrollArea = { clientHeight: 400, scrollHeight: 1_000, scrollTop: 600 } as HTMLDivElement;

    const Harness = ({
      collapsed = false,
      passive = false,
    }: {
      collapsed?: boolean;
      passive?: boolean;
    }) => (
      <PaneCollapsedContext.Provider value={collapsed}>
        <PassivePeekContext.Provider value={passive}>
          <Inner />
        </PassivePeekContext.Provider>
      </PaneCollapsedContext.Provider>
    );
    const Inner = () => {
      const [timeline, setState] = useState(() => ({ ...BASE_WINDOW, linkedTimelines: [live] }));
      updateTimeline = setState;
      const { renderableEvents } = useRoomRowEntries(filters, timeline);
      shown = visibleIds(timeline, renderableEvents);
      useRoomLiveRenderController({
        atBottomRef: { current: true },
        atLiveEndRef: { current: true },
        effectiveThreadFilterState: createDefaultThreadFilterState(),
        hideActivity: false,
        hideMembershipEvents: false,
        hideNickAvatarEvents: false,
        ignoredUsersSet: new Set(),
        markLiveExpansionCandidate: vi.fn(),
        mx,
        normalThreadRecordMap: new Map(),
        onStoreThreadSummary: vi.fn<() => void>(),
        room,
        scrollRef: { current: scrollArea },
        scrollToBottomRef: { current: { count: 0, smooth: false } },
        setTimeline,
        showHiddenEvents: false,
        threadResolutionMap: new Map(),
      });
      return null;
    };

    let renderer: ReactTestRenderer;
    act(() => {
      renderer = create(<Harness collapsed />);
      renderers.push(renderer);
    });
    act(() => {
      arrive('$collapsed-1');
      arrive('$collapsed-2');
    });
    expect(setTimeline).not.toHaveBeenCalled();
    expect(shown).toEqual([]);

    act(() => {
      renderer.update(<Harness collapsed={false} />);
    });
    expect(setTimeline).toHaveBeenCalledTimes(1);
    expect(shown).toEqual(['$collapsed-1', '$collapsed-2']);

    // Passive peek also coalesces new-message repaints until commit.
    setTimeline.mockClear();
    act(() => renderer.update(<Harness passive />));
    act(() => {
      arrive('$m1');
      arrive('$m2');
    });
    expect(setTimeline).not.toHaveBeenCalled();
    expect(shown).toEqual(['$collapsed-1', '$collapsed-2']);
    act(() => renderer.update(<Harness passive={false} />));
    expect(setTimeline).toHaveBeenCalledTimes(1);
    expect(shown).toEqual(['$collapsed-1', '$collapsed-2', '$m1', '$m2']);
  });
});
