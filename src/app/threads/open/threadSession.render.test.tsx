import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ConnectionError,
  createClient,
  Direction,
  MatrixError,
  MatrixEvent,
  RelationType,
  Room,
  type IEvent,
} from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useThreadPagination } from './useThreadPagination';
import { useThreadSession } from './useThreadSession';
import { useThreadOpenLifecycleController } from './threadOpenLifecycleController';
import { useThreadTimelineState } from '../../timeline/useThreadTimelineState';
import { showThreadLoadOlderMessages } from '../../timeline/roomTimelineWindowController';
import { useRoomLiveRenderController } from '../../timeline/roomLiveRenderController';
import {
  useRoomFocusScrollController,
  type RoomTimelineFocusItem,
} from '../../timeline/roomFocusScrollController';
import type { ThreadOpenRuntime } from './threadSessionTypes';
import {
  loadThreadCachedPaginationSnapshot,
  loadThreadCachedSnapshot,
} from '../../event-store/cache/eventRepository';
import {
  getThreadOpenSeedSnapshot,
  saveThreadOpenSeedSnapshot,
} from '../../event-store/cache/threadOpenSeedCache';
import { createThreadLinkHistoryReader } from '../../event-store/thread-links/threadLinkHistory';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { getThreadMessagePreviewText } from '../../event-store/threads/threadMessagePreview';
import { markUncheckedLinkEvent } from '../../matrix/editEvent';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../../matrix/protocol/silentScheduleRun';
import { getLongTextSource, hydrateLongTextSource } from '../../matrix/protocol/longText';
import { hydrateCachedLongText } from '../../event-store/cache/attachmentRepository';
import { THREAD_FIRST_PAINT_CAP_MS } from './threadOpenFirstPaint';
import { deferred } from './test-utils/deferred';
import { createRendererCleanup, threadMessage } from './test-utils/threadOpenFixtures';

const rendererCleanup = createRendererCleanup();

vi.mock('../../event-store/cache/eventRepository', async (original) => ({
  ...(await original<typeof import('../../event-store/cache/eventRepository')>()),
  loadThreadCachedSnapshot: vi.fn(() => new Promise(() => {})),
  loadThreadCachedPaginationSnapshot: vi.fn(),
}));
vi.mock('../../event-store/cache/attachmentRepository', async (original) => ({
  ...(await original<typeof import('../../event-store/cache/attachmentRepository')>()),
  hydrateCachedLongText: vi.fn(async () => ({})),
}));
// Vitest 4's restoreAllMocks restores spies only; resetAllMocks clears the mocks' calls too.
afterEach(() => {
  rendererCleanup.unmountAll();
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const beginUntrackedCacheWrite = () => vi.fn();
const ignoreLatestPin = () => undefined;
type OpenWorkOptions = {
  deferWork?: boolean;
};

const useRenderedThreadSession = ({
  mx,
  room,
  threadId,
  eventId,
  beginCacheWrite = beginUntrackedCacheWrite,
  requestLatestPin = ignoreLatestPin,
  publishSyncGapRecovery = false,
  deferWork,
}: Pick<ThreadOpenRuntime, 'mx' | 'room'> &
  OpenWorkOptions & {
    threadId: string;
    eventId?: string;
    beginCacheWrite?: ThreadOpenRuntime['beginCacheWrite'];
    requestLatestPin?: () => void;
    publishSyncGapRecovery?: boolean;
  }) => {
  const route = { roomId: room.roomId, threadId, eventId };
  const session = useThreadSession(route);
  const timeline = useThreadTimelineState({
    onSyncGapRecovered: publishSyncGapRecovery
      ? session.commands.confirmBackwardRecovery
      : undefined,
    room,
    threadId,
    threadInitialCacheHydrated: session.snapshot.open.initialCacheHydrated,
    threadInitialSdkLoaded: session.snapshot.open.sdkReady,
    threadFirstPaintHeld: session.snapshot.open.firstPaintHeld,
    timelineRevision: session.snapshot.timelineRevision,
    detachedTarget: session.snapshot.open.detachedTarget,
  });
  const runtime = useMemo<ThreadOpenRuntime>(
    () => ({
      mx,
      room,
      sessionId: 'pending-storage',
      beginCacheWrite,
      reconcile: vi.fn(async () => ({
        repaired: false,
        fetchedCount: 0,
        iterations: 0,
        aborted: false,
      })),
      render: {
        reset: timeline.resetThreadRenderState,
        append: timeline.setSupplementalThreadEvents,
        getEvents: timeline.getThreadRenderEvents,
      },
      viewport: {
        resetForOpen: () => undefined,
        requestLatestPin,
      },
    }),
    [
      mx,
      room,
      beginCacheWrite,
      requestLatestPin,
      timeline.resetThreadRenderState,
      timeline.setSupplementalThreadEvents,
      timeline.getThreadRenderEvents,
    ]
  );
  useThreadOpenLifecycleController({
    session,
    runtime,
    rowIndexes: timeline.threadEventIndexMapRef,
    deferWork,
  });
  return { route, session, timeline, runtime };
};

const renderBodies = (events: MatrixEvent[]) =>
  events.map((event) => <span key={event.getId()}>{event.getContent().body}</span>);
const readBodies = (renderer: ReactTestRenderer) =>
  renderer.root.findAllByType('span').map((node) => node.children.join(''));

const mountThreadSession = async ({
  mx,
  room,
  eventId,
  ...workOptions
}: {
  mx: ReturnType<typeof createClient>;
  room: Room;
  eventId?: string;
} & OpenWorkOptions) => {
  let renderer!: ReactTestRenderer;
  let paginateBack!: () => Promise<void>;
  let firstTargetIndex: number | undefined | null = null;
  const requestLatestPin = vi.fn();
  function Harness({ threadId }: { threadId: string }) {
    const { route, session, timeline, runtime } = useRenderedThreadSession({
      mx,
      room,
      threadId,
      eventId,
      requestLatestPin,
      publishSyncGapRecovery: true,
      ...workOptions,
    });
    const { history } = session.snapshot;
    const pagination = useThreadPagination(session.commands, route, {
      mx,
      room,
      sessionId: runtime.sessionId,
      beginThreadCacheWrite: runtime.beginCacheWrite,
      thread: timeline.thread,
      threadEvents: timeline.ownThreadEvents,
      loadError: history.loadError,
      retryableLoadError: history.retryableLoadError,
      viewport: { begin: () => true, waitForQuiescence: async () => undefined, finish: () => {} },
    });
    paginateBack = pagination.paginateBack;
    const showOlder = showThreadLoadOlderMessages({
      token: timeline.threadBackwardPaginationToken,
      history: session.snapshot.history,
      thread: timeline.thread,
      liveRoot: timeline.thread?.rootEvent,
      loadedReplyCount: timeline.loadedReplyCount,
      targetedOpen: !!eventId,
    });
    useRoomLiveRenderController({
      mx,
      room,
      threadId,
      atBottomRef: { current: false },
      atLiveEndRef: { current: false },
      timelineAtLiveEnd: false,
      hideActivity: false,
      hideMembershipEvents: false,
      hideNickAvatarEvents: false,
      ignoredUsersSet: new Set(),
      markLiveExpansionCandidate: () => {},
      onStoreThreadSummary: () => {},
      scrollRef: { current: null },
      scrollToBottomRef: { current: { count: 0, smooth: false } },
      setTimeline: () => {},
      setSupplementalThreadEvents: timeline.setSupplementalThreadEvents,
      notifyThreadEventsChanged: session.commands.notifyEventsChanged,
      threadEventIndexMapRef: timeline.ownThreadEventIndexMapRef,
      showHiddenEvents: false,
    });
    const target = session.targets.getPending();
    useLayoutEffect(() => {
      // Capture the first available row, even if its committed ref is missing the index.
      if (firstTargetIndex === null && target && timeline.threadEventIndexMap.has(target.eventId)) {
        firstTargetIndex = timeline.threadEventIndexMapRef.current.get(target.eventId);
      }
    });
    return (
      <div
        data-sdk-ready={session.snapshot.open.sdkReady}
        data-first-paint-held={session.snapshot.open.firstPaintHeld}
        data-tail-loaded={session.snapshot.history.tailLoaded}
        data-backward-boundary-confirmed={session.snapshot.history.backwardBoundaryConfirmed}
        data-backward-token={timeline.threadBackwardPaginationToken}
        data-show-older={showOlder}
        data-load-error={session.snapshot.open.loadError}
        data-retryable-load-error={history.retryableLoadError}
        data-highlight={
          target?.highlight && timeline.threadEventIndexMap.has(target.eventId) && target.eventId
        }
        data-history={timeline.ownThreadEvents.map((event) => event.getId()).join(' ')}
      >
        {renderBodies(timeline.threadEvents)}
      </div>
    );
  }
  await act(async () => {
    renderer = create(<Harness threadId="$root" />);
  });
  return {
    bodies: () => readBodies(renderer),
    firstPaintHeld: () => renderer.root.findByType('div').props['data-first-paint-held'] === true,
    sdkReady: () => renderer.root.findByType('div').props['data-sdk-ready'] === true,
    history: () => renderer.root.findByType('div').props['data-history'] as string,
    highlight: () => renderer.root.findByType('div').props['data-highlight'] as string | undefined,
    firstTargetIndex: () => firstTargetIndex,
    tailLoaded: () => renderer.root.findByType('div').props['data-tail-loaded'] === true,
    backwardBoundaryConfirmed: () =>
      renderer.root.findByType('div').props['data-backward-boundary-confirmed'] === true,
    backwardToken: () => renderer.root.findByType('div').props['data-backward-token'],
    hasLoadError: () => renderer.root.findByType('div').props['data-load-error'] === true,
    canRetryLoad: () => renderer.root.findByType('div').props['data-retryable-load-error'] === true,
    showsOlder: () => renderer.root.findByType('div').props['data-show-older'] === true,
    paginateBack: () => paginateBack(),
    requestLatestPin,
    switchTo: (threadId: string) => act(() => renderer.update(<Harness threadId={threadId} />)),
    unmount: rendererCleanup.track(renderer),
  };
};

const placeholderRoot = (room: Room, count: number, latestEvent?: Partial<IEvent>) =>
  threadMessage(room.roomId, '$root', 1, {
    sender: room.myUserId,
    body: 'Placeholder root',
    unsigned: {
      'm.relations': { 'm.thread': { count, ...(latestEvent && { latest_event: latestEvent }) } },
    },
  });

const makeReaderRoom = () => {
  const userId = '@reader:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room('!room:example.org', mx, userId, { timelineSupport: true });
  mx.store.storeRoom(room);
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  return { mx, room };
};

const anchorScenarios = [
  'offline root',
  'offline reply',
  'modeled reply',
  'denied reply',
  'other thread',
] as const;
it.each(anchorScenarios)('shows only the exact offline permalink anchor (%s)', async (scenario) => {
  const { mx, room } = makeReaderRoom();
  room.updateMyMembership('join');
  const threadId = '$root';
  const root = placeholderRoot(room, 1);
  const eventId = scenario === 'offline root' ? threadId : '$olderReply';
  const anchor =
    eventId === threadId
      ? root
      : threadMessage(room.roomId, eventId, 2, {
          body: 'Older linked reply',
          threadId: scenario === 'other thread' ? '$elsewhere' : threadId,
        });
  const index = threadLinkIndex(mx);
  for (const event of new Set([root, anchor])) {
    markUncheckedLinkEvent(event.event);
    index.record(event);
  }
  const modeled = scenario === 'modeled reply';
  if (modeled) room.createThread(threadId, root, [], false, true);
  expect(room.findEventById(eventId)).toBeUndefined();
  const denied = scenario === 'denied reply';
  const showsAnchor = !denied && scenario !== 'other thread';
  const failure = denied
    ? new MatrixError({ errcode: 'M_FORBIDDEN' }, 403)
    : new ConnectionError('offline');
  const context = vi.spyOn(mx, 'getEventTimeline').mockRejectedValue(failure);
  const point = vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue(failure);
  const page = vi.spyOn(mx, 'paginateEventTimeline').mockRejectedValue(failure);
  vi.spyOn(mx, 'fetchRelations').mockRejectedValue(failure);
  const persist = vi.fn();
  const beginCacheWrite = () => persist;
  let session: ReturnType<typeof useRenderedThreadSession>['session'];
  function Harness() {
    const opened = useRenderedThreadSession({ mx, room, threadId, eventId, beginCacheWrite });
    session = opened.session;
    return renderBodies(opened.timeline.threadEvents);
  }
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<Harness />);
  });
  rendererCleanup.track(renderer);
  await act(async () => undefined);
  expect(modeled ? page : context).toHaveBeenCalled();
  const anchorBody = anchor.getContent().body;
  if (showsAnchor) expect(readBodies(renderer)).toContain(anchorBody);
  else expect(readBodies(renderer)).not.toContain(anchorBody);
  expect(session!.snapshot.history.backwardBoundaryConfirmed).toBe(false);
  expect(room.findEventById(eventId)).toBeUndefined();
  expect(persist).not.toHaveBeenCalled();
  // SDK initialization refreshes a modeled root; the offline fallback makes no point read.
  expect(point.mock.calls.map(([roomId, id]) => [roomId, id])).toEqual(
    modeled ? [[room.roomId, threadId]] : denied ? [[room.roomId, eventId]] : []
  );
  if (showsAnchor) {
    expect(session!.targets.getPending()).toMatchObject({ eventId, highlight: true });
    await act(async () => {
      index.record(
        new MatrixEvent({
          event_id: '$redaction',
          room_id: room.roomId,
          type: 'm.room.redaction',
          redacts: eventId,
        })
      );
      index.flush();
    });
    expect(readBodies(renderer)).not.toContain(anchorBody);
  }
});

it('never shows a superseded body on an exact offline linked jump', async () => {
  const { mx, room } = makeReaderRoom();
  room.updateMyMembership('join');
  const threadId = '$root';
  const index = threadLinkIndex(mx);
  const original = placeholderRoot(room, 1);
  const sender = original.getSender()!;
  const amend = (id: string, ts: number, body: string) => ({
    event_id: id,
    room_id: room.roomId,
    sender,
    origin_server_ts: ts,
    unsigned: {},
    type: 'm.room.message',
    content: {
      'm.relates_to': { rel_type: 'm.replace', event_id: threadId },
      'm.new_content': {
        msgtype: 'm.text',
        body,
        format: 'org.matrix.custom.html',
        formatted_body: `<span data-mx-spoiler>${body}</span>`,
      },
    },
  });
  const verified = amend('$spoiler', 2, 'First spoiler revision');
  const read = new AbortController();
  const point = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(original.event);
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [verified] });
  const finish = index.checkReplay(room.roomId, threadId, read.signal)!;
  await createThreadLinkHistoryReader(mx, room, read.signal).checkMessage(threadId, finish);
  read.abort();
  index.flush();
  point.mockRejectedValue(new ConnectionError('offline'));
  vi.spyOn(mx, 'getEventTimeline').mockRejectedValue(new ConnectionError('offline'));
  const persist = vi.fn();
  const beginCacheWrite = () => persist;
  function Harness() {
    const { session, timeline } = useRenderedThreadSession({
      mx,
      room,
      threadId,
      eventId: threadId,
      beginCacheWrite,
    });
    const revision = session.snapshot.open.detachedRevision;
    return timeline.threadEvents.map((event) => {
      const content = revision?.event === event ? revision.content : event.getContent();
      return (
        <span key={event.getId()} data-body={content?.body}>
          {getThreadMessagePreviewText(content)}
        </span>
      );
    });
  }
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<Harness />);
  });
  rendererCleanup.track(renderer);
  const obsolete = original.getContent().body;
  expect(readBodies(renderer)).toEqual(['Spoiler']);
  expect(renderer.root.findByType('span').props['data-body']).toBe('First spoiler revision');
  await act(async () => {
    index.record(new MatrixEvent(amend('$newer', 3, 'Updated spoiler revision')));
    index.flush();
  });
  expect(readBodies(renderer)).toEqual(['Spoiler']);
  expect(renderer.root.findByType('span').props['data-body']).toBe('Updated spoiler revision');
  const redact = (id: string) =>
    index.record(
      new MatrixEvent({
        event_id: `$redacts-${id}`,
        room_id: room.roomId,
        type: 'm.room.redaction',
        redacts: id,
      })
    );
  await act(async () => {
    redact('$newer');
    index.flush();
  });
  expect(readBodies(renderer)).toEqual(['Spoiler']);
  expect(renderer.root.findByType('span').props['data-body']).toBe('First spoiler revision');
  await act(async () => {
    for (let i = 0; i < 1024; i++) index.record(threadMessage(room.roomId, `$filler${i}`, i));
    // The exact anchor remains available; its detached replacement has been evicted.
    index.record(original);
    index.flush();
  });
  expect(index.event(room.roomId, threadId)).toBeDefined();
  expect(readBodies(renderer)).not.toContain(obsolete);
  expect(readBodies(renderer)).toEqual([]);
  await act(async () => {
    redact(threadId);
    index.flush();
  });
  expect(readBodies(renderer)).toEqual([]);
  expect(original.replacingEvent()).toBeNull();
  expect(room.findEventById(threadId)).toBeUndefined();
  expect(persist).not.toHaveBeenCalled();
  expect(point).toHaveBeenCalledTimes(1);
});

it('highlights a listed root permalink when its first renderable row arrives', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) =>
    setTimeout(() => frame(16), 16)
  );
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const { mx, room } = makeReaderRoom();
  const root = placeholderRoot(room, 1);
  const thread = room.createThread('$root', root, [], false, true);
  expect(thread.rootEvent).toBe(root);
  expect(thread.events).toEqual([]);
  expect(room.findEventById('$root')).toBeUndefined();
  const initialized = deferred<void>();
  const initialize = vi.spyOn(thread, 'initialize').mockReturnValue(initialized.promise);
  const cache = deferred<undefined>();
  vi.mocked(loadThreadCachedSnapshot).mockReturnValueOnce(cache.promise);
  const context = vi.spyOn(mx, 'getEventTimeline');
  const scrollThreadEventIntoView = vi.fn(() => false);
  const noop = () => {};
  let highlight: string | undefined;
  let bodies: MatrixEvent[];
  function Harness() {
    const { session, timeline } = useRenderedThreadSession({
      mx,
      room,
      threadId: '$root',
      eventId: '$root',
    });
    const [focusItem, setFocusItem] = useState<RoomTimelineFocusItem>();
    useRoomFocusScrollController({
      alive: () => true,
      roomId: room.roomId,
      threadId: '$root',
      atBottomAnchorRef: useRef(null),
      scrollRef: useRef(null),
      scrollToBottomRef: useRef({ count: 0, smooth: false }),
      timelineAtLiveEnd: false,
      focusScrollResetToken: room.roomId,
      scrollToElement: () => false,
      scrollThreadEventIntoView,
      setAtBottom: noop,
      focusItem,
      setFocusItem,
      threadTargets: session.targets,
      pendingThreadOpenTick: session.snapshot.targetRevision,
      threadTimelineTick: session.snapshot.timelineRevision,
      threadEventIndexMapRef: timeline.threadEventIndexMapRef,
    });
    bodies = timeline.threadEvents;
    highlight = focusItem?.highlight ? focusItem.eventId : undefined;
    return null;
  }

  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<Harness />);
  });
  rendererCleanup.track(renderer);
  expect(initialize).toHaveBeenCalledOnce();
  expect(loadThreadCachedSnapshot).toHaveBeenCalledOnce();
  expect(bodies!).toEqual([]);
  for (let i = 0; i < 5; i += 1) {
    // Flush the viewport commit between frames so its next retry can run.
    // eslint-disable-next-line no-await-in-loop
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16);
    });
  }
  expect(highlight).toBeUndefined();
  expect(scrollThreadEventIntoView).not.toHaveBeenCalled();

  await act(async () => cache.resolve(undefined));
  expect(bodies!).toEqual([root]);
  expect(highlight).toBe('$root');
  expect(context).not.toHaveBeenCalled();

  await act(async () => {
    thread.initialEventsFetched = true;
    thread.replayEvents = null;
    thread.timelineSet.addEventsToTimeline(
      [threadMessage(room.roomId, '$reply', 2, { threadId: '$root' })],
      true,
      false,
      thread.liveTimeline,
      null
    );
    initialized.resolve();
  });
});

it('renders a permalink from a backward cache page without indexing it as a citation', async () => {
  const { mx, room } = makeReaderRoom();
  room.updateMyMembership('join');
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  const paginate = vi.spyOn(mx, 'paginateEventTimeline');
  const root = placeholderRoot(room, 0);
  const thread = room.createThread('$root', root, [], false);
  thread.initialEventsFetched = true;
  thread.replayEvents = null;
  thread.liveTimeline.setPaginationToken(null, Direction.Backward);
  vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(undefined);
  const index = threadLinkIndex(mx);
  index.record(root);
  index.record(threadMessage(room.roomId, '$other', 50));
  const permalink = `See https://matrix.to/#/${room.roomId}/$other`;
  const older = threadMessage(room.roomId, '$older', 40, { body: permalink, threadId: '$root' });
  markUncheckedLinkEvent(older.event);
  vi.mocked(loadThreadCachedPaginationSnapshot).mockResolvedValueOnce({
    status: 'cache-hit',
    events: [older],
    cachedPage: {
      events: [{ ...older.event, event_id: '$older', origin_server_ts: 40 }],
      hasMoreBefore: false,
    },
  });
  const endpoint = { roomId: room.roomId, threadId: '$other' };
  const view = await mountThreadSession({ mx, room });
  try {
    expect(view.bodies()).not.toContain(permalink);
    expect(index.connections(endpoint)).toEqual([]);
    await act(async () => view.paginateBack());
    expect(paginate).not.toHaveBeenCalled();
    expect(loadThreadCachedPaginationSnapshot).toHaveBeenCalledTimes(1);
    expect(view.bodies()).toContain(permalink);
    expect(room.findEventById('$older')).toBeUndefined();
    expect(index.event(room.roomId, '$older')).toBe(older);
    expect(index.connections(endpoint)).toEqual([]);
  } finally {
    view.unmount();
  }
});

it('keeps a citation first seen in a supplemental server page during a replay check', async () => {
  const { mx, room } = makeReaderRoom();
  room.updateMyMembership('join');
  const root = threadMessage(room.roomId, '$root', 1, { msgtype: 'm.notice' });
  vi.spyOn(room, 'findEventById').mockImplementation((id) => (id === '$root' ? root : undefined));
  vi.spyOn(mx, 'getEventTimeline').mockResolvedValue(room.getLiveTimeline());
  vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
  const permalink = `See https://matrix.to/#/${room.roomId}/$other`;
  const citation = threadMessage(room.roomId, '$citation', 2, {
    body: permalink,
    threadId: '$root',
  });
  vi.spyOn(mx, 'fetchRelations').mockImplementation(async (_room, id, rel) =>
    id === '$root' && rel !== RelationType.Reference
      ? { chunk: [citation.event as IEvent] }
      : { chunk: [] }
  );
  const index = threadLinkIndex(mx);
  index.record(root);
  index.record(threadMessage(room.roomId, '$other', 3));
  const endpoint = { roomId: room.roomId, threadId: '$other' };
  const expected = [{ evidence: [{ kind: 'reference', there: '$citation' }] }];
  const view = await mountThreadSession({ mx, room });
  try {
    expect(view.bodies()).toContain(permalink);
    expect(room.getThread('$root')).toBeNull();
    expect(room.findEventById('$citation')).toBeUndefined();
    expect(index.connections(endpoint)).toMatchObject(expected);
    expect(index.checkReplay(room.roomId, '$citation', new AbortController().signal)).toBeTypeOf(
      'function'
    );
    index.flush();
    expect(index.connections(endpoint)).toMatchObject(expected);
  } finally {
    view.unmount();
  }
});

const mockCursorConversion = (mx: ReturnType<typeof createClient>, held = true) => {
  const { promise, resolve } = deferred<void>();
  if (!held) resolve();
  vi.spyOn(mx, 'createMessagesRequest').mockImplementation(async (_roomId, token) => {
    await promise;
    return { chunk: [], start: `converted:${token}`, end: `converted:${token}` };
  });
  return resolve;
};

it.each([
  ['exhausted', false],
  ['failed offline', false],
  ['normal reconnect', false],
  ['normal reconnect', true],
  ['direct fallback drains', false],
  ['direct fallback exhausts', false],
] as const)(
  'reconciles the history boundary after %s (forward gap: %s)',
  async (mode, hasForwardGap) => {
    const failed = mode === 'failed offline' || mode === 'normal reconnect';
    const drains = mode === 'direct fallback drains';
    const singlePage = mode === 'direct fallback exhausts';
    const support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const { mx, room } = makeReaderRoom();
    const relations = vi.spyOn(mx, 'fetchRelations');
    if (failed) {
      relations.mockRejectedValue(new Error('Offline placeholder'));
      vi.spyOn(mx, 'paginateEventTimeline').mockRejectedValue(new Error('Offline placeholder'));
      vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(undefined);
    } else relations.mockResolvedValue({ chunk: [] });
    const message = {
      room_id: room.roomId,
      sender: '@reader:example.org',
      type: 'm.room.message',
    };
    const replyEvent: IEvent = {
      ...message,
      event_id: '$reply',
      origin_server_ts: 3,
      unsigned: {},
      content: {
        body: 'Placeholder reply',
        msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    };
    const reply = new MatrixEvent(replyEvent);
    const root = placeholderRoot(room, failed || drains || singlePage ? 2 : 1, replyEvent);
    const thread = room.createThread('$root', root, [], false);
    thread.initialEventsFetched = !failed && !drains && !singlePage;
    thread.replayEvents = null;
    const initialize = !thread.initialEventsFetched
      ? vi.spyOn(thread, 'initialize').mockRejectedValue(new Error('First page unavailable'))
      : undefined;
    const exhausted = thread.liveTimeline;
    thread.timelineSet.addEventsToTimeline([reply, root], true, false, exhausted, null);
    const finishConversion = mockCursorConversion(mx, failed);
    const { promise: drain, resolve: finishDrain } = deferred<void>();
    if (singlePage) {
      relations.mockResolvedValue({
        chunk: [
          replyEvent,
          {
            ...replyEvent,
            event_id: '$older',
            origin_server_ts: 2,
            content: { ...replyEvent.content, body: 'Older reply' },
          },
        ],
      });
      vi.spyOn(mx, 'paginateEventTimeline');
    } else if (drains) {
      vi.spyOn(mx, 'paginateEventTimeline').mockImplementation(async (timeline) => {
        if (!timeline.getPaginationToken(Direction.Backward)) {
          timeline.setPaginationToken('older-server-cursor', Direction.Backward);
          return true;
        }
        await drain;
        timeline.setPaginationToken(null, Direction.Backward);
        return false;
      });
    }
    const view = await mountThreadSession({ mx, room });
    try {
      if (singlePage) {
        const paginate = vi.mocked(mx.paginateEventTimeline);
        expect(paginate).toHaveBeenCalledExactlyOnceWith(exhausted, { backwards: true });
        await expect(paginate.mock.results[0]!.value).resolves.toBe(false);
        expect(thread.initialEventsFetched).toBe(false);
        expect(thread.liveTimeline.getPaginationToken(Direction.Backward)).toBeNull();
        expect(view.bodies()).toContain('Older reply');
        expect(view.backwardBoundaryConfirmed()).toBe(true);
        expect(view.showsOlder()).toBe(false);
        return;
      }
      if (drains) {
        expect(initialize).toHaveBeenCalledBefore(vi.mocked(mx.paginateEventTimeline));
        expect(thread.initialEventsFetched).toBe(false);
        expect(view.backwardToken()).toBe('older-server-cursor');
        expect(view.showsOlder()).toBe(true);
        await act(async () => finishDrain());
        expect(thread.initialEventsFetched).toBe(false);
        expect(thread.liveTimeline.getPaginationToken(Direction.Backward)).toBeNull();
        expect(view.showsOlder()).toBe(false);
        return;
      }
      expect(view.hasLoadError()).toBe(failed);
      if (mode === 'normal reconnect') {
        expect(view.sdkReady()).toBe(false);
        expect(view.tailLoaded()).toBe(false);
        view.requestLatestPin.mockClear();
        initialize?.mockRestore();
        vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(root.event);
        vi.mocked(mx.paginateEventTimeline).mockImplementation(async (timeline) => {
          timeline.setPaginationToken('executable-server-cursor', Direction.Backward);
          if (hasForwardGap) timeline.setPaginationToken('forward-cursor', Direction.Forward);
          return true;
        });
        await act(async () => {
          await thread.initialize();
        });
        expect(thread.initialEventsFetched).toBe(true);
        expect(view.sdkReady()).toBe(true);
        expect(view.tailLoaded()).toBe(!hasForwardGap);
        expect(view.requestLatestPin).not.toHaveBeenCalled();
        expect(view.backwardToken()).toBe('executable-server-cursor');
        expect(view.hasLoadError()).toBe(false);
        expect(view.showsOlder()).toBe(true);
        return;
      }
      expect(view.showsOlder()).toBe(false);
      exhausted.setPaginationToken('restored-cursor', Direction.Backward);
      view.switchTo('$root');
      expect(view.showsOlder()).toBe(!failed);

      await act(async () => room.resetLiveTimeline('limited-sync-back', 'limited-sync-forward'));
      if (failed) {
        // The raw sync token on the replacement window is not yet usable for relations.
        expect(thread.liveTimeline.getPaginationToken(Direction.Backward)).toBe(
          'limited-sync-back'
        );
        expect(view.hasLoadError()).toBe(true);
        expect(view.showsOlder()).toBe(false);
        await act(async () => finishConversion());
      }

      expect(thread.liveTimeline.getNeighbouringTimeline(Direction.Backward)).toBeNull();
      expect(thread.liveTimeline.getPaginationToken(Direction.Backward)).toBe(
        'converted:limited-sync-back'
      );
      expect(view.hasLoadError()).toBe(false);
      expect(view.showsOlder()).toBe(true);
    } finally {
      finishConversion();
      finishDrain();
      view.unmount();
      Thread.hasServerSideSupport = support;
    }
  }
);

it.each([
  ['same window', false],
  ['same window', true],
  ['replacement window', false],
] as const)(
  'exposes only a verified retry cursor after an initialized open fails (%s, forward gap: %s)',
  async (scenario, hasForwardGap) => {
    const support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const { mx, room } = makeReaderRoom();
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(undefined);
    const paginate = vi
      .spyOn(mx, 'paginateEventTimeline')
      .mockRejectedValueOnce(new Error('Offline'));
    const root = placeholderRoot(room, 0);
    const thread = room.createThread('$root', root, [], false);
    thread.initialEventsFetched = true;
    thread.replayEvents = null;
    const live = thread.liveTimeline;
    live.setPaginationToken('converted:older', Direction.Backward);
    if (hasForwardGap) live.setPaginationToken('newer', Direction.Forward);
    const finishConversion = mockCursorConversion(mx);

    const view = await mountThreadSession({ mx, room });
    try {
      expect(paginate).toHaveBeenCalledExactlyOnceWith(live, { backwards: true });
      expect(view.hasLoadError()).toBe(true);
      expect(view.canRetryLoad()).toBe(true);
      expect(view.showsOlder()).toBe(true);
      expect(view.sdkReady()).toBe(false);

      if (scenario === 'replacement window') {
        await act(async () => room.resetLiveTimeline('limited-sync-back', 'limited-sync-forward'));
        expect(thread.liveTimeline).not.toBe(live);
        expect(view.backwardToken()).toBe('limited-sync-back');
        expect(view.hasLoadError()).toBe(true);
        expect(view.canRetryLoad()).toBe(false);
        expect(view.showsOlder()).toBe(false);

        await act(async () => finishConversion());
        // The forward cursor belongs to the old segment, not the replacement live tail.
        expect(live.getPaginationToken(Direction.Forward)).toBe('converted:limited-sync-forward');
        expect(thread.liveTimeline.getPaginationToken(Direction.Forward)).toBeNull();
        expect(view.backwardToken()).toBe('converted:limited-sync-back');
        expect(view.tailLoaded()).toBe(true);
        expect(view.hasLoadError()).toBe(false);
        expect(view.showsOlder()).toBe(true);
        expect(paginate).toHaveBeenCalledOnce();
      } else {
        // Initialization is already complete, so a manual page must recover the same window.
        expect(thread.initialize()).toBeUndefined();
        paginate.mockImplementationOnce(async (timeline) => {
          timeline.setPaginationToken(null, Direction.Backward);
          return false;
        });
        await act(async () => view.paginateBack());

        expect(paginate).toHaveBeenNthCalledWith(
          2,
          live,
          expect.objectContaining({ backwards: true })
        );
        expect(thread.liveTimeline).toBe(live);
        expect(view.hasLoadError()).toBe(false);
        expect(view.canRetryLoad()).toBe(false);
        expect(view.tailLoaded()).toBe(!hasForwardGap);
        expect(view.backwardBoundaryConfirmed()).toBe(true);
        expect(view.showsOlder()).toBe(false);
      }
      expect(view.sdkReady()).toBe(true);
      expect(view.requestLatestPin).not.toHaveBeenCalled();
    } finally {
      finishConversion();
      view.unmount();
      Thread.hasServerSideSupport = support;
    }
  }
);

it.each([true, false])(
  'counts a loaded silent reply that has no projected row (first page loaded: %s)',
  async (initialized) => {
    const support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const { mx, room } = makeReaderRoom();
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    const message = { room_id: room.roomId, sender: room.myUserId, type: 'm.room.message' };
    const reply = new MatrixEvent({
      ...message,
      event_id: '$reply',
      origin_server_ts: 2,
      content: {
        msgtype: 'm.text',
        body: 'Placeholder reply',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    });
    const silent = new MatrixEvent({
      ...message,
      event_id: '$silent',
      origin_server_ts: 3,
      type: SILENT_SCHEDULE_RUN_EVENT_TYPE,
      content: {
        body: 'Placeholder silent run',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    });
    const root = placeholderRoot(room, 2, reply.event);
    const thread = room.createThread('$root', root, [], false);
    thread.initialEventsFetched = initialized;
    // Leave SDK initialization in flight while the complete sync seed is already on screen.
    const firstPage = initialized ? undefined : deferred<void>();
    if (firstPage) vi.spyOn(thread, 'initialize').mockReturnValue(firstPage.promise);
    thread.replayEvents = null;
    thread.timelineSet.addEventsToTimeline(
      [silent, reply, root],
      true,
      false,
      thread.liveTimeline,
      null
    );

    const view = await mountThreadSession({ mx, room });
    try {
      expect(thread.initialEventsFetched).toBe(initialized);
      expect(thread.liveTimeline.getEvents()).toContain(silent);
      expect(root.getUnsigned()['m.relations']?.['m.thread']?.count).toBe(2);
      expect(view.bodies()).toEqual(['Placeholder root', 'Placeholder reply']);
      expect(view.hasLoadError()).toBe(false);
      expect(view.showsOlder()).toBe(false);
    } finally {
      view.unmount();
      firstPage?.resolve();
      Thread.hasServerSideSupport = support;
    }
  }
);

const hiddenRootCases = [
  ['no model', 404],
  ['empty model', 404],
  ['newer reply in sync', 404],
  ['SDK page available', 404],
  ['no model', 403],
  ['empty model', 403],
  ['newer reply in sync', 403],
] as const;

it.each(hiddenRootCases)(
  'shows a readable permalink to a hidden root with %s (history HTTP %i)',
  async (mode, historyStatus) => {
    const sdkPageAvailable = mode === 'SDK page available';
    const newerInSync = mode === 'newer reply in sync' || sdkPageAvailable;
    const sender = '@alice:example.org';
    const roomId = '!room:example.org';
    const older = {
      event_id: '$reply',
      room_id: roomId,
      sender,
      type: 'm.room.message',
      origin_server_ts: 1,
      content: {
        body: 'Readable reply',
        msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    };
    const newer = {
      ...older,
      event_id: '$newer',
      origin_server_ts: 2,
      content: { ...older.content, body: 'Newer reply' },
    };
    const requestPaths: string[] = [];
    const mx = createClient({
      baseUrl: 'https://example.org',
      userId: '@reader:example.org',
      timelineSupport: true,
      fetchFn: async (input) => {
        const path = decodeURIComponent(new URL(String(input)).pathname);
        requestPaths.push(path);
        const body = path.endsWith('/event/$reply')
          ? older
          : path.endsWith('/context/$reply')
            ? {
                event: older,
                events_before: [],
                events_after: [],
                state: [],
                start: 'before',
                end: 'after',
              }
            : sdkPageAvailable && path.endsWith('/relations/$root')
              ? { chunk: [newer, older] }
              : undefined;
        const errcode = historyStatus === 403 ? 'M_FORBIDDEN' : 'M_NOT_FOUND';
        return new Response(JSON.stringify(body ?? { errcode }), {
          status: body ? 200 : historyStatus,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    const room = new Room(roomId, mx, '@reader:example.org', { timelineSupport: true });
    mx.store.storeRoom(room);
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    if (sdkPageAvailable) {
      vi.mocked(loadThreadCachedSnapshot).mockRejectedValue(new Error('Cache unavailable'));
    } else vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
    const support = Thread.hasServerSideSupport;
    const forwardSupport = Thread.hasServerSideFwdPaginationSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    Thread.hasServerSideFwdPaginationSupport = FeatureSupport.Stable;
    let view: Awaited<ReturnType<typeof mountThreadSession>> | undefined;
    try {
      if (newerInSync) {
        await room.addLiveEvents([new MatrixEvent(structuredClone(newer))], { addToState: false });
      } else if (mode === 'empty model') {
        room.createThread('$root', undefined, [], false, true);
      }
      const thread = room.getThread('$root');
      expect(thread?.events.map((event) => event.getId()) ?? []).toEqual(
        newerInSync ? ['$newer'] : []
      );
      expect(thread?.rootEvent).toBeUndefined();
      view = await mountThreadSession({ mx, room, eventId: '$reply' });
      if (thread) {
        expect(requestPaths.some((path) => path.endsWith('/relations/$root'))).toBe(true);
      }
      expect(view.bodies()).toEqual(
        newerInSync ? ['Readable reply', 'Newer reply'] : ['Readable reply']
      );
      expect(view.highlight()).toBe('$reply');
      expect(room.getThread('$root')).toBe(thread);
      expect(view.tailLoaded()).toBe(newerInSync);
      if (sdkPageAvailable) {
        expect(loadThreadCachedSnapshot).toHaveBeenCalled();
        expect(view.firstTargetIndex()).toBe(0);
        expect(thread?.events.map((event) => event.getId())).toEqual(['$reply', '$newer']);
        expect(view.history()).toBe('$reply $newer');
        expect(requestPaths.some((path) => path.endsWith('/event/$reply'))).toBe(false);
        return;
      }
      if (newerInSync) {
        expect(requestPaths.some((path) => path.endsWith('/context/$reply'))).toBe(true);
      }
      expect(view.history()).toBe(newerInSync ? '$newer' : '');
      expect(requestPaths.some((path) => path.endsWith('/event/$reply'))).toBe(true);
      expect(room.getTimelineForEvent('$reply')).toBeNull();
      expect(thread?.findEventById('$reply')).toBeUndefined();

      if (newerInSync) {
        await act(() =>
          room.addLiveEvents([new MatrixEvent(structuredClone(older))], { addToState: false })
        );
        expect(thread?.findEventById('$reply')).toBeDefined();
        expect(view.history()).toBe('$reply $newer');
        expect(view.bodies()).toEqual(['Readable reply', 'Newer reply']);
      }

      const redaction = mx.getEventMapper()({
        event_id: '$redaction',
        room_id: room.roomId,
        sender,
        type: 'm.room.redaction',
        origin_server_ts: 3,
        redacts: '$reply',
        content: {},
      });
      await act(() => room.addLiveEvents([redaction], { addToState: false }));

      expect(view.bodies()).not.toContain('Readable reply');
      expect(room.findEventById('$reply')?.isRedacted()).toBe(true);
      expect(room.findEventById('$root')).toBeUndefined();
      if (mode !== 'empty model') expect(room.getThread('$root')).toBe(thread);
      expect(view.tailLoaded()).toBe(newerInSync);
    } finally {
      await view?.unmount();
      Thread.hasServerSideSupport = support;
      Thread.hasServerSideFwdPaginationSupport = forwardSupport;
    }
    expect(room.getKnownEvent('$reply')).toBeUndefined();
  }
);

it.each(['pending', 'missed'] as const)(
  "renders SDK-loaded replies while the open's history refresh stalls and storage is %s",
  async (storage) => {
    const support = Thread.hasServerSideSupport;
    const forwardSupport = Thread.hasServerSideFwdPaginationSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    Thread.hasServerSideFwdPaginationSupport = FeatureSupport.Stable;
    let view: Awaited<ReturnType<typeof mountThreadSession>> | undefined;
    try {
      const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
      const room = new Room('!room:example.org', mx, '@alice:example.org', {
        timelineSupport: true,
      });
      mx.store.storeRoom(room);
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
      const rawRoot = {
        unsigned: {},
        event_id: '$root',
        room_id: room.roomId,
        sender: '@alice:example.org',
        type: 'm.room.message',
        origin_server_ts: 1,
        content: { body: 'Root', msgtype: 'm.text' },
      };
      const sidecar = (name: string) => ({
        url: `mxc://example.org/${name}`,
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      });
      const rawReplies = [2, 3].map((index) => ({
        ...rawRoot,
        event_id: `$reply-${index}`,
        origin_server_ts: index * 10,
        content: {
          body: `Reply ${index}`,
          msgtype: 'm.text',
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
          ...(index === 3 ? sidecar('recent') : {}),
        },
      }));
      const olderReply = {
        ...rawReplies[0]!,
        event_id: '$older',
        origin_server_ts: 15,
        content: { ...rawReplies[0]!.content, ...sidecar('older'), body: 'Older reply' },
      };
      rawRoot.unsigned = {
        'm.relations': {
          'm.thread': { count: 2, current_user_participated: true, latest_event: rawReplies[1] },
        },
      };
      const root = new MatrixEvent(rawRoot);
      vi.spyOn(room, 'findEventById').mockImplementation((id) =>
        id === '$root' ? root : undefined
      );
      const thread = room.createThread('$root', root, [], false);
      thread.initialEventsFetched = true;
      thread.replayEvents = null;
      thread.timelineSet.addEventsToTimeline([root], true, false, thread.liveTimeline, null);
      // Cold start on iOS: the reply page arrives late, the SDK then indexes every reply,
      // and the open's next history page stays queued behind background thread fetches.
      const replyPage = deferred<object>();
      const historyPage = deferred<object>();
      vi.spyOn(mx, 'fetchRelations').mockImplementation(((
        _roomId: string,
        _eventId: string,
        rel: RelationType | null,
        _type: unknown,
        opts?: { dir?: Direction; from?: string }
      ) =>
        rel === RelationType.Reference
          ? Promise.resolve({ chunk: [] })
          : opts?.dir === Direction.Backward && !opts.from
            ? replyPage.promise
            : opts?.from === 'older'
              ? historyPage.promise
              : new Promise(() => {})) as never);
      if (storage === 'missed')
        vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(undefined);

      view = await mountThreadSession({ mx, room });
      expect(view.bodies()).not.toContain('Reply 2');
      expect(view.tailLoaded()).toBe(false);
      await act(async () =>
        replyPage.resolve({ chunk: [...rawReplies].reverse(), next_batch: 'older' })
      );

      expect(thread.events.map((event) => event.getId()).sort()).toEqual([
        '$reply-2',
        '$reply-3',
        '$root',
      ]);
      expect(mx.fetchRelations).toHaveBeenCalledWith(
        room.roomId,
        '$root',
        null,
        null,
        expect.objectContaining({ dir: Direction.Backward, from: 'older' })
      );
      expect(view.bodies()).toEqual(['Root', 'Reply 2', 'Reply 3']);
      expect(view.tailLoaded()).toBe(true);

      const warmed = () =>
        vi
          .mocked(hydrateCachedLongText)
          .mock.calls.flatMap(([, source, signal]) => (signal ? [source.mxcUri] : []));
      await vi.waitFor(() => expect(warmed()).toContain('mxc://example.org/recent'));
      expect(warmed()).not.toContain('mxc://example.org/older');
      await act(async () => historyPage.resolve({ chunk: [olderReply] }));
      expect(view.bodies()).toEqual(['Root', 'Older reply', 'Reply 2', 'Reply 3']);
      await vi.waitFor(() => expect(warmed()).toContain('mxc://example.org/older'));
    } finally {
      await view?.unmount();
      Thread.hasServerSideSupport = support;
      Thread.hasServerSideFwdPaginationSupport = forwardSupport;
    }
  }
);

it.each(['reply', 'root', 'first-page-reply', 'pending-bootstrap'] as const)(
  'renders the available %s through the real render hook while storage stays pending',
  async (mode) => {
    const support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport =
      mode === 'first-page-reply' || mode === 'pending-bootstrap'
        ? FeatureSupport.Stable
        : FeatureSupport.None;
    const mx = createClient({
      baseUrl: 'https://example.org',
      userId: '@alice:example.org',
    });
    const room = new Room('!room:example.org', mx, '@alice:example.org', { timelineSupport: true });
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const rawRoot = {
      unsigned: {},
      event_id: '$root',
      room_id: room.roomId,
      sender: '@alice:example.org',
      type: 'm.room.message',
      origin_server_ts: 1,
      content: { body: 'Root', msgtype: 'm.text' },
    };
    const root = new MatrixEvent(rawRoot);
    const rawReply = {
      ...rawRoot,
      event_id: '$reply',
      origin_server_ts: 2,
      content: {
        body: 'Fetched reply',
        msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    };
    const reply = new MatrixEvent(rawReply);
    vi.spyOn(mx, 'fetchRoomEvent').mockImplementation(() =>
      mode === 'pending-bootstrap' ? new Promise(() => {}) : Promise.resolve(rawRoot)
    );
    // The fallback page never answers, so a rendered reply comes from the SDK's timeline.
    const relations = vi
      .spyOn(mx, 'fetchRelations')
      .mockImplementation((_roomId, _eventId, rel) =>
        rel === RelationType.Reference ? Promise.resolve({ chunk: [] }) : new Promise(() => {})
      );
    vi.spyOn(room, 'findEventById').mockImplementation((id) => (id === '$root' ? root : undefined));
    const thread =
      mode === 'reply' || mode === 'pending-bootstrap'
        ? room.createThread('$root', root, [], false)
        : undefined;
    vi.spyOn(mx, 'paginateEventTimeline').mockImplementation(async (timeline) => {
      if (mode === 'first-page-reply') {
        // The open's first page goes into the live timeline of the thread it created, root first.
        timeline.getTimelineSet().addEventsToTimeline([reply, root], true, false, timeline, null);
        return false;
      }
      if (!thread) return new Promise<boolean>(() => {});
      // The first page fills the timeline directly, without Thread.NewReply.
      thread.timelineSet.addEventsToTimeline([reply], true, false, thread.liveTimeline, null);
      return false;
    });
    vi.spyOn(mx, 'getEventTimeline').mockResolvedValue(room.getLiveTimeline());
    const persist = vi.fn();
    const beginCacheWrite = () => persist;
    let renderer!: ReactTestRenderer;
    let sdkReady = false;
    let cacheHydrated = false;
    function Harness() {
      const { session, timeline } = useRenderedThreadSession({
        mx,
        room,
        threadId: '$root',
        eventId: mode !== 'root' ? '$reply' : undefined,
        beginCacheWrite,
      });
      sdkReady = session.snapshot.open.sdkReady;
      cacheHydrated = session.snapshot.open.initialCacheHydrated;
      return <>{renderBodies(timeline.threadEvents)}</>;
    }
    try {
      await act(async () => {
        renderer = create(<Harness />);
      });
      expect(vi.mocked(loadThreadCachedSnapshot)).toHaveBeenCalled();
      if (mode === 'first-page-reply') {
        expect(room.getThread('$root')!.events).toEqual([root, reply]);
        // The live timeline holds a reply, so no fallback page is needed.
        expect(
          relations.mock.calls.filter(([, , relation]) => relation !== RelationType.Reference)
        ).toEqual([]);
      }
      if (mode === 'pending-bootstrap') {
        // The open waits for the SDK's own initialization, whose root request never returns.
        expect(mx.paginateEventTimeline).not.toHaveBeenCalled();
        await act(async () => {
          thread!.timelineSet.addEventsToTimeline([reply], true, false, thread!.liveTimeline, null);
        });
        expect(sdkReady).toBe(false);
        expect(cacheHydrated).toBe(false);
      }
      if (thread) expect(thread.events).toContain(reply);
      expect(readBodies(renderer)).toContain(mode !== 'root' ? 'Fetched reply' : 'Root');
    } finally {
      if (renderer) act(() => renderer.unmount());
      Thread.hasServerSideSupport = support;
    }
  }
);

describe('the first paint of a thread', () => {
  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  // Roots the client knows only from their cards: two replies each on the server, none here. As
  // notices they are no standalone roots, so the SDK bootstrap renders the relations fallback.
  const setup = (mode: 'gap' | 'sdk' | 'seed' | 'seed with silent replies' = 'gap') => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
    const room = new Room('!room:example.org', mx, '@alice:example.org', { timelineSupport: true });
    mx.store.storeRoom(room);
    const silentReplyCount = mode === 'seed with silent replies' ? 10 : 0;
    const makeRoot = (id: string) =>
      threadMessage(room.roomId, id, 1, {
        sender: '@alice:example.org',
        body: `Root ${id}`,
        msgtype: 'm.notice',
        unsigned: {
          'm.relations': { 'm.thread': { count: id === '$root' ? 2 + silentReplyCount : 2 } },
        },
      });
    const roots = new Map(['$root', '$other'].map((id) => [id, makeRoot(id)]));
    vi.spyOn(room, 'findEventById').mockImplementation((id) => roots.get(id));
    vi.spyOn(mx, 'getEventTimeline').mockResolvedValue(room.getLiveTimeline());
    const replies = [3, 2].map((ts) => ({
      event_id: `$reply-${ts}`,
      room_id: room.roomId,
      sender: '@mindroom_dev:example.org',
      type: 'm.room.message',
      origin_server_ts: ts,
      unsigned: {},
      content: {
        body: `Reply ${ts}`,
        msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
        ...(ts === 2
          ? {
              url: 'mxc://example.org/long',
              info: { mimetype: 'application/json' },
              'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
            }
          : {}),
      },
    }));
    const page = deferred<Awaited<ReturnType<typeof mx.fetchRelations>>>();
    const answer = () => page.resolve({ chunk: replies });
    const relations = vi
      .spyOn(mx, 'fetchRelations')
      .mockImplementation((_roomId, eventId, rel) =>
        rel === RelationType.Reference
          ? Promise.resolve({ chunk: [] })
          : eventId === '$root'
            ? page.promise
            : new Promise(() => {})
      );
    if (mode === 'gap') vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
    else {
      const root = roots.get('$root')!;
      const newest = new MatrixEvent(replies[0]);
      const long = replies[1]!;
      if (mode === 'sdk') {
        vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
        const thread = room.createThread('$root', root, [], false, true);
        thread.initialEventsFetched = true;
        const plain = threadMessage(room.roomId, long.event_id, 2, {
          threadId: '$root',
          sender: long.sender,
          body: 'Reply 2',
        });
        thread.timelineSet.addEventsToTimeline(
          [newest, plain, root],
          true,
          false,
          thread.liveTimeline,
          null
        );
        thread.liveTimeline.setPaginationToken('older', Direction.Backward);
        const roomSet = room.getUnfilteredTimelineSet();
        roomSet.relations.aggregateChildEvent(
          new MatrixEvent({
            ...long,
            event_id: '$edit',
            origin_server_ts: 4,
            content: {
              'm.new_content': long.content,
              'm.relates_to': { rel_type: 'm.replace', event_id: plain.getId() },
            },
          }),
          roomSet
        );
      } else {
        room
          .getUnfilteredTimelineSet()
          .addEventsToTimeline([newest, root], true, false, room.getLiveTimeline(), null);
        // The server counts these replies, but the renderer hides the trusted agent's wakes.
        const silentReplies = Array.from(
          { length: silentReplyCount },
          (_, index) =>
            new MatrixEvent({
              ...newest.event,
              event_id: `$silent-${index}`,
              origin_server_ts: newest.getTs() + index + 1,
              content: { ...newest.getContent(), 'io.mindroom.silent_scheduled': true },
            })
        );
        saveThreadOpenSeedSnapshot(room, '$root', [new MatrixEvent(long), ...silentReplies]);
      }
    }
    const sidecar = deferred<Record<string, unknown>>();
    const finishSidecar = () => sidecar.resolve({});
    vi.mocked(hydrateCachedLongText).mockReturnValue(sidecar.promise);
    return {
      mx,
      room,
      answer,
      finishSidecar,
      sidecar,
      relations,
      source: getLongTextSource(replies[1]!.content)!,
    };
  };

  const deferUntilAfterFrame = () => {
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) =>
      setTimeout(() => frame(16), 16)
    );
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  };

  const addPrewarmedReply = (room: Room) => {
    const seed = getThreadOpenSeedSnapshot(room, '$root');
    saveThreadOpenSeedSnapshot(room, '$root', [
      ...seed,
      threadMessage(room.roomId, '$prewarmed', 1.5, { threadId: '$root', body: 'Prewarmed' }),
    ]);
  };

  it('reads a longer seed that arrives in the deferred open frame', async () => {
    vi.useFakeTimers();
    deferUntilAfterFrame();
    const { mx, room, source } = setup('seed');
    await hydrateLongTextSource(
      source,
      async () => JSON.stringify({ msgtype: 'm.text', body: 'Full reply' }),
      mx
    );
    const view = await mountThreadSession({ mx, room, deferWork: true });
    await tick(16);
    expect(loadThreadCachedSnapshot).not.toHaveBeenCalled();
    expect(view.bodies()).not.toContain('Prewarmed');
    addPrewarmedReply(room);
    await tick(1);
    expect(view.bodies()).toEqual(['Root $root', 'Prewarmed', 'Reply 2', 'Reply 3']);
  });

  it('holds the paint until the relations page is in and its long reply has loaded', async () => {
    const { mx, room, answer, finishSidecar } = setup();
    const view = await mountThreadSession({ mx, room });
    expect(view.bodies()).toEqual([]);
    await act(async () => answer());
    expect(view.bodies()).toEqual([]);
    expect(vi.mocked(hydrateCachedLongText).mock.calls[0]?.[1].mxcUri).toBe(
      'mxc://example.org/long'
    );
    await act(async () => finishSidecar());
    expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
  });

  it.each([
    ['sdk', false],
    ['seed', false],
    ['seed', true],
    ['seed with silent replies', true],
  ] as const)(
    'holds a gap-free %s paint for its cold tail (deferred: %s)',
    async (mode, deferWork) => {
      const { mx, room, finishSidecar, relations } = setup(mode);
      vi.useFakeTimers();
      if (deferWork) deferUntilAfterFrame();
      const view = await mountThreadSession({ mx, room, deferWork });
      expect(view.firstPaintHeld()).toBe(true);
      expect(view.bodies()).toEqual([]);
      if (deferWork) {
        await tick(16);
        expect(hydrateCachedLongText).not.toHaveBeenCalled();
        expect(view.bodies()).toEqual([]);
        addPrewarmedReply(room);
        await tick(1);
      }
      expect(loadThreadCachedSnapshot).toHaveBeenCalled();
      expect(
        relations.mock.calls.some(([, id, rel]) => id === '$root' && rel !== RelationType.Reference)
      ).toBe(true);
      expect(hydrateCachedLongText).toHaveBeenCalledExactlyOnceWith(
        mx,
        expect.objectContaining({
          mxcUri: 'mxc://example.org/long',
          owner: expect.objectContaining({ revisionId: mode === 'sdk' ? '$edit' : '' }),
        })
      );
      expect(view.bodies()).toEqual([]);
      await act(async () => finishSidecar());
      expect(view.firstPaintHeld()).toBe(false);
      expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
    }
  );

  it('paints a gap-free seed immediately when the parsed tail is warm', async () => {
    const { mx, room, source } = setup('seed');
    await hydrateLongTextSource(
      source,
      async () => JSON.stringify({ msgtype: 'm.text', body: 'Full reply' }),
      mx
    );
    const view = await mountThreadSession({ mx, room });
    expect(view.firstPaintHeld()).toBe(false);
    expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
    expect(hydrateCachedLongText).not.toHaveBeenCalled();
  });

  it.each(['fails', 'hangs'] as const)(
    'paints a gap-free seed if the sidecar %s',
    async (failure) => {
      vi.useFakeTimers();
      const { mx, room, sidecar } = setup('seed');
      const view = await mountThreadSession({ mx, room });
      await tick(THREAD_FIRST_PAINT_CAP_MS - 1);
      expect(view.bodies()).toEqual([]);
      if (failure === 'fails')
        await act(async () => sidecar.reject(new Error('Sidecar unavailable')));
      else await tick(1);
      expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
      expect(hydrateCachedLongText).toHaveBeenCalledTimes(1);
    }
  );

  it('warms loaded rows without holding a targeted paint and aborts when leaving', async () => {
    const { mx, room, answer, finishSidecar } = setup();
    const view = await mountThreadSession({ mx, room, eventId: '$root' });
    try {
      await act(async () => answer());
      expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
      await vi.waitFor(() => expect(hydrateCachedLongText).toHaveBeenCalled());
      const signal = vi.mocked(hydrateCachedLongText).mock.calls[0]?.[2];
      expect(signal?.aborted).toBe(false);
      await view.switchTo('$other');
      expect(signal?.aborted).toBe(true);
    } finally {
      await view.unmount();
      finishSidecar();
    }
  });

  it.each(['gap', 'seed'] as const)(
    'does not let the thread it left release the hold of the thread it switched to (%s)',
    async (mode) => {
      vi.useFakeTimers();
      const { mx, room, answer, finishSidecar } = setup(mode);
      const view = await mountThreadSession({ mx, room });
      if (mode === 'gap') await act(async () => answer());
      expect(vi.mocked(hydrateCachedLongText)).toHaveBeenCalledTimes(1);
      expect(view.bodies()).toEqual([]);
      await view.switchTo('$other');
      await act(async () => finishSidecar());
      expect(view.bodies()).toEqual([]);
      // Its own cap lets it paint what it has.
      await tick(THREAD_FIRST_PAINT_CAP_MS);
      expect(view.bodies()).toEqual(['Root $other']);
    }
  );

  it.each(['gap', 'seed'] as const)(
    'publishes nothing when the view unmounts while the long reply loads (%s)',
    async (mode) => {
      vi.useFakeTimers();
      const { mx, room, answer, finishSidecar } = setup(mode);
      const errors = vi.spyOn(console, 'error');
      const view = await mountThreadSession({ mx, room });
      if (mode === 'gap') await act(async () => answer());
      expect(vi.mocked(hydrateCachedLongText)).toHaveBeenCalledTimes(1);
      expect(view.bodies()).toEqual([]);
      await view.unmount();
      await act(async () => finishSidecar());
      await tick(THREAD_FIRST_PAINT_CAP_MS);
      expect(errors).not.toHaveBeenCalled();
    }
  );
});
