// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import {
  createClient,
  MatrixEvent,
  ReceiptType,
  RelationType,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { assert, expect, it, onTestFinished, vi } from 'vitest';
import { getUnreadThreadReply, isUnreadWorthyReply } from '../event-store/threads/roomThreadList';
import { getThreadReplyEventsForRoot } from '../event-store/threads/threadUtils';
import { keepUnthreadedReceiptEvents } from '../matrix/receiptReadTs';
import { clearThreadReceiptTargets } from '../matrix/threadReceiptTargets';
import type { ThreadTargetCommands } from '../threads/open/threadSessionTypes';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../matrix/protocol/silentScheduleRun';
import { foldTimelineRowContexts, timelineRow } from './timelineRowFold';
import { viewThreadTurnFolds } from './threadTurnFolds';
import { projectThreadSilentRuns, type ThreadSilentRunProjection } from './useThreadSilentRuns';
import { useThreadJumpToUnread } from './threadJumpToUnread';
import { getUnreadThreadOpeningRow } from './threadOpeningReply';
import { projectThreadUnreadAtOpen, useThreadUnreadAtOpen } from './threadUnreadAtOpen';

const roomId = '!garden:example.org';
const viewer = '@reader:example.org';
const rootId = '$root';
const message = (
  id: string,
  ts: number,
  content: Record<string, unknown> = {},
  sender = '@writer:example.org'
) =>
  new MatrixEvent({
    event_id: id,
    room_id: roomId,
    origin_server_ts: ts,
    sender,
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: id,
      'm.relates_to': { rel_type: RelationType.Thread, event_id: rootId },
      ...content,
    },
  });
const finish = (id: string, ts: number, body = 'Ready', sender?: string) =>
  message(
    `$finish-${id}-${ts}`,
    ts,
    {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: id },
      'm.new_content': { msgtype: 'm.text', body, 'io.mindroom.stream_status': 'completed' },
    },
    sender
  );

const isHidden = (event: MatrixEvent) => event.getId() === '$hidden';
const projectQuietUnread = (rows: MatrixEvent[], projection: ThreadSilentRunProjection) =>
  projectThreadUnreadAtOpen(
    {
      covered: true,
      candidates: new Map(rows.map((row) => [row.getId()!, { row, atOpen: true }])),
      splitGroupBefore: () => false,
    },
    isHidden,
    undefined,
    { projection, rowIndexes: new Map(projection.rows.map((row, index) => [row.getId()!, index])) }
  );
const quietContexts = (projection: ThreadSilentRunProjection, unreadDividerId?: string) =>
  foldTimelineRowContexts({
    indexes: projection.rows.map((_, index) => index),
    getEvent: (index) => projection.rows[index],
    getRow: (event) => timelineRow(event, { membershipFolds: projection.view }),
    unreadDividerId,
  });
type Rows = {
  rows: MatrixEvent[];
  hasOlder: boolean;
  revision: string;
  hasTail?: boolean;
  hasSyncGap?: boolean;
};

const fixture = (withThread = true) => {
  const client = createClient({ baseUrl: 'https://example.org', userId: viewer });
  const room = new Room(roomId, client, viewer);
  client.reEmitter.reEmit(room, [RoomEvent.Receipt]);
  onTestFinished(keepUnthreadedReceiptEvents(client));
  const thread = withThread
    ? room.createThread(rootId, message(rootId, 1, { 'm.relates_to': undefined }), [], false)
    : null;
  const read = (
    eventId: string,
    ts: number,
    scope: string | null = rootId,
    type = ReceiptType.Read
  ) =>
    room.addReceipt(
      new MatrixEvent({
        type: 'm.receipt',
        room_id: roomId,
        content: {
          [eventId]: { [type]: { [viewer]: { ts, thread_id: scope ?? undefined } } },
        },
      })
    );
  const useOpening = ({ rows, hasOlder, revision, hasTail = true, hasSyncGap = false }: Rows) => {
    const evidence = useThreadUnreadAtOpen({
      room,
      threadId: rootId,
      thread,
      viewerId: viewer,
      viewKey: rootId,
      tail: hasTail && (hasSyncGap ? 'sdk' : true),
      ownEvents: rows,
      replies: getThreadReplyEventsForRoot(rows, rootId),
      hasOlder,
      revision,
    });
    return projectThreadUnreadAtOpen(evidence, isHidden);
  };
  const render = (rows: MatrixEvent[], hasOlder = true) =>
    renderHook<ReturnType<typeof useOpening>, Rows>(useOpening, {
      initialProps: { rows, hasOlder, revision: '0' },
    });
  return { client, room, thread, read, render, useOpening };
};

it('hands opening unread past a closed ordinary turn to a later arrival', () => {
  const evidence = {
    candidates: new Map([
      ['$closed', { row: message('$closed', 20), atOpen: true }],
      ['$arrived', { row: message('$arrived', 30), atOpen: false }],
    ]),
    covered: true,
    splitGroupBefore: () => false,
  };
  const folds = viewThreadTurnFolds([{ hiddenIds: ['$break', '$closed'], count: 2 }], () => false);
  expect(projectThreadUnreadAtOpen(evidence, isHidden, folds)).toEqual({
    candidateId: '$arrived',
    covered: true,
  });
});

it.each([false, true])(
  'jumps to the stable unread member rather than its divider row (quiet=%s)',
  async (quiet) => {
    const firstUnread = message('$unread-member', 20);
    const scheduled = projectThreadUnreadAtOpen(
      {
        candidates: new Map([['$unread-member', { row: firstUnread, atOpen: true }]]),
        covered: true,
        splitGroupBefore: () => false,
      },
      () => false,
      viewThreadTurnFolds(
        [
          {
            hiddenIds: ['$break', '$unread-member'],
            count: 2,
            scheduled: { firstTs: 10, lastTs: 20 },
          },
        ],
        () => false
      )
    );
    const unread = quiet
      ? { candidateId: '$unread-member', dividerId: '$break', covered: true, quiet }
      : scheduled;
    const scrollElement = document.createElement('div');
    document.body.append(scrollElement);
    onTestFinished(() => scrollElement.remove());
    Object.defineProperty(scrollElement, 'clientHeight', { value: 500 });
    const unreadMarker = document.createElement('div');
    scrollElement.append(unreadMarker);
    let markerTop = -20;
    vi.spyOn(unreadMarker, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(0, markerTop, 100, 20)
    );
    const unreadMarkerRef = { current: unreadMarker };
    const queue = vi.fn<ThreadTargetCommands['queue']>();
    const { result } = renderHook(() =>
      useThreadJumpToUnread({
        visit: 'scheduled',
        threadId: rootId,
        bare: true,
        active: true,
        unread,
        unreadMarkerRef,
        scrollElement,
        range: { startIndex: 10, endIndex: 15 },
        indexOf: (id) => (id === '$break' ? 10 : 11),
        queue,
      })
    );
    expect(result.current.shown).toBe(true);
    await act(() => result.current.jump());
    expect(queue.mock.calls[0]?.[0].eventId).toBe('$unread-member');
    expect(queue.mock.calls[0]?.[0].preserveFold).toBe(quiet || undefined);
    expect(scheduled).toEqual({
      candidateId: '$unread-member',
      dividerId: '$break',
      covered: true,
    });

    markerTop = 5;
    act(() => {
      scrollElement.dispatchEvent(new Event('scroll'));
    });
    expect(result.current.shown).toBe(false);
  }
);

it('chooses the first eligible reply even when a different reply produces the badge', () => {
  const { thread, read, render } = fixture();
  const early = message('$early', 8);
  const later = message('$later', 9);
  early.makeReplaced(finish('$early', 11));
  later.makeReplaced(finish('$later', 12));
  const rows = [
    message('$read', 2),
    message('$own', 3, {}, viewer),
    message('$title', 4, { msgtype: 'm.notice', 'io.mindroom.thread_summary': true }),
    message('$edit', 5, { 'm.relates_to': { rel_type: RelationType.Replace, event_id: '$own' } }),
    message('$hidden', 6),
    early,
    later,
  ];
  assert(thread);
  vi.spyOn(thread, 'events', 'get').mockReturnValue(rows);
  // A main-timeline receipt, even on a reply, does not read the thread.
  read('$later', 15, 'main');
  read('$read', 16);
  expect(getUnreadThreadReply(thread, viewer)).toBe(later);
  expect(render(rows).result.current).toMatchObject({ candidateId: '$early', covered: true });
});

it('reads up to an own reply that the SDK had already read at entry', () => {
  const { room, thread, read, render } = fixture();
  const a = message('$own-test-a', 10);
  const b = message('$own-test-b', 20);
  const own = message('$own-test-m', 30, {}, viewer);
  const d = message('$own-test-d', 40);
  own.setThreadId(rootId);
  assert(thread);
  read(a.getId()!, 15);
  room.addLocalEchoReceipt(viewer, own, ReceiptType.Read);
  expect(thread.getReadReceiptForUserId(viewer)?.eventId).toBe(own.getId());
  expect(thread.getReadReceiptForUserId(viewer, true)?.eventId).toBe(a.getId());
  expect(render([a, b, own], false).result.current?.candidateId).toBeUndefined();
  const { result } = render([a, b, own, d], false);
  expect(result.current?.candidateId).toBe(d.getId());
  act(() => read(b.getId()!, 25));
  expect(result.current?.candidateId).toBe(d.getId());
});

it('sends Jump to the newly covered divider after a page, without rereading the thread at its tail', async () => {
  const { read, useOpening } = fixture();
  const readAtOpen = message('$read-at-open', 10);
  const first = message('$first-unread', 20);
  const latest = message('$latest', 40);
  read('$read-at-open', 11, null);
  const scrollElement = document.createElement('div');
  document.body.append(scrollElement);
  onTestFinished(() => scrollElement.remove());
  Object.defineProperty(scrollElement, 'clientHeight', { value: 500 });
  let pageLoaded!: (success: boolean) => void;
  const page = new Promise<boolean>((resolve) => {
    pageLoaded = resolve;
  });
  const loadOlder = () => page;
  const queue = vi.fn<ThreadTargetCommands['queue']>();
  type JumpProps = Rows & { bare: boolean; visit: string };
  const initialProps: JumpProps = {
    rows: [latest],
    hasOlder: true,
    revision: '0',
    bare: false,
    visit: 'restored',
  };
  const { result, rerender } = renderHook(
    (props: JumpProps) => {
      const unread = useOpening(props);
      const jump = useThreadJumpToUnread({
        visit: props.visit,
        threadId: rootId,
        bare: props.bare,
        active: true,
        unread,
        scrollElement,
        range: { startIndex: 10, endIndex: 15 },
        indexOf: (id) => props.rows.findIndex((row) => row.getId() === id),
        loadOlder,
        queue,
      });
      return { unread, jump };
    },
    { initialProps }
  );
  // Clearing the saved place does not turn a restored visit into one opened at Latest.
  rerender({ ...initialProps, bare: true });
  expect(result.current.jump.shown).toBe(false);
  const bareVisit = { ...initialProps, bare: true, visit: 'bare' };
  rerender(bareVisit);
  expect(result.current.unread).toMatchObject({ candidateId: '$latest', covered: false });
  expect(result.current.jump.shown).toBe(true);

  // A positive gap suppresses even the provisional candidate. It does not dismiss the visit.
  rerender({ ...bareVisit, hasTail: false });
  expect(result.current.unread?.candidateId).toBeUndefined();
  expect(result.current.jump.shown).toBe(false);
  rerender(bareVisit);
  expect(result.current.jump.shown).toBe(true);

  const jumping = result.current.jump.jump();
  read('$latest', Date.now(), null);
  const loaded = { ...bareVisit, rows: [readAtOpen, first, latest], revision: '2' };
  rerender(loaded);
  await act(async () => {
    pageLoaded(true);
    await jumping;
  });
  expect(result.current.unread).toMatchObject({ candidateId: '$first-unread', covered: true });
  expect(queue).toHaveBeenCalledOnce();
  expect(queue.mock.calls[0]?.[0].eventId).toBe(result.current.unread?.candidateId);
  act(() => queue.mock.calls[0]?.[0].onScroll?.(true));
  rerender({ ...loaded, rows: [] });
  expect(result.current.unread?.candidateId).toBeUndefined();
  rerender(loaded);
  expect(result.current.jump.shown).toBe(false);
});

it('covers opening unread when the live page reaches the receipt, despite a late cache gap', () => {
  const { client, thread, read, render } = fixture();
  vi.spyOn(client, 'supportsThreads').mockReturnValue(true);
  const oldestCache = message('$oldest-cache', 2);
  const atOpen = message('$gap-read', 10);
  const cacheOnly = message('$cache-only', 11);
  const first = message('$gap-first', 20);
  const latest = message('$gap-tail', 40);
  assert(thread);
  const { timelineSet, liveTimeline } = thread;
  const addPage = (events: MatrixEvent[], token: string) => {
    timelineSet.addEventsToTimeline(events, true, false, liveTimeline, token);
  };
  addPage([latest, first], 'before-first');
  thread.initialEventsFetched = false;
  read('$gap-read', 12);
  const { result, rerender } = render([first, latest]);
  expect(result.current?.covered).toBe(false);

  // A late cache result adds disconnected history, including the receipt target.
  const gappy = {
    rows: [oldestCache, atOpen, cacheOnly, first, latest],
    hasOlder: true,
    hasSyncGap: true,
    revision: '1',
  };
  rerender(gappy);
  expect(result.current).toMatchObject({ candidateId: undefined, covered: false });
  thread.initialEventsFetched = true;
  rerender({ ...gappy, hasTail: false, revision: '2' });
  expect(result.current).toMatchObject({ candidateId: undefined, covered: false });
  rerender({ ...gappy, revision: '3' });
  expect(result.current).toMatchObject({ candidateId: '$gap-first', covered: false });

  // Retry reaches the opening read, not the oldest cached row or the root.
  addPage([atOpen], 'before-read');
  rerender({ ...gappy, revision: '4' });
  expect(result.current).toMatchObject({ candidateId: '$gap-first', covered: true });
});

it.each(['threaded', 'unthreaded'] as const)(
  'resolves the opening %s receipt from cache-only history after it advances',
  (scope) => {
    const { thread, read, render } = fixture();
    const cached = message('$read-at-open', 2);
    const first = message('$first-unread', 3);
    const latest = message('$latest', 4);
    read(cached.getId()!, 50, scope === 'threaded' ? rootId : null);
    const { result, rerender } = render([latest]);
    expect(result.current?.candidateId).toBeUndefined();

    read(latest.getId()!, Date.now(), scope === 'threaded' ? rootId : null);
    rerender({ rows: [first, latest], hasOlder: true, revision: '1' });
    expect(result.current?.candidateId).toBeUndefined();
    expect(thread?.findEventById(cached.getId()!)).toBeUndefined();
    rerender({ rows: [cached, first, latest], hasOlder: false, revision: '2' });
    expect(result.current?.candidateId).toBe(first.getId());
  }
);

it('resolves a captured receipt on the finish bundled in a cache-only older reply', () => {
  const { read, render } = fixture(false);
  const cached = message('$cache-parent', 10);
  const edit = finish('$cache-parent', 20);
  cached.setUnsigned({ 'm.relations': { 'm.replace': edit.event } });
  const first = message('$first-unread', 21);
  const latest = message('$latest', 30);
  read(edit.getId()!, 40);
  const { result, rerender } = render([first, latest]);
  expect(result.current?.candidateId).toBeUndefined();
  read('$latest', Date.now());
  rerender({ rows: [cached, first, latest], hasOlder: true, revision: '1' });
  expect(result.current?.candidateId).toBe('$first-unread');
});

it.each([rootId, null])(
  'reconciles only pre-entry reads throughout the visit (scope: %s)',
  (scope) => {
    const { room, thread, read, render } = fixture();
    const openedAt = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(openedAt);
    onTestFinished(() => now.mockRestore());
    const rows = [
      message('$saved', openedAt - 1000),
      message('$before-open', openedAt - 900),
      message('$other-device', openedAt - 800),
      message('$first-unread', openedAt - 700),
      message('$latest', openedAt - 600),
    ];
    const otherDevice = rows[2]!;
    otherDevice.setThreadId(rootId);
    read('$saved', openedAt - 500, scope);
    assert(thread);
    vi.spyOn(thread, 'events', 'get').mockReturnValue(rows);
    const listeners = room.listenerCount(RoomEvent.Receipt);
    const { result, unmount } = render(rows, false);
    expect(room.listenerCount(RoomEvent.Receipt)).toBe(listeners + 1);
    expect(result.current?.candidateId).toBe('$before-open');

    now.mockReturnValue(openedAt + 300);
    act(() => read('$before-open', openedAt - 250, scope));
    expect(result.current?.candidateId).toBe('$other-device');

    // The visit's synthetic read does not move the divider or mask an earlier real read
    // of the same event, scope, and type that arrives in the next sync batch.
    act(() =>
      room.addLocalEchoReceipt(viewer, otherDevice, ReceiptType.ReadPrivate, scope === null)
    );
    expect(result.current?.candidateId).toBe('$other-device');
    act(() => read('$other-device', openedAt - 200, scope, ReceiptType.ReadPrivate));
    expect(result.current?.candidateId).toBe('$first-unread');
    act(() => read('$latest', openedAt + 100, scope, ReceiptType.ReadPrivate));
    expect(result.current?.candidateId).toBe('$first-unread');

    unmount();
    expect(room.listenerCount(RoomEvent.Receipt)).toBe(listeners);
  }
);

it('drops an unresolved opening target when a pre-entry receipt replaces it', () => {
  const { read, render } = fixture();
  const checkpoint = message('$replacement-read', 20);
  const unread = message('$replacement-unread', 30);
  read('$unavailable-opening-target', 15);
  const { result } = render([checkpoint, unread]);
  expect(result.current?.candidateId).toBeUndefined();
  act(() => read(checkpoint.getId()!, 25));
  expect(result.current).toMatchObject({ candidateId: unread.getId(), covered: true });
});

it('refreshes the divider and Jump when another tab proves the opening receipt without new rows', async () => {
  const { client, room, read, useOpening } = fixture();
  client.store.storeRoom(room);
  onTestFinished(() => clearThreadReceiptTargets(viewer));
  const key = `mindroom.threadReceiptTargets:${encodeURIComponent(viewer)}`;
  const target = '$persisted-opening-target';
  const rows = [message('$older', 10), message('$first-unread', 30), message('$latest', 40)];
  read(target, 25);
  const scrollElement = document.createElement('div');
  document.body.append(scrollElement);
  onTestFinished(() => scrollElement.remove());
  Object.defineProperty(scrollElement, 'clientHeight', { value: 500 });
  const queue = vi.fn<ThreadTargetCommands['queue']>();
  const { result } = renderHook(() => {
    const unread = useOpening({ rows, hasOlder: true, revision: '0' });
    const jump = useThreadJumpToUnread({
      visit: rootId,
      threadId: rootId,
      bare: true,
      active: true,
      unread,
      scrollElement,
      range: { startIndex: 2, endIndex: 2 },
      indexOf: (id) => rows.findIndex((row) => row.getId() === id),
      queue,
    });
    return { unread, jump };
  });
  act(() => read('$latest', Date.now() + 1000));
  expect(result.current.unread).toMatchObject({ candidateId: undefined, covered: false });
  expect(result.current.jump.shown).toBe(false);

  const newValue = JSON.stringify([[roomId, rootId, target, 20]]);
  act(() => {
    localStorage.setItem(key, newValue);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
  });

  expect(result.current.unread).toMatchObject({ candidateId: '$first-unread', covered: true });
  expect(result.current.jump.shown).toBe(true);
  await act(() => result.current.jump.jump());
  expect(queue).toHaveBeenCalledOnce();
  expect(queue.mock.calls[0]?.[0].eventId).toBe('$first-unread');
});

it('uses the receipt-time fallback when an older room target is missing from the thread', () => {
  const { read, render } = fixture();
  read('$older-room-event', 25, null);
  read('$thread-read', 30);
  const { result } = render([
    message('$thread-read', 20),
    message('$provisionally-read', 24),
    message('$first-unread', 31),
    message('$latest', 32),
  ]);
  expect(result.current?.candidateId).toBe('$first-unread');
});

for (const alreadyRead of [true, false]) {
  it(`ignores live finishes in a visit opened ${alreadyRead ? 'read' : 'unread'}`, () => {
    const { read, render } = fixture();
    const readReply = message('$opened-read', 10);
    const unreadReply = message('$opened-unread', 20);
    const rows = alreadyRead ? [readReply] : [readReply, unreadReply];
    const expected = alreadyRead ? undefined : unreadReply.getId();
    read(readReply.getId()!, 30);
    const now = vi.spyOn(Date, 'now').mockReturnValue(40);
    onTestFinished(() => {
      now.mockRestore();
    });
    const { result, rerender } = render(rows, false);
    expect(result.current?.candidateId).toBe(expected);

    readReply.makeReplaced(finish(readReply.getId()!, 41));
    unreadReply.makeReplaced(finish(unreadReply.getId()!, 42));
    rerender({ rows: [...rows, message('$live-reply', 43)], hasOlder: false, revision: '1' });
    expect(result.current?.candidateId).toBe(expected);
  });
}

it.each([false, true])(
  'keeps a finish through a live resume and refinish (root-only opening: %s)',
  (rootOnly) => {
    const { thread, read, render } = fixture();
    const earlier = message('$earlier', 10);
    const checkpoint = message('$checkpoint', 15);
    const later = message('$later', 20);
    earlier.makeReplaced(finish('$earlier', 25));
    read('$checkpoint', 30);
    const now = vi.spyOn(Date, 'now').mockReturnValue(40);
    onTestFinished(() => {
      now.mockRestore();
    });
    const rows = [earlier, checkpoint, later];
    assert(thread?.rootEvent);
    vi.spyOn(thread, 'events', 'get').mockReturnValue([thread.rootEvent, ...rows]);
    const { result, rerender } = render(rootOnly ? [thread.rootEvent] : rows, false);
    expect(result.current?.candidateId).toBe(rootOnly ? undefined : '$earlier');

    const resume = message('$resume', 41, {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: '$earlier' },
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Working',
        'io.mindroom.stream_status': 'streaming',
      },
    });
    earlier.makeReplaced(resume);
    expect(earlier.replacingEvent()).toBe(resume);
    rerender({ rows, hasOlder: false, revision: '1' });
    expect(result.current?.candidateId).toBe('$earlier');
    earlier.makeReplaced(finish('$earlier', 42));
    rerender({ rows, hasOlder: false, revision: '2' });
    expect(result.current?.candidateId).toBe('$earlier');
  }
);

it('places the opening divider on a single unread quiet reply at its own anchor', () => {
  const { room } = fixture(false);
  const reply = message(
    '$quiet',
    10,
    {
      body: 'NO_REPLY',
      'io.mindroom.stream_status': 'completed',
    },
    '@mindroom_scout:example.org'
  );
  const next = message('$next', 20);
  const quietProjection = projectThreadSilentRuns(
    [reply, next],
    [],
    rootId,
    undefined,
    new Set(),
    room
  );
  expect(quietProjection.view.breaks.has('$quiet')).toBe(true);
  expect(projectQuietUnread([reply, next], quietProjection)).toEqual({
    covered: true,
    candidateId: '$quiet',
    dividerId: '$quiet',
    quiet: true,
  });
});

it.each([false, true])(
  'places opening unread on an audit holding a scheduled prompt (later reply=%s)',
  (later) => {
    const { room } = fixture(false);
    const agent = '@mindroom_scout:example.org';
    const prompt = message(
      '$scheduled',
      10,
      {
        body: 'Check the sample',
        'com.mindroom.source_kind': 'scheduled',
        'io.mindroom.scheduled_task_id': 'sample-task',
        'm.relates_to': {
          rel_type: RelationType.Thread,
          event_id: rootId,
          is_falling_back: true,
          'm.in_reply_to': { event_id: rootId },
        },
      },
      agent
    );
    const audit = new MatrixEvent({
      type: SILENT_SCHEDULE_RUN_EVENT_TYPE,
      event_id: '$audit',
      room_id: roomId,
      sender: agent,
      origin_server_ts: 20,
      content: {
        'm.relates_to': { rel_type: RelationType.Reference, event_id: rootId },
        'io.mindroom.silent_scheduled': true,
        'io.mindroom.scheduled_run': {
          version: 1,
          task_id: 'sample-task',
          agent_name: 'scout',
          trigger_event_id: '$scheduled',
          outcome: 'no_report',
          started_at_ms: 10,
          ended_at_ms: 20,
        },
      },
    });
    expect(isUnreadWorthyReply(prompt, room)).toBe(true);
    expect(isUnreadWorthyReply(audit, room)).toBe(false);
    const replies = [prompt, ...(later ? [message('$later', 30)] : [])];
    const quiet = projectThreadSilentRuns(replies, [audit], rootId, undefined, new Set(), room);
    expect(quiet.rows.map((row) => row.getId())).toEqual(['$audit', ...(later ? ['$later'] : [])]);
    const unread = projectQuietUnread(replies, quiet);
    expect(unread).toEqual({
      candidateId: '$scheduled',
      covered: true,
      dividerId: '$audit',
      quiet: true,
    });
    const contexts = quietContexts(quiet, unread?.dividerId);
    expect([...contexts.values()].map((row) => row.unreadDivider)).toEqual(
      later ? [true, false] : [true]
    );
  }
);

it('places opening unread on an unrelated reply above a later fold that absorbed the first unread prompt', () => {
  const { room, thread } = fixture();
  assert(thread);
  const agent = '@mindroom_scout:example.org';
  const prompt = message(
    '$wake',
    10,
    {
      body: 'Check the sample',
      'com.mindroom.source_kind': 'hook_dispatch',
      'com.mindroom.hook_source': 'sample-check',
    },
    agent
  );
  const between = message('$unrelated', 20);
  const answer = message(
    '$quiet',
    30,
    {
      body: 'NO_REPLY',
      'io.mindroom.stream_status': 'completed',
      'm.relates_to': {
        rel_type: RelationType.Thread,
        event_id: rootId,
        'm.in_reply_to': { event_id: '$wake' },
      },
    },
    agent
  );
  const replies = [prompt, between, answer];
  const quiet = projectThreadSilentRuns(replies, [], rootId, undefined, new Set(), room);
  expect(quiet.rows.map((row) => row.getId())).toEqual(['$unrelated', '$quiet']);
  const unread = projectQuietUnread(replies, quiet);
  const contexts = quietContexts(quiet, unread?.dividerId ?? unread?.candidateId);
  expect([...contexts.values()].map((row) => row.unreadDivider)).toEqual([true, false]);
  expect(unread).toEqual({ candidateId: '$unrelated', covered: true });

  const closed = message('$closed', 5);
  const folds = viewThreadTurnFolds([{ hiddenIds: ['$break', '$closed'], count: 2 }], () => false);
  const handoff = (wakeAtOpen: boolean) =>
    projectThreadUnreadAtOpen(
      {
        covered: true,
        candidates: new Map(
          [closed, ...replies].map((row) => [
            row.getId()!,
            { row, atOpen: row === closed || (row === prompt && wakeAtOpen) },
          ])
        ),
        splitGroupBefore: () => false,
      },
      isHidden,
      folds,
      {
        projection: quiet,
        rowIndexes: new Map([
          ['$unrelated', 1],
          ['$quiet', 2],
        ]),
      }
    );
  expect(handoff(false)).toEqual({ candidateId: '$unrelated', covered: true });
  expect(handoff(true)).toMatchObject({ candidateId: '$wake', dividerId: '$quiet' });

  // The quiet answer drives the badge, but opening placement uses the already-projected divider.
  vi.spyOn(thread, 'events', 'get').mockReturnValue(replies);
  const scroller = document.createElement('div');
  const rows = quiet.rows.map((event, index) => {
    const tile = document.createElement('div');
    tile.dataset.eventId = event.getId();
    if (event.getId() === '$quiet') tile.dataset.quietFoldId = '$quiet';
    if (contexts.get(index)?.unreadDivider) {
      const separator = document.createElement('div');
      separator.setAttribute('role', 'separator');
      tile.append(separator);
    }
    return tile;
  });
  scroller.append(...rows);
  const marker = scroller.querySelector<HTMLElement>('[role="separator"]');
  const openingRow = () =>
    getUnreadThreadOpeningRow(thread, viewer, scroller, isHidden, {
      projection: quiet,
      unreadMarker: marker,
      partial: unread?.covered === false,
    });
  expect(openingRow()?.parentElement?.dataset.eventId).toBe('$unrelated');
  marker?.remove();
  expect(openingRow()).toBeNull();
});

it('opens partial history at the mounted fold of the reply that finished last', () => {
  const { room, thread, render } = fixture();
  assert(thread);
  const agent = '@mindroom_scout:example.org';
  const earlier = message(
    '$earlier',
    8,
    { body: 'NO_REPLY', 'io.mindroom.stream_status': 'completed' },
    agent
  );
  const answer = message('$quiet', 10, { body: 'Working' }, agent);
  answer.makeReplaced(finish('$quiet', 25, 'NO_REPLY', agent));
  const replies = [earlier, answer, message('$newer', 20)];
  vi.spyOn(thread, 'events', 'get').mockReturnValue(replies);
  expect(getUnreadThreadReply(thread, viewer)?.getId()).toBe('$quiet');
  const unread = render(replies).result.current;
  expect(unread?.covered).toBe(false);
  const quiet = projectThreadSilentRuns(replies, [], rootId, undefined, new Set(), room);
  expect(quiet.rows.map((row) => row.getId())).toEqual(['$earlier', '$newer']);

  const scroller = document.createElement('div');
  const tile = document.createElement('div');
  tile.dataset.quietFoldId = '$earlier';
  scroller.append(tile);
  const options = {
    projection: quiet,
    unreadMarker: null,
    partial: unread?.covered === false,
  };
  const openingRow = () => getUnreadThreadOpeningRow(thread, viewer, scroller, isHidden, options);
  expect(openingRow()).toBe(tile);

  document.body.append(scroller);
  onTestFinished(() => scroller.remove());
  Object.defineProperty(scroller, 'clientHeight', { value: 500 });
  scroller.style.scrollPaddingTop = '64px';
  vi.spyOn(tile, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 40, 100, 60));
  const quietUnread = projectQuietUnread(replies, quiet);
  const { result } = renderHook(() =>
    useThreadJumpToUnread({
      visit: rootId,
      threadId: rootId,
      bare: true,
      active: true,
      unread: quietUnread && { ...quietUnread, covered: false },
      scrollElement: scroller,
      range: { startIndex: 0, endIndex: 1 },
      indexOf: () => 0,
      queue: vi.fn(),
    })
  );
  expect(result.current.shown).toBe(true);
  tile.remove();
  expect(openingRow()).toBeNull();
});
