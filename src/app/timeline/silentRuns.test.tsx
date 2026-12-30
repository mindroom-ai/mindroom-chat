// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import {
  ClientEvent,
  createClient,
  Direction,
  EventStatus,
  KnownMembership,
  MatrixEvent,
  MatrixEventEvent,
  MemoryStore,
  RelationType,
  Room,
  RoomEvent,
  SyncState,
  type IEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { DecryptionError } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { planThreadApprovalTimeline } from '../approvals/threadApprovalTimeline';
import { collectThreadApprovals } from '../matrix/protocol/threadApprovalModel';
import { restoreCachedRoomThreads } from '../event-store/sdk/roomTimelineSdk';
import { buildThreadRecord } from '../event-store/threads/threadRecord';
import { useLayoutEffect, useMemo, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getLoadedThreadSilentRuns,
  subscribeLoadedThreadSilentRuns,
} from '../event-store/threads/loadedThreadSilentRuns';
import { setKnownMindroomAgents } from '../matrix/protocol/agentTrustStore';
import * as eventRepository from '../event-store/cache/eventRepository';
import { getRenderableEvents, isRenderableEvent } from '../event-store/timeline/roomTimelineEvents';
import {
  getInitialTimeline,
  anchorTimelineWindow,
  captureTimelineRows,
  resolveTimelineWindow,
} from '../event-store/timeline/timelinePagination';
import {
  getTimelineMessageKind,
  isRowlessTimelineEvent,
} from '../event-store/timeline/timelineRowTypes';
import { getThreadLastActivityTs } from '../event-store/threads/useThreadLastActivityTs';
import { getEventReactions, roomHaveUnread } from '../matrix/room';
import { getLongTextSource, hydrateLongTextSource } from '../matrix/protocol/longText';
import { INLINE_MEDIA_CONTENT_KEY } from '../matrix/protocol/inlineMedia';
import {
  MINDROOM_ACCOUNTS_STATE_EVENT,
  MINDROOM_ROUTER_STATE_EVENT,
} from '../matrix/protocol/routerBinding';
import {
  isSilentScheduledEvent,
  readSilentRun,
  SILENT_SCHEDULE_RUN_EVENT_TYPE,
} from '../matrix/protocol/silentScheduleRun';
import { THREAD_SUMMARY_METADATA_KEY } from '../matrix/protocol/threadSummary';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { SUBMISSION_CONTENT_KEY } from '../matrix/protocol/submission';
import { RoomProvider } from '../matrix/hooks/useRoom';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { loadedImage } from '../messages/content/__tests__/imageFixtures';
import * as imageOriginal from '../messages/content/imageOriginal';
import * as messageCopyText from '../messages/messageCopyText';
import * as messageRenderers from '../plugins/messageRenderers';
import { settingsAtom } from '../preferences/settings';
import { readMessageNotice } from '../notifications/messageNotificationRules';
import { getRoomActivityTimestamp } from '../sidebar/room-nav/roomActivity';
import { scanStandaloneThreadEntries } from '../threads/all/standaloneThreadEntries';
import { createThreadOpenSeedSession } from '../threads/open/threadOpenSeedController';
import { attachmentSendRows, hiddenBeforeAttachmentSendFolding } from './attachmentSendRows';
import {
  heldFoldHeight,
  planMembershipFolds,
  planSilentRunFolds,
  projectRoomRows,
  roomUnreadBoundary,
  rowRangeOfLoaded,
  viewMembershipFolds,
} from './membershipFolds';
import {
  renderTimelineTiles,
  roomTimelineRowSizing,
  threadTimelineRowSizing,
} from './roomTimelineRows';
import { useRoomLiveRenderController } from './roomLiveRenderController';
import { useRoomPaginationCommandController } from './roomPaginationCommandController';
import { useCommitRoomWindow } from './roomTimelinePaginationWindow';
import {
  useThreadReadingPlace,
  useThreadReturnPlace,
  type RoomRowsPlace,
  type ThreadReadingMemory,
} from './roomTimelineScroll';
import handoff from '../messages/__fixtures__/nested-tool-handoff.json';
import { SilentRunBreak } from './SilentRunAuditCard';
import { DAY_DIVIDER_ESTIMATE_PX } from './timelineRowEstimate';
import { useTimelinePagination } from './timelinePaginationController';
import { useThreadRenderState } from './useThreadRenderState';
import { useMembershipFolds } from './useMembershipFolds';
import { projectThreadSilentRuns, useThreadSilentRuns } from './useThreadSilentRuns';
import type { TimelineMessageData } from './message-rendering/types';

const ROOT = '$thread';
const ROOM = '!fixture:example.org';
const ME = '@reader:example.org';
const ROUTER = '@mindroom_scheduler:example.org';
const ROSTER_AGENT = '@jarvis:example.org';
const MEMBER = '@member:example.org';
const RUN = 'io.mindroom.scheduled_run';
const silent = { 'io.mindroom.silent_scheduled': true };
const quiet = { 'io.mindroom.suppress_push': true };
const now = Date.UTC(2026, 10, 1, 19);
const ids = (events: readonly MatrixEvent[]) => events.map((event) => event.getId());
const wire = (event: MatrixEvent) => event.event as IEvent;
const event = (id: string, offset: number, type = 'm.room.message', content = {}) =>
  new MatrixEvent({
    room_id: ROOM,
    sender: '@mindroom_fixture:example.org',
    event_id: id,
    origin_server_ts: now + offset,
    type,
    content,
  });
const run = (id: string, offset: number, metadata = {}, extra = {}) =>
  event(id, offset, SILENT_SCHEDULE_RUN_EVENT_TYPE, {
    ...silent,
    ...quiet,
    'com.mindroom.source_kind': 'silent_scheduled',
    [RUN]: {
      version: 1,
      task_id: `fixture-${id}`,
      description: `Sample check ${id}`,
      trigger_event_id: '$trigger',
      agent_name: 'fixture',
      outcome: 'no_report',
      started_at_ms: now + offset - 5000,
      ended_at_ms: now + offset,
      ...metadata,
    },
    ...extra,
  });
const completion = {
  msgtype: 'm.text',
  body: 'NO_REPLY',
  'io.mindroom.stream_status': 'completed',
};
const toolCall = { type: 'tool_call_completed', tool_name: 'sample_lookup', result_preview: 'OK' };
const replyTo = (id: string) => ({ 'm.in_reply_to': { event_id: id } });
const quietAnswer = (extra: Record<string, unknown> = {}) =>
  event('$answer', 30, 'm.room.message', { ...completion, ...extra });

const wake = (id: string, offset: number, root = ROOT) =>
  event(id, offset, 'm.room.message', {
    msgtype: 'm.notice',
    body: 'Check example/app.\n\nReactive trigger context: trigger=tr_demo, source=github_pr, kind=github_pr.update\n\n```json\n{"repo":"example/app"}\n```',
    'com.mindroom.source_kind': 'reactive_trigger',
    ...(id !== root && { 'm.relates_to': { rel_type: RelationType.Thread, event_id: root } }),
  });
const reference = (eventId = ROOT) => ({
  'm.relates_to': { rel_type: 'm.reference', event_id: eventId },
});
const cipher = (id: string, offset: number, extras = {}) =>
  event(id, offset, 'm.room.encrypted', { ...silent, ciphertext: 'placeholder', ...extras });
const fixture = () => {
  trustAgentsOfViewer(ME);
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME, store: new MemoryStore() });
  const room = new Room(ROOM, mx, ME);
  mx.store.storeRoom(room);
  const live = room.getLiveTimeline().getEvents();
  return { mx, room, live };
};
const bindRoster = (room: Room, membership: 'join' | 'leave' = 'join') => {
  const stateEvent = (type: string, stateKey: string, content: object, sender = ROUTER) =>
    new MatrixEvent({
      ...wire(event(`$${type}-${stateKey}`, 0, type, content)),
      state_key: stateKey,
      sender,
    });
  room.currentState.setStateEvents([
    stateEvent('m.room.create', '', { room_version: '11' }),
    stateEvent('m.room.power_levels', '', { users: { [ROUTER]: 100 } }),
    stateEvent(MINDROOM_ROUTER_STATE_EVENT, '', { user_id: ROUTER }),
    stateEvent(MINDROOM_ACCOUNTS_STATE_EVENT, ROUTER, { accounts: [ROSTER_AGENT] }),
    stateEvent('m.room.member', ROSTER_AGENT, { membership }, ROSTER_AGENT),
    stateEvent('m.room.member', MEMBER, { membership: 'join' }, MEMBER),
  ]);
};
const mockAuditDecrypt = (
  mx: MatrixClient,
  clearEvent = (item: MatrixEvent) => run(item.getId()!, item.getTs() - now)
) =>
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (item) => {
    const clear = clearEvent(item);
    await item.attemptDecryption({
      decryptEvent: async () => ({ clearEvent: clear.event }),
    } as never);
    mx.emit(MatrixEventEvent.Decrypted, item);
  });
const renderRoomAuditWindow = (mx: MatrixClient, room: Room, limit: number) => {
  const filters = {
    room,
    threadId: undefined,
    ignoredUsersSet: new Set<string>(),
    showHiddenEvents: false,
    hideMembershipEvents: false,
    hideNickAvatarEvents: false,
  };
  const setUnreadInfo = vi.fn();
  const markExpansion = vi.fn();
  const scrollToBottomRef = { current: { count: 0, smooth: false } };
  const roomPaginatingBackRef = { current: false };
  const filterOptsRef = { current: filters };
  const roomIdRef = { current: room.roomId };
  const prefetchDepthRef = { current: limit };
  const alive = () => true;
  const beginRoomCacheWrite = () => vi.fn();
  const setRoomHasMoreCachedBack = vi.fn();
  const committedRows: ReturnType<typeof ids>[] = [];
  const hook = renderHook(() => {
    const [timeline, setTimeline] = useState(() => getInitialTimeline(room));
    const handleTimelinePagination = useTimelinePagination(
      mx,
      timeline,
      setTimeline,
      limit,
      filterOptsRef
    );
    const paginate = useRoomPaginationCommandController({
      alive,
      beginRoomCacheWrite,
      handleTimelinePagination,
      mx,
      prefetchDepthRef,
      recalibrateFilterOptsRef: filterOptsRef,
      room,
      roomIdRef,
      roomPaginatingBackRef,
      sessionId: 'fixture',
      setRoomHasMoreCachedBack,
      setTimeline,
      timeline,
    });
    useRoomLiveRenderController({
      ...filters,
      atBottomRef: { current: false },
      atLiveEndRef: { current: true },
      hideActivity: false,
      markLiveExpansionCandidate: markExpansion,
      mx,
      onStoreThreadSummary: vi.fn(),
      paginatingBackRef: roomPaginatingBackRef,
      roomTimelines: timeline.linkedTimelines,
      scrollRef: { current: null },
      scrollToBottomRef,
      setTimeline,
      setUnreadInfo,
    });
    const rows = getRenderableEvents(
      timeline.linkedTimelines,
      room,
      undefined,
      new Set(),
      false,
      false,
      false
    );
    const range = resolveTimelineWindow(timeline.window, rows, true, limit);
    const shown = ids(rows.slice(range.start, range.end));
    useLayoutEffect(() => {
      if (
        !committedRows.at(-1)?.every((id, i) => id === shown[i]) ||
        committedRows.at(-1)?.length !== shown.length
      )
        committedRows.push(shown);
    });
    useCommitRoomWindow(
      timeline,
      captureTimelineRows(rows, timeline),
      range,
      range,
      true,
      false,
      setTimeline
    );
    return { paginate, timeline, setTimeline, shown };
  });
  return { ...hook, committedRows, setUnreadInfo, markExpansion, scrollToBottomRef };
};
const defer = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};
const deferPage = () => defer<Awaited<ReturnType<MatrixClient['fetchRelations']>>>();
function ThreadAuditHistory({ room }: { room: Room }) {
  const events = useThreadSilentRuns(room, ROOT);
  const runs = useMemo(() => events.flatMap((item) => readSilentRun(item) ?? []), [events]);
  return runs.length ? <SilentRunBreak runs={runs} /> : null;
}
const empty = { hiddenEventIds: new Set<string>() };
const messageData = {
  approvalTimeline: { ...empty, historyByResponseId: new Map() },
  threadSummaryTimeline: empty,
  secretRequestTimeline: empty,
  voiceTranscripts: empty,
} as unknown as TimelineMessageData;

const projectRoom = (
  rows: MatrixEvent[],
  context?: Parameters<typeof planSilentRunFolds>[2],
  isSkipped: (event: MatrixEvent) => boolean = () => false,
  membership: ReturnType<typeof planMembershipFolds> = []
) => {
  const entries = rows.map((event, absoluteIndex) => ({ event, absoluteIndex }));
  const view = viewMembershipFolds(
    membership,
    () => false,
    planSilentRunFolds(rows, isSkipped, context)
  );
  return { entries, view, projection: projectRoomRows(rows, entries, view) };
};

const renderProjectedRoom = (
  room: Room,
  { entries, projection, view }: ReturnType<typeof projectRoom>,
  {
    indexes = projection.rows.map((_, index) => index),
    windowStart = 0,
    readUpto,
    overrides,
  }: {
    indexes?: number[];
    windowStart?: number;
    readUpto?: number;
    overrides?: Partial<Parameters<typeof renderTimelineTiles>[0]>;
  } = {}
) =>
  render(
    <MatrixClientProvider value={room.client}>
      {renderTimelineTiles({
        virtualItems: indexes.map((index) => ({
          index,
          key: index,
          start: index * 40,
          end: (index + 1) * 40,
          size: 40,
          lane: 0,
        })),
        roomWindowRows: projection.rows.slice(windowStart),
        windowStart,
        roomRowEntries: projection.entries,
        unreadDividerId: roomUnreadBoundary(
          // These fixtures need the unprojected evidence, including absorbed wakes.
          entries,
          projection,
          view,
          readUpto,
          () => false,
          room
        ).divider?.id,
        membershipFolds: { view, toggle: vi.fn() },
        ignoredUsersSet: new Set(),
        showHiddenEvents: false,
        timelineSet: room.getUnfilteredTimelineSet(),
        focusItem: undefined,
        messageData,
        renderEvent: ({ eventId }) => <span>{eventId}</span>,
        isQuietMarkerRow: () => false,
        measureElement: vi.fn(),
        ...overrides,
      })}
    </MatrixClientProvider>
  );

const renderQuietRoomFolds = (
  room: Room,
  events: MatrixEvent[],
  timelineSet?: ReturnType<Room['getUnfilteredTimelineSet']>
) =>
  renderHook(() =>
    useMembershipFolds({
      mx: room.client,
      roomId: room.roomId,
      enabled: true,
      events,
      entries: [],
      isSkipped: () => false,
      pinnedIds: new Set(),
      quietContext: { room, timelineSet },
    })
  );

const liveThread = async (root = event(ROOT, 0)) => {
  const { mx, room } = fixture();
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  vi.spyOn(mx.http, 'authedRequest').mockRejectedValue(new Error('Unexpected request'));
  const add = (...events: MatrixEvent[]) => room.addLiveEvents(events, { addToState: false });
  await add(root);
  const thread = room.createThread(ROOT, root, [], false);
  thread.initialEventsFetched = true;
  const seed = { room, roomTimelineSet: room.getUnfilteredTimelineSet(), threadId: ROOT };
  const renderThread = (options?: Partial<Parameters<typeof useThreadRenderState>[0]>) =>
    renderHook(() =>
      useThreadRenderState({ ...seed, thread, threadInitialCacheHydrated: true, ...options })
    );
  return { mx, room, add, thread, seed, renderThread };
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setKnownMindroomAgents(ME, new Set());
});

describe('silent scheduled audits', () => {
  it('validates the version, required fields and timestamps; routes either thread marker out of Classic', () => {
    const { room } = fixture();
    const roomRun = run('$room-run', 10, { description: 99, prompt_preview: 'Sample prompt' });
    const threadRuns = [
      run('$relation', 20, {}, reference()),
      run('$thread-id', 30, { thread_id: ROOT }),
    ];
    const visible = (candidate: MatrixEvent) =>
      isRenderableEvent(candidate, room, undefined, new Set(), true, false, false, true);
    expect(readSilentRun(roomRun)).toMatchObject({
      description: undefined,
      taskId: 'fixture-$room-run',
      outcome: 'no_report',
      prompt: 'Sample prompt',
    });
    expect(visible(roomRun)).toBe(true);
    expect(threadRuns.some(visible)).toBe(false);
    expect(isRowlessTimelineEvent(roomRun)).toBe(false);
    expect(getTimelineMessageKind(roomRun)).toBeUndefined();
    for (const invalid of [
      { version: 2 },
      { trigger_event_id: null },
      { ended_at_ms: Infinity },
      { outcome: 'unknown' },
    ]) {
      const event = run('$invalid', 40, invalid);
      expect(readSilentRun(event)).toBeUndefined();
      expect(isRowlessTimelineEvent(event)).toBe(true);
    }
  });

  it('folds and renders a silent trigger audit like a schedule audit', () => {
    const audit = run(
      '$trigger-audit',
      10,
      { task_id: 'tr_demo', prompt_preview: 'Inspect the sample sensor' },
      { 'com.mindroom.source_kind': 'reactive_trigger' }
    );
    const parsed = readSilentRun(audit);
    expect(parsed).toMatchObject({ taskId: 'tr_demo', outcome: 'no_report' });
    const [fold] = planSilentRunFolds([audit], () => false);
    expect(fold?.runs).toEqual([parsed]);
    render(<SilentRunBreak runs={fold!.runs} viewerId={ME} />);
    fireEvent.click(screen.getByRole('button', { name: /Checked 1 update/ }));
    expect(screen.getByText('Inspect the sample sensor')).toBeTruthy();
    expect(screen.getByText('No reply')).toBeTruthy();
  });

  it.each(['prefixed', 'room-rostered', 'departed-room-rostered'])(
    'keeps %s silent carriers out of activity, unread counts, and notifications',
    (agent) => {
      const { mx, room, live } = fixture();
      const root = event(ROOT, 10);
      live.push(root);
      vi.spyOn(room, 'getEventReadUpTo').mockReturnValue(ROOT);
      vi.spyOn(room, 'getMyMembership').mockReturnValue(KnownMembership.Join);
      vi.spyOn(room, 'findEventById').mockImplementation((id) =>
        live.find((candidate) => candidate.getId() === id)
      );
      let encrypted = event('$encrypted-audit', 40, 'm.room.encrypted', silent);
      if (agent !== 'prefixed') {
        bindRoster(room, agent === 'departed-room-rostered' ? 'leave' : 'join');
        if (agent === 'departed-room-rostered') setKnownMindroomAgents(ME, new Set([ROSTER_AGENT]));
        encrypted = new MatrixEvent({ ...wire(encrypted), sender: ROSTER_AGENT });
      }
      const audits = [
        run('$run', 20),
        event('$trigger', 30, 'io.mindroom.scheduled.trigger', silent),
        encrypted,
      ];
      const bundle = { 'm.relations': { 'm.thread': { latest_event: encrypted.event } } };
      vi.spyOn(root, 'getUnsigned').mockReturnValue(bundle);
      live.push(...audits);
      expect(getRoomActivityTimestamp(room)).toBe(now + 10);
      expect(getThreadLastActivityTs(room, ROOT)).toBe(now + 10);
      expect(roomHaveUnread(mx, room)).toBe(false);
      expect(isRenderableEvent(encrypted, room, undefined, new Set(), false, false, false)).toBe(
        false
      );
      for (const audit of audits)
        expect(readMessageNotice(mx, room, audit, now + 50)).toBeUndefined();
      // Push suppression by itself still allows unread.
      live.push(event('$ordinary-quiet', 50, 'm.room.encrypted', quiet));
      expect(roomHaveUnread(mx, room)).toBe(true);
      expect(getRoomActivityTimestamp(room)).toBe(now + 50);
      bundle['m.relations']['m.thread'].latest_event = {
        ...encrypted.event,
        sender: MEMBER,
      };
      expect(getThreadLastActivityTs(room, ROOT)).toBe(now + 40);
    }
  );

  it.each([
    ['plaintext', MEMBER],
    ['wire', MEMBER],
    ['wire', '@mindroom_fixture:elsewhere.org'],
    ['clear', MEMBER],
  ])(
    'keeps a message with a %s silent marker from %s visible and unread',
    async (layer, sender) => {
      const { mx, room, live } = fixture();
      bindRoster(room);
      const content = { ...silent, msgtype: 'm.text', body: 'Sample message' };
      const raw = { ...event('$message', 10, 'm.room.message', content).event, sender };
      const message = new MatrixEvent(
        layer === 'plaintext'
          ? raw
          : {
              ...raw,
              type: 'm.room.encrypted',
              content:
                layer === 'wire'
                  ? { ...silent, ciphertext: 'placeholder' }
                  : { ciphertext: 'placeholder' },
            }
      );
      if (layer === 'clear') {
        await message.attemptDecryption({
          decryptEvent: async () => ({
            clearEvent: { ...raw, sender: ROSTER_AGENT },
          }),
        } as never);
      }
      live.push(message);
      expect(roomHaveUnread(mx, room)).toBe(true);
      expect(isRenderableEvent(message, room, undefined, new Set(), false, false, false)).toBe(
        true
      );
    }
  );

  it('leaves membership visibility to the reader’s settings even for a marked agent event', () => {
    const { room } = fixture();
    const join = event('$join', 10, 'm.room.member', { ...silent, membership: 'join' });
    const member = new MatrixEvent({ ...join.event, state_key: join.getSender() });
    expect(isRenderableEvent(member, room, undefined, new Set(), false, false, false)).toBe(true);
    expect(isRenderableEvent(member, room, undefined, new Set(), false, true, false)).toBe(false);
  });

  it('requests decryption for a room audit hidden behind a newer message on first open and for a live audit', async () => {
    const { mx, room } = fixture();
    const first = cipher('$earlier-audit', 10);
    const latest = event('$ordinary', 20);
    const newAudit = cipher('$new-audit', 30);
    const rows = room.getUnfilteredTimelineSet();
    const append = (item: MatrixEvent) => rows.addLiveEvent(item, { addToState: false });
    [first, latest].forEach(append);
    const decrypt = mockAuditDecrypt(mx);
    const { result, setUnreadInfo, markExpansion, scrollToBottomRef } = renderRoomAuditWindow(
      mx,
      room,
      20
    );
    expect(result.current.shown).toEqual(['$ordinary']);
    await waitFor(() => expect(result.current.shown).toEqual(['$earlier-audit', '$ordinary']));
    act(() => append(newAudit));
    await waitFor(() =>
      expect(result.current.shown).toEqual(['$earlier-audit', '$ordinary', '$new-audit'])
    );
    expect(decrypt.mock.calls.map(([item]) => item)).toEqual([first, newAudit]);
    expect(setUnreadInfo).not.toHaveBeenCalled();
    expect(markExpansion).not.toHaveBeenCalled();
    expect(scrollToBottomRef.current.count).toBe(0);
  });

  it('reveals the opening audit beside a full window without mounting older history', async () => {
    const { mx, room } = fixture();
    const openingRows = [event('$first', 30), event('$latest', 40)];
    const events = [
      cipher('$old-audit', 0),
      event('$older-message', 10),
      cipher('$opening-audit', 20),
      ...openingRows,
    ];
    for (const item of events) {
      room.getUnfilteredTimelineSet().addLiveEvent(item, { addToState: false });
    }
    mockAuditDecrypt(mx);
    const { result, committedRows } = renderRoomAuditWindow(mx, room, openingRows.length);
    expect(result.current.shown).toEqual(ids(openingRows));
    await waitFor(() =>
      expect(result.current.shown).toEqual(['$opening-audit', ...ids(openingRows)])
    );
    expect(committedRows.every((rows) => rows.at(-1) === '$latest')).toBe(true);
  });

  it('keeps the scroll window stable when a backward audit decrypts before the rest of its page', async () => {
    const { mx, room } = fixture();
    const roomSet = room.getUnfilteredTimelineSet();
    const existing = Array.from({ length: 100 }, (_, index) => event(`$room-${index}`, index + 1));
    existing.forEach((item) => roomSet.addLiveEvent(item, { addToState: false }));
    room.getLiveTimeline().setPaginationToken('page-start', Direction.Backward);
    const historical = cipher('$past-audit', 0);
    const other = event('$past-message', -1, 'm.room.encrypted', { ciphertext: 'other sample' });
    const auditKey = defer<void>();
    const messageKey = defer<void>();
    const decryptEvent = vi.fn(async (item: MatrixEvent) => {
      const audit = item.getId() === historical.getId();
      await (audit ? auditKey.promise : messageKey.promise);
      const clear = audit ? run('$past-audit', 0) : event('$past-message', -1);
      return { clearEvent: wire(clear) };
    });
    const crypto = { decryptEvent } as never;
    vi.spyOn(mx, 'getCrypto').mockReturnValue(crypto);
    vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (item) => {
      if (item.shouldAttemptDecryption()) await item.attemptDecryption(crypto);
      else await item.getDecryptionPromise();
    });
    const cached = vi.spyOn(eventRepository, 'loadRoomCachedPaginationSnapshot').mockResolvedValue({
      cachedBeforeToken: undefined,
      events: [],
      hasMoreCachedBack: false,
      status: 'cache-miss',
    });
    vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({
      start: 'page-start',
      end: 'page-end',
      chunk: [wire(historical), wire(other)],
    });
    const { result } = renderRoomAuditWindow(mx, room, 20);
    act(() =>
      result.current.setTimeline((timeline) => ({
        ...timeline,
        window: anchorTimelineWindow(captureTimelineRows(existing), { start: 0, end: 100 }, true),
      }))
    );
    let page!: Promise<void>;
    try {
      act(() => {
        page = result.current.paginate(true);
      });
      await waitFor(() => expect(decryptEvent).toHaveBeenCalledTimes(2));
      await act(async () => auditKey.resolve());
      expect(room.findEventById('$past-audit')?.getType()).toBe(SILENT_SCHEDULE_RUN_EVENT_TYPE);
      expect(room.findEventById('$past-message')?.isBeingDecrypted()).toBe(true);
      expect(result.current.shown).toEqual(ids(existing));
    } finally {
      await act(async () => {
        auditKey.resolve();
        messageKey.resolve();
        await page;
      });
      cached.mockRestore();
    }
    expect(result.current.shown).toEqual(ids(existing));
  });

  it('grows the initial room window once after its encrypted audits finish as a batch', async () => {
    const { mx, room } = fixture();
    const first = cipher('$batch-first', 10);
    const last = cipher('$batch-last', 20);
    const append = (item: MatrixEvent) =>
      room.getUnfilteredTimelineSet().addLiveEvent(item, { addToState: false });
    [first, last, event('$batch-tail', 30)].forEach(append);
    const keys = [defer<void>(), defer<void>()];
    const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (item) => {
      const key = item === first ? keys[0]! : keys[1]!;
      await key.promise;
      const clear = run(item.getId()!, item.getTs() - now);
      await item.attemptDecryption({
        decryptEvent: async () => ({ clearEvent: wire(clear) }),
      } as never);
      mx.emit(MatrixEventEvent.Decrypted, item);
    });
    const { result } = renderRoomAuditWindow(mx, room, 20);
    const initial = result.current.timeline;
    expect(decrypt.mock.calls.map(([item]) => item)).toEqual([first, last]);
    expect(result.current.shown).toEqual(['$batch-tail']);
    await act(async () => keys[0]!.resolve());
    expect(first.getType()).toBe(SILENT_SCHEDULE_RUN_EVENT_TYPE);
    expect(result.current.timeline).toBe(initial);
    expect(result.current.shown).toEqual(['$batch-tail']);
    await act(async () => keys[1]!.resolve());
    expect(result.current.shown).toEqual(['$batch-first', '$batch-last', '$batch-tail']);
  });

  it('keeps the newest message in every commit when an initial audit gets its key late', async () => {
    const { mx, room } = fixture();
    const waiting = cipher('$waiting-audit', 10);
    const ready = cipher('$ready-audit', 20);
    const newest = event('$newest', 30);
    for (const item of [waiting, ready, newest]) {
      room.getUnfilteredTimelineSet().addLiveEvent(item, { addToState: false });
    }
    const decrypt = mockAuditDecrypt(mx).mockImplementationOnce(async (item) => {
      await item.attemptDecryption({
        decryptEvent: () =>
          Promise.reject(
            new DecryptionError(DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID, 'no key')
          ),
      } as never);
      mx.emit(MatrixEventEvent.Decrypted, item);
    });
    const { result, committedRows } = renderRoomAuditWindow(mx, room, 20);
    await waitFor(() => expect(result.current.shown).toEqual(['$ready-audit', '$newest']));
    expect(waiting.isDecryptionFailure()).toBe(true);
    const commitsBeforeKey = committedRows.length;

    await act(async () => decrypt(waiting));
    // A repaint followed by the newest-row fallback would also reach end=3, but the first commit
    // would drop the newest message and move the scroll anchor before the fallback ran.
    expect(committedRows.slice(commitsBeforeKey)).toEqual([
      ['$waiting-audit', '$ready-audit', '$newest'],
    ]);
  });

  it('keeps a missing-key link marker out of a thread seeded from the SDK room timeline', async () => {
    const { mx, room, thread, seed, renderThread } = await liveThread();

    const map = mx.getEventMapper({ decrypt: false });
    const encrypted = (id: string, offset: number, content: object) =>
      map(wire(event(id, offset, 'm.room.encrypted', { ciphertext: 'placeholder', ...content })));
    const marker = encrypted('$link', 10, { ...quiet, ...reference() });
    const reply = encrypted('$reply', 20, {
      'm.relates_to': { rel_type: RelationType.Thread, event_id: ROOT },
    });
    const audit = encrypted('$audit', 30, { ...silent, ...quiet, ...reference() });
    const crypto = {
      decryptEvent: async (item: MatrixEvent) => {
        if (item === audit) return { clearEvent: wire(run('$audit', 30, {}, reference())) };
        throw new DecryptionError(
          DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID,
          'no key'
        );
      },
    } as never;
    await Promise.all([marker, reply, audit].map((item) => item.attemptDecryption(crypto)));
    await room.addLiveEvents([marker, reply, audit], { addToState: false });
    expect(room.getLiveTimeline().getEvents()).toContain(marker);
    expect(thread.events).not.toContain(marker);
    expect(reply.isDecryptionFailure()).toBe(true);

    const { result } = renderThread();
    act(() =>
      createThreadOpenSeedSession({
        ...seed,
        debugTraceId: undefined,
        setSupplementalThreadEvents: result.current.setSupplementalThreadEvents,
        shouldScrollToLatestOnOpen: true,
      }).applyInitialRoomThreadSeed()
    );
    expect(ids(result.current.threadEvents)).toEqual([ROOT, '$reply', '$audit']);
    expect(isRowlessTimelineEvent(reply)).toBe(false);
    expect(result.current.quietProjection?.view.breaks.has('$audit')).toBe(true);
  });

  it.each([
    { scenario: 'hidden redactions', showHiddenEvents: false, split: false },
    { scenario: 'shown redactions', showHiddenEvents: true, split: true },
    { scenario: 'a visible reply', showHiddenEvents: false, split: true },
    { scenario: 'an ignored reply', showHiddenEvents: false, split: false },
  ])(
    'projects live silent runs around $scenario',
    async ({ scenario, showHiddenEvents, split }) => {
      const { add, renderThread } = await liveThread();
      const { result } = renderThread({ ignoredUsersSet: new Set([MEMBER]), showHiddenEvents });
      const reply = (id: string, offset: number) =>
        event(id, offset, 'm.room.message', {
          msgtype: 'm.text',
          body: 'Sample reply',
          'm.relates_to': { rel_type: RelationType.Thread, event_id: ROOT },
        });
      const folds = () => [...(result.current.quietProjection?.view.breaks.values() ?? [])];
      const addRun = async (n: number) => {
        const temp = reply(`$thinking-${n}`, n * 10);
        await act(() => add(temp));
        expect(result.current.ownThreadEvents).toContain(temp);
        await act(() => add(run(`$audit-${n}`, n * 10 + 1, {}, reference())));
        expect(folds()).toHaveLength(n);
        const redaction = event(`$redacts-${n}`, n * 10 + 2, 'm.room.redaction');
        redaction.event.redacts = temp.getId();
        await act(() => add(redaction));
        expect(temp.isRedacted()).toBe(true);
        expect(result.current.ownThreadEvents).toContain(temp);
      };
      await act(() => add(reply('$reply', 1)));
      await addRun(1);
      if (scenario === 'a visible reply' || scenario === 'an ignored reply') {
        const between = reply('$between', 15);
        if (scenario === 'an ignored reply') between.event.sender = MEMBER;
        await act(() => add(between));
      }
      await addRun(2);

      expect(folds().map(({ fold }) => fold.eventIds)).toEqual(
        split ? [['$audit-1'], ['$audit-2']] : [['$audit-1', '$audit-2']]
      );
      if (!split) {
        const { threadEventIndexMap: indexes } = result.current;
        expect(indexes.get('$thinking-2')).toBe(indexes.get('$audit-1'));
      }
    }
  );

  it.each([0, 2])('folds a live todo wake and its edited quiet reply with %i audits', async (n) => {
    const root = event(ROOT, 0);
    root.event.sender = MEMBER;
    const { room, add, renderThread } = await liveThread(root);
    const { result } = renderThread();
    const relation = { rel_type: RelationType.Thread, event_id: ROOT };
    const todo = event('$todo', 30, 'm.room.message', {
      msgtype: 'm.text',
      body: 'Check the sample task',
      'com.mindroom.source_kind': 'hook_dispatch',
      'com.mindroom.hook_source': 'todo_poke',
      'io.mindroom.todo_poke': {
        version: 1,
        assigned_agent: 'fixture',
        items: [{ id: 'todo-sample', title: 'Check the sample task', priority: 'high' }],
        total_count: 1,
      },
      'com.mindroom.original_sender': MEMBER,
      'm.relates_to': relation,
    });
    const reply = event('$answer', 40, 'm.room.message', {
      msgtype: 'm.text',
      body: 'Thinking...',
      'io.mindroom.stream_status': 'pending',
      'm.relates_to': { ...relation, 'm.in_reply_to': { event_id: '$todo' } },
    });
    const checks = Array.from({ length: n }, (_, i) =>
      run(
        `$audit-${i}`,
        10 + i,
        {},
        { ...reference(), 'com.mindroom.source_kind': 'reactive_trigger' }
      )
    );
    await act(() => add(...checks, todo, reply));
    expect(ids(result.current.threadEvents)).toContain('$todo');
    expect(ids(result.current.threadEvents)).toContain('$answer');
    const answer = {
      msgtype: 'm.text',
      body: '  no_reply  ',
      'io.mindroom.stream_status': 'completed',
      'io.mindroom.ai_run': {
        version: 1,
        status: 'completed',
        model: { display_name: 'Sample Model' },
      },
      'io.mindroom.tool_trace': {
        version: 3,
        events: [toolCall],
      },
    };
    const edit = (id: string, ts: number, content: typeof answer) =>
      event(id, ts, 'm.room.message', {
        msgtype: 'm.text',
        body: `* ${content.body}`,
        'm.new_content': content,
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$answer' },
      });
    await act(() => add(edit('$quiet', 50, answer)));
    const { threadEvents, threadEventIndexMap, quietProjection, getThreadRenderEvents } =
      result.current;
    expect(ids(getThreadRenderEvents(ROOT))).toContain('$answer');
    if (n) expect(ids(getThreadRenderEvents(ROOT))).not.toContain('$audit-0');
    expect(ids(threadEvents.filter((row) => !isRowlessTimelineEvent(row)))).toEqual([
      ROOT,
      checks[0]?.getId() ?? '$answer',
    ]);
    for (const id of [...ids(checks), '$todo', '$answer']) {
      expect(threadEventIndexMap.get(id!)).toBe(1);
    }
    const fold = [...quietProjection!.view.breaks.values()][0]!.fold;
    expect('runs' in fold && fold.runs).toHaveLength(n + 1);
    if (!('runs' in fold)) throw new Error('Expected a quiet fold');
    renderProjectedRoom(
      room,
      { entries: [], projection: quietProjection!, view: quietProjection!.view },
      {
        indexes: [1],
        overrides: { threadId: ROOT, threadEvents, silentRuns: quietProjection!.view },
      }
    );
    const pill = screen.getByRole('button', {
      name: new RegExp(`Checked ${n + 1} updates? · nothing to report`, 'i'),
    });
    expect(pill.closest('[data-quiet-reading-id]')?.getAttribute('data-quiet-reading-id')).toBe(
      '$answer'
    );
    fireEvent.click(pill);
    fireEvent.click(screen.getByRole('button', { name: /1 todo ready/i }));
    expect(screen.getByText('Check the sample task')).toBeTruthy();
    expect(screen.getByText('todo-sample')).toBeTruthy();
    expect(screen.getByText('sample_lookup')).toBeTruthy();
    expect(screen.getByText('Sample Model')).toBeTruthy();
    expect(screen.queryByText('fixture-$answer')).toBeNull();
    await act(() => add(edit('$findings', 60, { ...answer, body: 'A real finding' })));
    expect(ids(result.current.threadEvents)).toContain('$todo');
    expect(ids(result.current.threadEvents)).toContain('$answer');
  });

  it.each([false, true])(
    'keeps recorded work and approval history after an edit into NO_REPLY (thread=%s)',
    async (threadView) => {
      const { room } = fixture();
      const approval = event('$approval', 10, 'io.mindroom.tool_approval', {
        approval_id: 'approval-1',
        tool_name: 'shell',
        arguments: { command: 'inspect checklist' },
        agent_name: 'fixture',
        status: 'approved',
        response_event_id: '$answer',
        requested_at: '2026-11-01T18:00:00Z',
        expires_at: '2026-11-01T18:30:00Z',
        ...(threadView && { thread_id: ROOT }),
      });
      const answer = event('$answer', 20, 'm.room.message', {
        msgtype: 'm.text',
        body: 'Thinking…',
        'io.mindroom.stream_status': 'approval_pending',
      });
      const finished = {
        ...completion,
        'io.mindroom.reasoning': { text: 'Checking the sample source.', duration_ms: 3000 },
        'io.mindroom.compactions': [
          {
            id: 'sample-compact',
            phase: 'mid_turn',
            after_tool: 1,
            status: 'success',
            before_tokens: 120,
            after_tokens: 60,
          },
        ],
        'io.mindroom.tool_trace': { version: 2, events: [toolCall] },
      };
      answer.makeReplaced(
        event('$finish', 30, 'm.room.message', {
          ...finished,
          'm.relates_to': { rel_type: RelationType.Replace, event_id: '$answer' },
          'm.new_content': finished,
        })
      );
      const events = [approval, answer];
      const records = collectThreadApprovals(events, ROOM, threadView ? ROOT : null);
      const approvalTimeline = planThreadApprovalTimeline(records, events, new Set(), new Set());
      expect(approvalTimeline.hiddenEventIds.has('$approval')).toBe(true);
      expect(approvalTimeline.historyByResponseId.get('$answer')).toHaveLength(1);
      const projected = projectRoom(events, { room });
      const { projection, view } = projected;
      renderProjectedRoom(room, projected, {
        indexes: [0, 1],
        overrides: {
          ...(threadView && { threadId: ROOT, threadEvents: projection.rows, silentRuns: view }),
          messageData: { ...messageData, approvalTimeline },
          renderEvent: () => null,
        },
      });
      expect(screen.queryByRole('button', { name: /thought for/i })).toBeNull();
      expect(screen.queryByRole('button', { name: /compacted context/i })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /nothing to report/i }));
      const reasoning = await screen.findByRole('button', { name: /thought for/i });
      const seam = screen.queryByRole('button', { name: /compacted context/i });
      expect(seam, 'successful compaction seam').not.toBeNull();
      expect(screen.queryByText('Checking the sample source.')).toBeNull();
      fireEvent.click(reasoning);
      expect(screen.getByText('Checking the sample source.')).toBeTruthy();
      fireEvent.click(seam!);
      expect(screen.getByText('Context compacted')).toBeTruthy();
      expect(screen.getAllByText('sample_lookup')).toHaveLength(1);
      expect(
        screen.queryByText('NO_REPLY', { exact: true, normalizer: (text) => text })
      ).toBeNull();
      expect(screen.getByText(/approved/i)).toBeTruthy();
    }
  );

  it('keeps the human room prompt, and unfolds when a newer encrypted edit is pending', async () => {
    const { mx, room } = fixture();
    const prompt = event('$human', 10, 'm.room.message', {
      msgtype: 'm.text',
      body: 'Check the sample',
      'com.mindroom.source_kind': 'hook_dispatch',
    });
    prompt.event.sender = MEMBER;
    const answer = quietAnswer({ 'm.relates_to': replyTo('$human') });
    const timelineSet = room.getUnfilteredTimelineSet();
    const { result } = renderQuietRoomFolds(room, [prompt, answer], timelineSet);
    expect(result.current.view.breaks.has('$answer')).toBe(true);
    expect(result.current.rows.rows).toContain(prompt);
    const relation = { rel_type: RelationType.Replace, event_id: '$answer' };
    const edit = event('$pending-edit', 40, 'm.room.encrypted', { 'm.relates_to': relation });
    act(() => {
      answer.makeReplaced(edit);
      mx.emit(MatrixEventEvent.Replaced, answer);
    });
    expect(result.current.view.breaks.has('$answer')).toBe(false);
    await act(async () => {
      await edit.attemptDecryption({
        decryptEvent: async () => ({
          clearEvent: {
            type: 'm.room.message',
            content: { ...completion, 'm.new_content': completion, 'm.relates_to': relation },
          },
        }),
      } as never);
      mx.emit(MatrixEventEvent.Decrypted, edit);
    });
    expect(result.current.view.breaks.has('$answer')).toBe(true);
  });

  it('keeps a reacted-to thread reply visible when its stream ends quietly', async () => {
    const { add, thread, renderThread } = await liveThread();
    const { result } = renderThread({ threadTimelineSet: thread.timelineSet });
    const reply = quietAnswer({
      body: 'Thinking...',
      'io.mindroom.stream_status': 'pending',
      'm.relates_to': { rel_type: RelationType.Thread, event_id: ROOT },
    });
    const reaction = event('$reaction', 40, 'm.reaction', {
      'm.relates_to': { rel_type: RelationType.Annotation, event_id: '$answer', key: '👍' },
    });
    reaction.event.sender = MEMBER;
    await act(() => add(reply));
    await act(() => add(reaction));
    expect(getEventReactions(thread.timelineSet, '$answer')?.getRelations()).toEqual([reaction]);
    await act(() =>
      add(
        event('$finish', 50, 'm.room.message', {
          ...completion,
          'm.new_content': completion,
          'm.relates_to': { rel_type: RelationType.Replace, event_id: '$answer' },
        })
      )
    );
    expect(reply.replacingEvent()?.getId()).toBe('$finish');
    expect(result.current.quietProjection?.view.breaks.has('$answer') ?? false).toBe(false);
    expect(result.current.threadEvents).toContain(reply);
  });

  it('keeps an automated room wake visible when a thread reply is restored from cache', async () => {
    const { mx, room } = fixture();
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const trigger = wake('$wake', 10, '$wake');
    const answer = quietAnswer({ 'm.relates_to': replyTo('$wake') });
    await room.addLiveEvents([trigger, answer], { addToState: false });
    const rows = [trigger, answer];
    expect(projectRoom(rows, { room }).projection.rows).toEqual([answer]);

    const latestReply = event('$reply', 50, 'm.room.message', {
      msgtype: 'm.text',
      body: 'Inspect this follow-up',
      'm.relates_to': { rel_type: RelationType.Thread, event_id: '$wake' },
    });
    const record = buildThreadRecord({
      room,
      threadRootId: '$wake',
      threadRootEvent: trigger,
      history: { messageCount: 1 },
    });
    expect(room.getThread('$wake')).toBeNull();
    const threadRecords = new Map([['$wake', record]]);
    expect.soft(projectRoom(rows, { room, threadRecords }).projection.rows).toEqual(rows);

    restoreCachedRoomThreads(room, [{ rootEvent: trigger, latestReply }]);
    expect(room.getThread('$wake')?.length).toBe(0);
    const { projection, view } = projectRoom(rows, { room });
    expect(projection.rows).toEqual(rows);
    expect(view.breaks.has('$answer')).toBe(true);
  });

  it('keeps an automated related attachment caption above its folded answer', () => {
    const { room } = fixture();
    const key = 'org.example.source_id';
    const caption = event('$wake', 10, 'm.room.message', {
      msgtype: 'm.text',
      body: 'Check this attached report',
      'com.mindroom.source_kind': 'scheduled',
      [key]: 'report',
    });
    const file = event('$file', 10, 'm.room.message', {
      msgtype: 'm.file',
      body: 'Report',
      url: 'mxc://example.org/report',
      [key]: 'report',
    });
    const answer = quietAnswer({ 'm.relates_to': replyTo('$wake') });
    const rows = [caption, file, answer];
    const relatedAttachments = { keys: [key] };
    const sends = attachmentSendRows({ room, rows, relatedAttachments });
    expect(sends.byAnchor.get('$wake')?.members).toEqual([caption, file]);
    expect(projectRoom(rows, { room }).projection.rows).not.toContain(caption);
    const isSkipped = hiddenBeforeAttachmentSendFolding(sends, () => false);
    const { view, projection } = projectRoom(
      rows,
      { room, relatedAttachmentKeys: [key] },
      isSkipped
    );
    expect(projection.rows).toContain(caption);
    expect(view.breaks.has('$answer')).toBe(true);
  });

  it('lets a native attachment send own its completed quiet caption', async () => {
    const { add, renderThread, room } = await liveThread();
    const relation = { rel_type: RelationType.Thread, event_id: ROOT };
    const part = { id: 'report', version: 2, total: 2 };
    const file = event('$file', 20, 'm.room.message', {
      msgtype: 'm.file',
      body: 'Report',
      url: 'mxc://example.org/report',
      'm.relates_to': relation,
      [SUBMISSION_CONTENT_KEY]: { ...part, index: 0, role: 'attachment', more: true },
    });
    const caption = quietAnswer({
      'm.relates_to': relation,
      [SUBMISSION_CONTENT_KEY]: { ...part, index: 1, role: 'caption', more: false },
    });
    const { result } = renderThread();
    const other = event('$other', 25, 'm.room.message', {
      ...completion,
      'm.relates_to': relation,
    });
    await act(() => add(file, other, caption));
    const { threadEvents, quietProjection } = result.current;
    const sends = attachmentSendRows({ room, rows: threadEvents });
    expect(sends.byAnchor.get('$file')?.caption).toBe(caption);
    expect(quietProjection?.view.breaks.get('$other')?.fold.eventIds).toEqual(['$other']);
  });

  it.each<readonly [string, Record<string, unknown>]>([
    ...['failed', 'timeout', 'running'].map(
      (status) =>
        [
          `a ${status} compaction`,
          {
            'io.mindroom.compactions': [
              { id: 'compaction', phase: 'pre_turn', after_tool: 0, before_tokens: 120, status },
            ],
          },
        ] as const
    ),
    ['a live stream', { 'io.mindroom.stream_status': 'streaming' }],
    ['an interrupted stream', { 'io.mindroom.stream_status': 'interrupted' }],
    ['an errored run', { 'io.mindroom.ai_run': { version: 1, status: 'error' } }],
    [
      'a failed tool',
      { 'io.mindroom.tool_trace': { version: 2, events: [{ ...toolCall, is_error: true }] } },
    ],
    ['an approval', { 'io.mindroom.stream_status': 'approval_pending' }],
    [
      'a notice control',
      { msgtype: 'm.notice', 'io.mindroom.ui_action': { type: 'open_settings' } },
    ],
    ['no finish evidence', { 'io.mindroom.stream_status': undefined }],
    ['real prose', { body: 'NO_REPLY because of a finding' }],
    ['real formatted prose', { formatted_body: '<p>Finding</p>' }],
    ['an unverified marker', { body: '🔧 `sample_lookup` [1]\nNO_REPLY' }],
  ])('keeps %s visible in the room', (_label, content) => {
    const { room } = fixture();
    expect(planSilentRunFolds([quietAnswer(content)], () => false, { room })).toEqual([]);
  });

  it('reprojects a hydrated latest reply sidecar without taking its reply relation', async () => {
    const { mx, room } = fixture();
    const prompt = event('$wake', 10, 'm.room.message', {
      msgtype: 'm.text',
      body: 'Sample automated prompt',
      'com.mindroom.source_kind': 'scheduled',
    });
    const answer = quietAnswer({ body: 'Starting check', 'm.relates_to': replyTo('$wake') });
    const preview = (file: string) => ({
      ...completion,
      msgtype: 'm.file',
      url: `mxc://example.org/${file}`,
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    });
    const replace = (id: string, ts: number, content: Record<string, unknown>) => {
      answer.makeReplaced(
        event(id, ts, 'm.room.message', {
          ...content,
          'm.new_content': content,
          'm.relates_to': { rel_type: RelationType.Replace, event_id: '$answer' },
        })
      );
      mx.emit(MatrixEventEvent.Replaced, answer);
    };
    const latest = preview('latest');
    replace('$latest-edit', 40, latest);
    const { result } = renderQuietRoomFolds(room, [prompt, answer]);
    const folded = () => {
      const fold = result.current.view.breaks.get('$answer')?.fold;
      return fold && 'runs' in fold ? fold : undefined;
    };
    expect(folded()).toBeUndefined();
    const full = {
      ...completion,
      body: '🔧 `sample_lookup` [1]\n\nNO_REPLY',
      formatted_body: '<p>🔧 <code>sample_lookup</code> [1]</p><p>NO_REPLY</p>',
      'io.mindroom.tool_trace': { version: 2, events: [toolCall] },
      'm.relates_to': replyTo('$other'),
    };
    await act(async () => {
      await hydrateLongTextSource(getLongTextSource(latest)!, async () => JSON.stringify(full), mx);
    });
    expect(folded()?.runs[0]?.wake?.event).toBe(prompt);
    expect(folded()?.runs[0]?.content).toEqual(full);
    render(
      <MatrixClientProvider value={mx}>
        <SilentRunBreak runs={folded()!.runs} />
      </MatrixClientProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: /nothing to report/i }));
    fireEvent.click(screen.getByRole('button', { name: /no reply/i }));
    expect(screen.getByText('sample_lookup')).toBeTruthy();
    expect(screen.queryByText('NO_REPLY', { exact: true, normalizer: (text) => text })).toBeNull();

    const newer = preview('newer');
    act(() => replace('$newer-edit', 50, newer));
    expect(folded()).toBeUndefined();
    await act(async () => {
      await hydrateLongTextSource(getLongTextSource(newer)!, async () => 'invalid json', mx);
    });
    expect(folded()).toBeUndefined();
  });

  it.each([
    { ...completion, body: 'A finding' },
    {
      ...completion,
      'io.mindroom.tool_trace': { version: 2, events: [{ ...toolCall, is_error: true }] },
    },
  ])('keeps a finding or failure in a hydrated reply visible: %j', async (full) => {
    const { mx, room } = fixture();
    const answer = quietAnswer({
      msgtype: 'm.file',
      url: 'mxc://example.org/visible',
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    });
    const source = getLongTextSource(answer.getContent<Record<string, unknown>>())!;
    await hydrateLongTextSource(source, async () => JSON.stringify(full), mx);
    expect(planSilentRunFolds([answer], () => false, { room })).toEqual([]);
  });

  it('reprojects an unchanged reply when room-aware trust changes', () => {
    const { room } = fixture();
    const answer = quietAnswer();
    answer.event.sender = ROSTER_AGENT;
    const { result } = renderQuietRoomFolds(room, [answer]);
    expect(result.current.view.breaks.has('$answer')).toBe(false);
    act(() => setKnownMindroomAgents(ME, new Set([ROSTER_AGENT])));
    expect(result.current.view.breaks.has('$answer')).toBe(true);
  });

  it('does not scan formatted tool markers for completed replies with a visible finding', () => {
    const { room } = fixture();
    const scan = vi.spyOn(messageCopyText, 'scanToolMarkerLines');
    try {
      const answer = quietAnswer({
        body: '🔧 `sample_lookup` [1]\nNO_REPLY\nA real finding',
        formatted_body:
          '<p>🔧 <code>sample_lookup</code> [1]</p><p>NO_REPLY</p><p>A real finding</p>',
        'io.mindroom.tool_trace': { version: 2, events: [toolCall] },
      });
      expect(planSilentRunFolds([answer], () => false, { room })).toEqual([]);
      expect(scan).not.toHaveBeenCalled();
    } finally {
      scan.mockRestore();
    }
  });

  it('keeps a Slack follow-up visible but pairs a room-mode answer with an automated todo wake', () => {
    const { room } = fixture();
    const roomReply = (id: string) => ({ 'io.mindroom.in_reply_to': { event_id: id } });
    const hook = (id: string, source: string) =>
      event(id, 10, 'm.room.message', {
        msgtype: 'm.text',
        body: 'Review the sample change',
        'com.mindroom.source_kind': 'hook_dispatch',
        'com.mindroom.hook_source': source,
        'com.mindroom.original_sender': MEMBER,
      });
    const slack = hook('$slack', 'slack/C123/123.456');
    const todo = hook('$todo', 'todo_poke');
    const slackAnswer = quietAnswer({ 'm.relates_to': replyTo('$slack') });
    const todoAnswer = quietAnswer({ 'm.relates_to': roomReply('$todo') });
    const plan = (events: MatrixEvent[]) => planSilentRunFolds(events, () => false, { room });
    expect.soft(plan([slack, slackAnswer])[0]?.runs[0]?.wake).toBeUndefined();
    expect.soft(plan([todo, todoAnswer])[0]?.runs[0]?.wake?.event).toBe(todo);
    const finding = event('$finding', 40, 'm.room.message', {
      msgtype: 'm.text',
      body: 'A real finding',
      'm.relates_to': roomReply('$todo'),
    });
    expect(plan([todo, todoAnswer, finding])[0]?.runs[0]?.wake).toBeUndefined();
    expect(
      plan([todo, quietAnswer({ 'm.relates_to': replyTo('$todo') }), finding])[0]?.runs[0]?.wake
    ).toBeUndefined();
  });

  it.each([false, true])('gives an absorbed wake exactly one owner (owner first=%s)', (first) => {
    const { room } = fixture();
    const trigger = wake('$trigger', 20);
    const skipped = event('$skipped', 25);
    const left = event('$left', 10, 'm.room.message', completion);
    const right = event('$right', 30, 'm.room.message', completion);
    const other = event('$other', 35);
    const audit = run('$audit', first ? 0 : 40);
    const rows = first
      ? [audit, other, left, trigger, skipped, right]
      : [left, trigger, skipped, right, other, audit];
    const folds = planSilentRunFolds(rows, (row) => row === skipped, { room });
    const projection = projectRoomRows(
      rows,
      [],
      viewMembershipFolds([], () => false, folds)
    );
    const auditIndex = first ? 0 : 2;
    const quiet = folds.find(({ key }) => key === '$left');
    expect(quiet?.spanIds).toEqual(['$left', '$skipped', '$right']);
    expect(folds.map((fold) => heldFoldHeight(new Map([['$trigger', 100]]), fold))).toEqual(
      first ? [100, 0] : [0, 100]
    );
    expect(projection.foldedRows.get('$trigger')).toBe(auditIndex);
    expect(projection.foldedRows.get('$skipped')).toBe(first ? 2 : 0);
  });

  it('hydrates the long-text wake of a legacy audit and labels its actual trigger kind', async () => {
    const { mx, room } = fixture();
    const metadata = {
      'com.mindroom.source_kind': 'external_trigger',
      'io.mindroom.external_trigger.kind': 'custom.sample',
    };
    vi.spyOn(mx, 'getVersions').mockResolvedValue({ versions: [], unstable_features: {} });
    const fullPrompt = 'Hydrated prompt with the full trigger context';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          msgtype: 'm.text',
          body: fullPrompt,
          ...metadata,
        })
      )
    );
    const trigger = event('$trigger', 10, 'm.room.message', {
      msgtype: 'm.file',
      body: 'Prompt preview',
      url: 'mxc://example.org/prompt',
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      ...metadata,
    });
    const audit = run('$audit', 20, { description: undefined });
    const [fold] = planSilentRunFolds([trigger, audit], () => false, { room });
    expect(fold?.spanIds).toContain('$trigger');
    render(
      <MatrixClientProvider value={mx}>
        <SilentRunBreak runs={fold!.runs} />
      </MatrixClientProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: /nothing to report/i }));
    fireEvent.click(screen.getByRole('button', { name: /custom\.sample/ }));
    expect(await screen.findByText(fullPrompt)).toBeTruthy();
  });

  it.each([
    ['plain automation', {}],
    ['chat action', { 'io.mindroom.ui_action': {} }],
    ['human relay', { 'com.mindroom.source_kind': 'trusted_internal_relay' }],
    ['unmarked preview', {}],
    ['plugin renderer', { 'sample.renderer': true }],
  ] satisfies [string, Record<string, unknown>][])(
    'validates the hydrated generic wake: %s',
    async (kind, extra) => {
      const { mx, room } = fixture();
      const automation = { 'com.mindroom.source_kind': 'hook_dispatch' };
      const preview = {
        msgtype: 'm.file',
        body: 'Short preview',
        url: 'mxc://example.org/generic-wake',
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
        ...(kind !== 'unmarked preview' && automation),
      };
      const prompt = event('$hook', 10, 'm.room.message', preview);
      const between = event('$human', 20, 'm.room.message', {
        msgtype: 'm.text',
        body: 'Keep this',
      });
      between.event.sender = MEMBER;
      const answer = quietAnswer({ 'm.relates_to': replyTo('$hook') });
      const { result } = renderQuietRoomFolds(room, [prompt, between, answer]);
      expect(result.current.rows.rows).toContain(prompt);
      const full = {
        msgtype: 'm.text',
        body: 'Review the entire sample report, including its final section.',
        ...automation,
        ...extra,
      };
      const renderer = vi.spyOn(messageRenderers, 'pickRenderer').mockImplementation((_, item) =>
        item?.content['sample.renderer'] === true
          ? {
              id: 'sample',
              tag: 'sample@1',
              renderer: { match: () => true, Component: () => null },
            }
          : undefined
      );
      try {
        await act(async () => {
          await hydrateLongTextSource(
            getLongTextSource(preview)!,
            async () => JSON.stringify(full),
            mx
          );
        });
      } finally {
        renderer.mockRestore();
      }
      if (kind !== 'plain automation') {
        expect(result.current.rows.rows).toContain(prompt);
        return;
      }
      expect(ids(result.current.rows.rows)).toEqual(['$human', '$answer']);
      expect(result.current.rows.foldedRows.get('$hook')).toBe(1);
      const fold = result.current.view.breaks.get('$answer')?.fold;
      if (!fold || !('runs' in fold)) throw new Error('Expected a quiet fold');
      render(
        <MatrixClientProvider value={mx}>
          <SilentRunBreak runs={fold.runs} />
        </MatrixClientProvider>
      );
      fireEvent.click(screen.getByRole('button', { name: /nothing to report/i }));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /no reply/i }));
        await import('../messages/agent-run/Reasoning');
      });
      expect(screen.getByText(full.body)).toBeTruthy();
      expect(screen.queryByText(preview.body)).toBeNull();
      const newer = { ...preview, url: 'mxc://example.org/newer-wake' };
      act(() => {
        prompt.makeReplaced(
          event('$newer', 40, 'm.room.message', {
            ...newer,
            'm.new_content': newer,
            'm.relates_to': { rel_type: RelationType.Replace, event_id: '$hook' },
          })
        );
        mx.emit(MatrixEventEvent.Replaced, prompt);
      });
      expect(result.current.rows.rows).toContain(prompt);
    }
  );

  it('renders formatted links in an expanded generic wake', () => {
    const { mx, room } = fixture();
    const prompt = event('$hook', 10, 'm.room.message', {
      msgtype: 'm.text',
      body: 'Read the sample report',
      format: 'org.matrix.custom.html',
      formatted_body: '<p>Read the <a href="https://example.org/report">sample report</a></p>',
      'com.mindroom.source_kind': 'hook_dispatch',
      'com.mindroom.hook_source': 'webhook',
    });
    const answer = quietAnswer({ 'm.relates_to': replyTo('$hook') });
    const [fold] = planSilentRunFolds([prompt, answer], () => false, { room });
    render(
      <MatrixClientProvider value={mx}>
        <SilentRunBreak runs={fold!.runs} viewerId={ME} />
      </MatrixClientProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: /nothing to report/i }));
    fireEvent.click(screen.getByRole('button', { name: /no reply/i }));
    expect(screen.getByRole('link', { name: 'sample report' }).getAttribute('href')).toBe(
      'https://example.org/report'
    );
  });

  it('only strips tool markers verified against the body, HTML and trace', () => {
    const { room } = fixture();
    const answer = quietAnswer({
      body: '🔧 `sample_lookup` [1]\n\nNO_REPLY',
      format: 'org.matrix.custom.html',
      formatted_body: '<p>🔧 <code>sample_lookup</code> [1]</p><p>NO_REPLY</p>',
      'io.mindroom.tool_trace': { version: 2, events: [toolCall] },
    });
    expect(planSilentRunFolds([answer], () => false, { room })).toMatchObject([
      { eventIds: ['$answer'] },
    ]);
    answer.event.content!.formatted_body =
      '<blockquote>🔧 <code>sample_lookup</code> [1]</blockquote><p>NO_REPLY</p>';
    expect(planSilentRunFolds([answer], () => false, { room })).toEqual([]);
  });

  it.each([
    'spoofed reply',
    'spoofed wake',
    'human relay',
    'unknown source',
    'fallback',
    'another response',
    'linked wake',
    'linked reply',
    'one answer',
  ])('folds only the attributable rows: %s', (scenario) => {
    const { room } = fixture();
    const todo = event('$wake', 10, 'm.room.message', {
      msgtype: 'm.text',
      body: 'Sample automated prompt',
      'com.mindroom.source_kind':
        scenario === 'human relay'
          ? 'hook'
          : scenario === 'unknown source'
            ? 'unknown_dispatch'
            : 'scheduled',
      'com.mindroom.original_sender': MEMBER,
    });
    if (scenario === 'spoofed wake') todo.event.sender = MEMBER;
    const answer = quietAnswer({
      'm.relates_to':
        scenario === 'fallback'
          ? {
              ...replyTo('$wake'),
              rel_type: RelationType.Thread,
              event_id: ROOT,
              is_falling_back: true,
            }
          : replyTo('$wake'),
    });
    if (scenario === 'spoofed reply') answer.event.sender = MEMBER;
    const unrelated = event('$unrelated', 20, 'm.room.message', {
      msgtype: 'm.text',
      body: 'Keep visible',
    });
    const finding = event('$finding', 40, 'm.room.message', {
      msgtype: 'm.text',
      body: 'Real finding',
      'm.relates_to': replyTo('$wake'),
    });
    const rows = [todo, unrelated, answer, ...(scenario === 'another response' ? [finding] : [])];
    const keepIds = new Set(
      scenario === 'linked wake' ? ['$wake'] : scenario === 'linked reply' ? ['$answer'] : []
    );
    const folds = planSilentRunFolds(rows, () => false, { room, keepIds });
    const view = viewMembershipFolds([], () => false, folds);
    const projection = projectRoomRows(rows, [], view);
    const showWake = scenario !== 'one answer';
    expect(ids(projection.rows)).toEqual([
      ...(showWake ? ['$wake'] : []),
      '$unrelated',
      '$answer',
      ...(scenario === 'another response' ? ['$finding'] : []),
    ]);
    expect(view.breaks.has('$answer')).toBe(!['linked reply', 'spoofed reply'].includes(scenario));
    expect(projection.foldedRows.get('$wake')).toBe(
      showWake ? undefined : projection.foldedRows.get('$answer')
    );
  });

  it.each(['adjacent', 'visible reply', 'forged audit'])(
    'projects live checks: %s',
    async (scenario) => {
      const root = wake(ROOT, 0);
      const { mx, room, add, renderThread } = await liveThread(root);
      const { result } = renderThread();
      const midnight = new Date(2026, 10, 2).getTime() - now;
      const visible = wake('$visible', midnight - 10);
      for (const [n, offset] of [
        [1, -90],
        [2, -50],
        [3, 10],
        [4, 50],
      ] as const) {
        if (n === 3 && scenario !== 'adjacent') {
          await act(() => add(visible));
          if (scenario === 'visible reply') {
            await act(() =>
              add(
                event('$reply', midnight - 5, 'm.room.message', {
                  msgtype: 'm.text',
                  body: 'Checks passed',
                  'm.relates_to': { rel_type: RelationType.Thread, event_id: ROOT },
                })
              )
            );
          } else {
            const forged = run(
              '$forged',
              midnight - 5,
              { trigger_event_id: '$visible' },
              reference()
            );
            forged.event.sender = MEMBER;
            await act(() => add(forged));
          }
        }
        const clear = wake(`$wake-${n}`, midnight + offset);
        const trigger =
          scenario === 'adjacent' && n === 2
            ? event(`$wake-${n}`, midnight + offset, 'm.room.encrypted', {
                ciphertext: 'waiting for keys',
                'm.relates_to': clear.getRelation(),
              })
            : clear;
        const thinking = event(`$thinking-${n}`, trigger.getTs() - now + 1, 'm.room.message', {
          msgtype: 'm.text',
          body: 'Thinking...',
          'm.relates_to': { rel_type: RelationType.Thread, event_id: ROOT },
        });
        await act(() => add(trigger, thinking));
        expect(result.current.threadEvents).toContain(trigger);
        await act(() =>
          add(
            run(
              `$audit-${n}`,
              midnight + offset + 2,
              { trigger_event_id: trigger.getId(), description: undefined },
              { ...reference(), 'com.mindroom.source_kind': 'reactive_trigger' }
            )
          )
        );
        if (trigger !== clear) {
          expect(result.current.threadEvents).toContain(trigger);
          await act(async () => {
            await trigger.attemptDecryption({
              decryptEvent: async () => ({ clearEvent: clear.event }),
            } as never);
            mx.emit(MatrixEventEvent.Decrypted, trigger);
          });
        }
        expect(result.current.threadEvents).not.toContain(trigger);
        const redaction = event(`$redaction-${n}`, midnight + offset + 3, 'm.room.redaction');
        redaction.event.redacts = thinking.getId();
        await act(() => add(redaction));
      }
      const { threadEvents, threadEventIndexMap, quietProjection } = result.current;
      expect(threadEvents[0]).toBe(root);
      for (const n of [1, 2, 3, 4]) {
        const anchor = scenario !== 'adjacent' && n >= 3 ? '$audit-3' : '$audit-1';
        expect(threadEventIndexMap.get(`$wake-${n}`)).toBe(threadEventIndexMap.get(anchor));
      }
      const audits = [...(quietProjection?.view.breaks.values() ?? [])].flatMap(({ fold }) =>
        'runs' in fold ? [fold.runs] : []
      );
      expect(audits.map((group) => group.length)).toEqual(
        scenario === 'adjacent' ? [4] : scenario === 'visible reply' ? [2, 2] : [2, 3]
      );
      if (scenario !== 'adjacent') expect(threadEvents).toContain(visible);
      if (scenario === 'adjacent') {
        const checks = audits[0]!;
        render(
          <RoomProvider value={room}>
            <SilentRunBreak runs={checks} viewerId={ME} />
          </RoomProvider>
        );
        fireEvent.click(
          screen.getByRole('button', { name: /Checked 4 updates · nothing to report\s*·/ })
        );
        const items = screen.getAllByRole('button', { name: /Pull request update/ });
        expect(items).toHaveLength(4);
        expect(items.map((item) => item.querySelector('time')?.dateTime)).toEqual(
          checks.toReversed().map((run) => new Date(run.endedAt).toISOString())
        );
        fireEvent.click(items[0]!);
        expect(screen.getByRole('button', { name: 'View trigger tr_demo' })).toBeTruthy();
        expect(screen.getByText('Check example/app.')).toBeTruthy();
        expect(screen.getByRole('region', { name: 'Event payload JSON' }).textContent).toContain(
          'example/app'
        );
        const removeRun = event('$redact-audit-4', midnight + 60, 'm.room.redaction');
        removeRun.event.redacts = '$audit-4';
        await act(() => add(removeRun));
        expect(ids(result.current.threadEvents)).toContain('$wake-4');
        expect(result.current.quietProjection?.view.breaks.get('$audit-1')?.fold.eventIds).toEqual([
          '$audit-1',
          '$audit-2',
          '$audit-3',
        ]);
      }
    }
  );

  it('keeps an explicitly targeted wake or fork point available as its own row', () => {
    const { room } = fixture();
    const root = event(ROOT, 0);
    const trigger = wake('$target-wake', 10);
    const audit = run('$target-run', 20, { trigger_event_id: trigger.getId() }, reference());
    const projected = projectThreadSilentRuns(
      [root, trigger],
      [audit],
      ROOT,
      undefined,
      new Set(),
      room,
      false,
      0,
      new Set([trigger.getId()!])
    );
    expect(ids(projected.rows)).toEqual([ROOT, '$target-wake', '$target-run']);
    expect(projected.foldedRows.has('$target-wake')).toBe(false);
  });

  it('projects a new-thread automation prompt only inside its own thread', async () => {
    const root = event(ROOT, 0, 'm.room.message', {
      msgtype: 'm.text',
      body: '@fixture Check the sample report',
      'com.mindroom.source_kind': 'hook_dispatch',
      'com.mindroom.hook_source': 'automation/sample',
      'com.mindroom.per_fire_thread_root': true,
      'com.mindroom.original_sender': MEMBER,
    });
    const { add, renderThread, room } = await liveThread(root);
    const answer = quietAnswer({
      'm.relates_to': {
        ...replyTo(ROOT),
        rel_type: RelationType.Thread,
        event_id: ROOT,
        is_falling_back: false,
      },
    });
    await add(answer);
    const { result } = renderThread();
    expect(result.current.ownThreadEvents).toEqual([root, answer]);
    expect(result.current.threadEvents).toEqual([answer]);
    expect(result.current.threadEventIndexMap.get(ROOT)).toBe(0);
    expect(result.current.quietProjection?.source[0]).toBe(root);
    expect(result.current.quietProjection?.foldedRows.get(ROOT)).toBe(0);
    expect(projectRoom([root, answer], { room }).projection.rows).toContain(root);
    const keepRoot = projectThreadSilentRuns(
      [root, answer],
      [],
      ROOT,
      undefined,
      new Set(),
      room,
      false,
      0,
      new Set([ROOT])
    );
    expect(keepRoot.rows).toEqual([root, answer]);
    const fork = projectThreadSilentRuns([root, answer], [], ROOT, answer, new Set(), room);
    expect(fork.rows).toEqual([root, answer]);
    expect(fork.foldedRows.size).toBe(0);

    await act(() =>
      add(
        event('$second', 40, 'm.room.message', {
          ...completion,
          'm.relates_to': {
            ...replyTo(ROOT),
            rel_type: RelationType.Thread,
            event_id: ROOT,
            is_falling_back: false,
          },
        })
      )
    );
    expect(result.current.threadEvents).toContain(root);
    expect(result.current.quietProjection?.foldedRows.has(ROOT)).toBe(false);
  });

  it('folds a new-thread scheduled prompt with its standalone quiet audit', () => {
    const { mx, room } = fixture();
    const body = 'Check the sample report';
    const root = event(ROOT, 0, 'm.room.message', {
      msgtype: 'm.text',
      body,
      'com.mindroom.source_kind': 'scheduled',
      'com.mindroom.per_fire_thread_root': true,
    });
    const metadata = {
      task_id: ROOT,
      trigger_event_id: ROOT,
      thread_id: ROOT,
      prompt_preview: body.slice(0, 200),
    };
    const audit = run('$audit', 40, metadata, reference());
    const wrongReference = run('$audit-other-thread', 40, metadata, reference('$other-thread'));

    const project = (response: MatrixEvent, ...replies: MatrixEvent[]) =>
      projectThreadSilentRuns([root, ...replies], [response], ROOT, undefined, new Set(), room);
    const projected = project(audit);
    expect(projected.rows).toEqual([audit]);
    expect(projected.foldedRows.get(ROOT)).toBe(0);
    expect(project(wrongReference).rows).toContain(root);
    const fold = projected.view.breaks.get('$audit')?.fold;
    if (!fold || !('runs' in fold)) throw new Error('Expected a quiet fold');
    render(
      <MatrixClientProvider value={mx}>
        <SilentRunBreak runs={fold.runs} />
      </MatrixClientProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: /checked once/i }));
    fireEvent.click(screen.getByRole('button', { name: /sample check/i, expanded: false }));
    expect(screen.getAllByText(body)).toHaveLength(1);

    const nativeRelation = {
      rel_type: RelationType.Thread,
      event_id: ROOT,
      is_falling_back: true,
      ...replyTo(ROOT),
    };
    const title = event('$title', 50, 'm.room.message', {
      msgtype: 'm.notice',
      body: 'Sample report',
      [THREAD_SUMMARY_METADATA_KEY]: { version: 1, summary: 'Sample report', message_count: 1 },
      'm.relates_to': nativeRelation,
    });
    const child = event('$child', 60, 'm.room.message', {
      msgtype: 'm.text',
      body: 'A real reply',
      'm.relates_to': nativeRelation,
    });
    root.event.unsigned = { 'm.relations': { 'm.thread': { count: 1 } } };
    expect(project(audit, title).rows).toEqual([audit, title]);
    const untrustedTitle = new MatrixEvent({ ...wire(title), sender: MEMBER });
    expect(project(audit, untrustedTitle).rows).toContain(root);
    expect(
      projectRoom([root, audit, title], { room, showThreadRepliesInRoom: true }).projection.rows
    ).toContain(root);

    root.event.unsigned = { 'm.relations': { 'm.thread': { count: 2 } } };
    expect(project(audit, title, child).rows).toEqual([root, audit, title, child]);
    expect(project(audit, title).rows).toEqual([root, audit, title]);

    root.event.unsigned = { 'm.relations': { 'm.thread': { count: 1 } } };
    child.setStatus(EventStatus.SENDING);
    expect(project(audit, title, child).rows).toContain(root);
  });

  it.each([
    'fallback',
    'human',
    'unloaded reply',
    'reaction',
    'attachment',
    'fork',
    'child fork',
    'another response',
    'non-native response',
  ])('leaves a thread root in place when it has %s', async (reason) => {
    const { room } = fixture();
    const root = event(ROOT, 0, 'm.room.message', {
      msgtype: 'm.text',
      body: 'Sample prompt',
      'com.mindroom.source_kind': 'hook_dispatch',
      ...(reason === 'fork' && {
        'io.mindroom.fork': { thread_id: '$parent', event_id: '$point' },
      }),
      ...(reason === 'attachment' && {
        [SUBMISSION_CONTENT_KEY]: {
          id: 'report',
          version: 2,
          total: 2,
          index: 1,
          role: 'caption',
          more: false,
        },
      }),
    });
    if (reason === 'human') root.event.sender = MEMBER;
    if (reason === 'unloaded reply')
      root.event.unsigned = { 'm.relations': { 'm.thread': { count: 2 } } };
    if (reason === 'non-native response')
      root.event.unsigned = { 'm.relations': { 'm.thread': { count: 1 } } };
    const answer = quietAnswer({
      'm.relates_to': {
        ...replyTo(ROOT),
        ...(reason !== 'non-native response' && { rel_type: RelationType.Thread, event_id: ROOT }),
        is_falling_back: reason === 'fallback',
      },
    });
    if (reason === 'reaction') {
      const timeline = room.getUnfilteredTimelineSet();
      await timeline.relations.aggregateChildEvent(
        event('$reaction', 40, 'm.reaction', {
          'm.relates_to': { rel_type: RelationType.Annotation, event_id: ROOT, key: '👍' },
        }),
        timeline,
        root
      );
      expect(getEventReactions(timeline, ROOT)?.getRelations()).toHaveLength(1);
    }
    const events = [root, answer];
    if (reason === 'another response')
      events.push(
        event('$finding', 40, 'm.room.message', {
          msgtype: 'm.text',
          body: 'A real finding',
          'm.relates_to': answer.getWireContent()['m.relates_to'],
        })
      );
    const forksByThread = reason === 'child fork' ? new Map([[ROOT, new Map()]]) : undefined;
    const thread = projectThreadSilentRuns(
      events,
      [],
      ROOT,
      undefined,
      new Set(),
      room,
      false,
      0,
      undefined,
      { forksByThread }
    );
    const classic = projectRoom(events, {
      room,
      showThreadRepliesInRoom: true,
      forksByThread,
    }).projection;
    for (const { rows, foldedRows } of [thread, classic]) {
      expect(rows).toEqual(events);
      expect(foldedRows.has(ROOT)).toBe(false);
      expect(foldedRows.has('$answer')).toBe(true);
    }
  });

  it('keeps the fork point when its audit sorts earlier at the same timestamp', () => {
    const { room } = fixture();
    const root = event(ROOT, 0);
    const trigger = wake('$z-wake', 10);
    const audit = run('$a-audit', 10, { trigger_event_id: trigger.getId() }, reference());
    const projected = projectThreadSilentRuns(
      [root, trigger],
      [audit],
      ROOT,
      trigger,
      new Set(),
      room
    );
    expect(ids(projected.rows)).toEqual([ROOT, '$a-audit', '$z-wake']);
    expect(projected.foldedRows.has('$z-wake')).toBe(false);
  });

  it('keeps a fork prefix when the thread root is not loaded', () => {
    const { room } = fixture();
    const prefix = wake('$prefix-wake', 10);
    const audit = run('$prefix-audit', 20, { trigger_event_id: prefix.getId() }, reference());
    const projected = projectThreadSilentRuns(
      [prefix],
      [audit],
      ROOT,
      undefined,
      new Set(),
      room,
      false,
      1
    );
    expect(ids(projected.rows)).toEqual(['$prefix-wake', '$prefix-audit']);
    expect(projected.foldedRows.has('$prefix-wake')).toBe(false);
  });

  it('keeps fork prefix and non-wake messages, even when a trusted run names them', () => {
    const { room } = fixture();
    const prefix = wake('$prefix', -20);
    const root = wake(ROOT, 0);
    const ordinary = event('$ordinary', 10, 'm.room.message', { msgtype: 'm.text', body: 'Hello' });
    const untrusted = wake('$untrusted', 15);
    untrusted.event.sender = MEMBER;
    const trigger = wake('$trigger', 30);
    const audits = [ROOT, prefix.getId(), ordinary.getId(), untrusted.getId(), trigger.getId()].map(
      (id, index) => run(`$audit-${index}`, 20 + index * 10, { trigger_event_id: id }, reference())
    );
    const p = projectThreadSilentRuns(
      [prefix, root, ordinary, untrusted, trigger, event('$between', 55)],
      audits,
      ROOT,
      undefined,
      new Set(),
      room
    );
    expect(p.rows).toEqual(expect.arrayContaining([prefix, root, ordinary, untrusted]));
    expect(p.rows).not.toContain(trigger);
    expect(p.foldedRows.get('$trigger')).toBe(p.foldedRows.get('$audit-4'));
    expect(p.rows[p.foldedRows.get('$trigger')!]).toBe(audits[4]);
    expect(p.foldedRows.get('$prefix')).toBeUndefined();
  });

  it('decrypts marked thread references in the initial room scan and in live arrivals without a history copy', async () => {
    const { mx, room } = fixture();
    const root = event(ROOT, 0);
    const laterMessage = event('$ordinary', 20);
    const beforeOpen = cipher('$thread-audit', 10, reference());
    const afterOpen = cipher('$live-thread-audit', 30, reference());
    const elsewhere = cipher('$elsewhere', 15, reference('$different'));
    const roomSet = room.getUnfilteredTimelineSet();
    const append = (item: MatrixEvent) => roomSet.addLiveEvent(item, { addToState: false });
    [root, beforeOpen, elsewhere, laterMessage].forEach(append);
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    const decrypt = mockAuditDecrypt(mx);
    const { result } = renderHook(() => {
      const runs = useThreadSilentRuns(room, ROOT);
      return projectThreadSilentRuns([root, laterMessage], runs, ROOT, undefined, new Set(), room);
    });
    await waitFor(() =>
      expect(ids(result.current.rows)).toEqual([ROOT, '$thread-audit', '$ordinary'])
    );
    expect(result.current.view.breaks.has('$thread-audit')).toBe(true);
    act(() => append(afterOpen));
    await waitFor(() =>
      expect(ids(result.current.rows)).toEqual([
        ROOT,
        '$thread-audit',
        '$ordinary',
        '$live-thread-audit',
      ])
    );
    expect(result.current.view.breaks.has('$live-thread-audit')).toBe(true);
    expect(decrypt.mock.calls.map(([item]) => item)).toEqual([beforeOpen, afterOpen]);
  });

  it('keeps a live audit hidden when a content-only redaction arrives before its key, after history is complete', async () => {
    const { mx, room } = fixture();
    const history = deferPage();
    vi.spyOn(mx, 'fetchRelations').mockReturnValue(history.promise);
    const key = defer<void>();
    const id = '$pending-audit';
    const encrypted = cipher(id, 10, reference());
    const plaintext = run(id, 10, {}, reference());
    const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (item) => {
      await item.attemptDecryption({
        decryptEvent: async () => {
          await key.promise;
          return { clearEvent: wire(plaintext) };
        },
      } as never);
      mx.emit(MatrixEventEvent.Decrypted, item);
    });

    render(<ThreadAuditHistory room={room} />);
    await act(async () => history.resolve({ chunk: [] }));
    act(() => room.getUnfilteredTimelineSet().addLiveEvent(encrypted, { addToState: false }));
    expect(decrypt).toHaveBeenCalledWith(encrypted);
    expect(encrypted.isBeingDecrypted()).toBe(true);
    const redaction = event('$redacts-pending-audit', 20, 'm.room.redaction', { redacts: id });
    expect(redaction.event.redacts).toBeUndefined();
    act(() => {
      mx.emit(ClientEvent.Event, redaction);
    });
    await act(async () => {
      key.resolve();
      await decrypt.mock.results[0]?.value;
    });
    expect(screen.queryByRole('button', { name: /Checked/ })).toBeNull();
    expect(encrypted.isRedacted()).toBe(true);
  });

  it.each(['room', 'thread'])(
    'renders a single %s audit as one collapsed row, then opens directly to all details',
    (surface) => {
      const { room } = fixture();
      const audits = [
        run(
          '$solo',
          10,
          { content_truncated: true, prompt_preview: 'Inspect the sample sensor' },
          {
            'io.mindroom.tool_trace': {
              version: 3,
              events: [
                { tool_name: 'read_sensor', tool_call_id: 'read', type: 'tool_call_started' },
                {
                  tool_name: 'read_sensor',
                  tool_call_id: 'read',
                  type: 'tool_call_completed',
                  is_error: true,
                  result_preview: 'Sensor offline',
                },
                {
                  tool_name: 'record_status',
                  tool_call_id: 'record',
                  type: 'tool_call_started',
                },
                { tool_name: 'record_status', tool_call_id: 'record' },
              ],
            },
            'io.mindroom.ai_run': {
              version: 1,
              model: { id: 'example-model' },
              usage: { input_tokens: 50, output_tokens: 10 },
              cost: { usd: 0.02 },
            },
          }
        ),
      ];
      const rows = [event(ROOT, 0), ...audits, event('$after', 20)];
      const projected = projectRoom(rows);
      const { view } = projected;
      const thread = surface === 'thread';
      const sizing = thread
        ? threadTimelineRowSizing({
            replyPolicy: {},
            threadEvents: rows,
            silentRuns: view,
            compactLayout: false,
          })
        : roomTimelineRowSizing({
            replyPolicy: {},
            roomRowsRef: { current: rows },
            membershipFoldsRef: { current: view },
            compactLayout: false,
          });
      expect(sizing.estimateSize(1)).toBe(thread ? 34 : 34.5);
      renderProjectedRoom(room, projected, {
        readUpto: thread ? undefined : 0,
        overrides: thread ? { threadId: ROOT, threadEvents: rows, silentRuns: view } : undefined,
      });
      const pill = screen.getByRole('button', { name: /Checked once.*1 tool error/ });
      expect(pill.getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByText('Inspect the sample sensor')).toBeNull();
      expect(pill.closest('[data-index]')?.textContent).not.toContain('New Messages');
      fireEvent.click(pill);
      expect(pill.getAttribute('aria-expanded')).toBe('true');
      const foldAnchor = pill.closest('[data-quiet-fold-id="$solo"]');
      expect(foldAnchor?.contains(screen.getByText('Inspect the sample sensor'))).toBe(true);
      expect(foldAnchor?.querySelector('[data-message-id]')).toBeNull();
      expect(foldAnchor?.hasAttribute('data-quiet-reading-id')).toBe(false);
      expect(screen.getByText('Some details were truncated.')).toBeTruthy();
      expect(screen.getByText('No reply')).toBeTruthy();
      expect(screen.getByText('fixture-$solo')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Copy ID' })).toBeTruthy();
      expect(screen.getByText(/Example Model.*60 tokens/)).toBeTruthy();
      expect(screen.getByText(/\$0\.02/)).toBeTruthy();
      expect(screen.getAllByText('read_sensor')).toHaveLength(1);
      expect(
        screen
          .getByText('record_status')
          .closest('[data-live-step]')
          ?.getAttribute('data-live-step')
      ).toBe('done');
    }
  );

  it.each([0, 2])(
    'dates an audit after a closed membership fold (window starts at %i)',
    (start) => {
      const { room } = fixture();
      const monday = new Date(2026, 10, 9, 12).getTime() - now;
      const tuesday = new Date(2026, 10, 10, 12).getTime() - now;
      const rows = [
        event('$monday', monday),
        ...[1, 2, 3].map(
          (n) =>
            new MatrixEvent({
              ...wire(event(`$member-${n}`, tuesday + n, 'm.room.member', { membership: 'join' })),
              state_key: `@member${n}:example.org`,
            })
        ),
        run('$tuesday-audit', tuesday + 10),
        event('$tuesday-message', tuesday + 20),
      ];
      const isSkipped = () => false;
      const projected = projectRoom(
        rows,
        undefined,
        isSkipped,
        planMembershipFolds(rows, { isSkipped, pinnedIds: new Set() })
      );
      const { projection, view } = projected;
      expect(ids(projection.rows)).toEqual([
        '$monday',
        '$member-1',
        '$tuesday-audit',
        '$tuesday-message',
      ]);
      const { estimateSize } = roomTimelineRowSizing({
        replyPolicy: {},
        compactLayout: false,
        roomRowsRef: { current: projection.rows },
        activeRangeRef: { current: { start, end: projection.rows.length } },
        membershipFoldsRef: { current: view },
      });
      renderProjectedRoom(room, projected, { indexes: [2 - start, 3 - start], windowStart: start });

      const date = screen.getByRole('separator');
      const auditRow = screen
        .getByRole('button', { name: /Checked once/ })
        .closest('[data-room-row-index]');
      expect(date.closest('[data-room-row-index]')).toBe(auditRow);
      expect(estimateSize(2 - start)).toBe(34.5 + DAY_DIVIDER_ESTIMATE_PX);
    }
  );

  it.each(['room', 'thread'])(
    'estimates a day divider only when a %s audit begins a new day',
    (surface) => {
      const audit = run('$day-fold', new Date(2026, 10, 12, 12).getTime() - now);
      const previous = (day: number) =>
        event('$previous-day', new Date(2026, 10, day, 10).getTime() - now);
      const estimate = (day?: number, chronologicalRoom = false, coarsePointer = false) => {
        const rows = day === undefined ? [audit] : [previous(day), audit];
        const view = viewMembershipFolds(
          [],
          () => false,
          planSilentRunFolds(rows, () => false)
        );
        return (
          surface === 'thread'
            ? threadTimelineRowSizing({
                replyPolicy: {},
                compactLayout: false,
                coarsePointer,
                threadEvents: rows,
                silentRuns: view,
              })
            : roomTimelineRowSizing({
                replyPolicy: {},
                compactLayout: false,
                coarsePointer,
                chronologicalRoom,
                roomRowsRef: { current: rows },
                membershipFoldsRef: { current: view },
              })
        ).estimateSize(rows.length - 1);
      };
      const sameDay = estimate(12);
      expect(sameDay).toBe(surface === 'room' ? 34.5 : 34);
      expect(estimate(12, false, true)).toBe(sameDay + 10);
      expect(estimate(11, false, true)).toBe(sameDay + 10 + DAY_DIVIDER_ESTIMATE_PX);
      expect(estimate(11)).toBe(sameDay + DAY_DIVIDER_ESTIMATE_PX);
      expect(estimate()).toBe(sameDay);
      if (surface === 'room') expect(estimate(undefined, true)).toBe(sameDay + 26);
    }
  );

  it.each([
    ['@visitor:example.org', '@visitor:example.org'],
    ['@mindroom_sample:elsewhere.org', '@mindroom_sample:elsewhere.org'],
    ['@mindroom_sample:example.org', '@sample'],
  ])('attributes an audit from %s to %s', (sender, label) => {
    const item = new MatrixEvent({
      ...wire(run('$attribution', 10, { agent_name: 'sample', description: undefined })),
      sender,
    });
    const audit = readSilentRun(item)!;
    expect(audit.sender).toBe(sender);
    render(<SilentRunBreak runs={[audit]} viewerId={ME} />);
    const pill = screen.getByRole('button', { name: /Checked once/ });
    expect(pill.textContent).not.toContain(label);
    fireEvent.click(pill);
    expect(screen.getAllByText(label)).toHaveLength(1);
    if (label !== '@sample') expect(screen.queryByText('@sample')).toBeNull();
  });

  it.each([3, undefined])('folds reused call IDs in legacy traces (version %s)', (version) => {
    const call = { tool_name: 'sample_sensor', tool_call_id: 'reused' };
    const audit = readSilentRun(
      run(
        '$reused',
        10,
        {},
        {
          'io.mindroom.tool_trace': {
            version,
            events: [
              { ...call, type: 'tool_call_started' },
              { ...call, type: 'tool_call_completed', is_error: true, result_preview: 'Offline' },
              { ...call, type: 'tool_call_started' },
              { tool_name: 'check_power', type: 'tool_call_completed' },
              { ...call, type: 'tool_call_completed', result_preview: 'Sample read' },
            ],
          },
        }
      )
    )!;
    render(<SilentRunBreak runs={[audit]} />);
    fireEvent.click(screen.getByRole('button', { name: /Checked once.*1 tool error/ }));
    const steps = screen.getAllByText(/^(sample_sensor|check_power)$/);
    expect(
      steps.map((node) => [
        node.textContent,
        node.closest('[data-live-step]')?.getAttribute('data-live-step'),
      ])
    ).toEqual([
      ['sample_sensor', 'failed'],
      ['check_power', 'done'],
      ['sample_sensor', 'done'],
    ]);
    screen
      .getAllByRole('button', { name: /sample_sensor/ })
      .forEach((button) => fireEvent.click(button));
    expect(screen.getByText('Offline')).toBeTruthy();
    expect(screen.getByText('Sample read')).toBeTruthy();
  });

  it('keeps separate version 2 audit rows when a refusal reuses an interrupted call ID', () => {
    const call = { tool_name: 'echo', tool_call_id: 'a' };
    const audit = readSilentRun(
      run(
        '$reused-after-restart',
        10,
        {},
        {
          'io.mindroom.tool_trace': {
            version: 2,
            events: [
              { ...call, type: 'tool_call_started', args_preview: 'text=before' },
              {
                ...call,
                type: 'tool_call_completed',
                is_error: true,
                result_preview: 'Invalid tool arguments',
              },
            ],
          },
        }
      )
    )!;
    render(<SilentRunBreak runs={[audit]} />);
    fireEvent.click(screen.getByRole('button', { name: /Checked once.*1 tool error/ }));
    const rows = screen
      .getAllByText('echo')
      .map((tool) => tool.closest<HTMLElement>('[data-live-step]')!);
    expect(rows.map((row) => row.dataset.liveStep)).toEqual(['waiting', 'failed']);
    const interrupted = within(rows[0]!);
    const refused = within(rows[1]!);
    expect(interrupted.getByText(/before/)).toBeTruthy();
    fireEvent.click(refused.getByRole('button', { name: /echo/ }));
    expect(refused.getByText('Invalid tool arguments')).toBeTruthy();
    expect(refused.queryByText(/before/)).toBeNull();
  });

  it('shows a silent run handoff as history without a result or errors', () => {
    const call = {
      ...handoff.trace.events[1],
      args_preview: undefined,
      is_error: true,
      started_at: 100,
      ended_at: 120,
      result_preview: 'Not a result.',
    };
    const audit = readSilentRun(
      run('$handoff', 10, {}, { 'io.mindroom.tool_trace': { version: 2, events: [call] } })
    )!;
    render(<SilentRunBreak runs={[audit]} />);
    const pill = screen.getByRole('button', { name: /Checked once/ });
    fireEvent.click(pill);
    const step = screen.getByText('Continued in background').closest('[data-live-step]');
    expect(step?.getAttribute('data-live-step')).toBe('handedOff');
    expect(step?.querySelector('button, [data-live-step-elapsed]')).toBeNull();
    expect(pill.textContent).not.toMatch(/tool errors?/);
  });

  it('shows the truncation notice when only the tool trace was truncated', () => {
    const audit = readSilentRun(
      run(
        '$trace-truncated',
        10,
        {},
        {
          'io.mindroom.tool_trace': { version: 3, content_truncated: true },
        }
      )
    )!;
    expect(audit.truncated).toBe(true);
    render(<SilentRunBreak runs={[audit]} />);
    fireEvent.click(screen.getByRole('button', { name: /Checked once/ }));
    expect(screen.getByText('Some details were truncated.')).toBeTruthy();
  });

  it.each([
    { windowStart: 0, readUpto: 0, showsDivider: false, skippedAudit: false },
    { windowStart: 3, readUpto: 1, showsDivider: true, skippedAudit: false },
    { windowStart: 3, readUpto: 1, showsDivider: true, skippedAudit: true },
  ])(
    'preserves the unread boundary across an offscreen audit: %j',
    ({ windowStart, readUpto, showsDivider, skippedAudit }) => {
      const { room } = fixture();
      const audit = run('$fold-before-window', 30);
      const rows = [
        event('$last-read', 10),
        event('$earlier-message', 20),
        audit,
        event('$mounted-message', 40),
      ];
      const projected = projectRoom(rows, undefined, (event) => skippedAudit && event === audit);
      const wireContent = vi.spyOn(audit, 'getWireContent');
      renderProjectedRoom(room, projected, { indexes: [3 - windowStart], windowStart, readUpto });
      if (windowStart && !skippedAudit) expect(wireContent).not.toHaveBeenCalled();
      expect(!!screen.queryByText('New Messages')).toBe(showsDivider);
      expect(screen.getByText('$mounted-message')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Checked/ })).toBeNull();
    }
  );

  const scheduledPrompt = (extra = {}) =>
    event('$trigger', 20, 'm.room.message', {
      msgtype: 'm.text',
      body: 'Check the sample',
      'com.mindroom.source_kind': 'scheduled',
      'io.mindroom.scheduled_task_id': 'sample-task',
      ...extra,
    });

  it.each(['room', 'thread'] as const)(
    'saves the absorbed prompt in a %s audit-only fold',
    (surface) => {
      const { room } = fixture();
      const thread = surface === 'thread';
      const prompt = scheduledPrompt(
        thread ? { 'm.relates_to': { rel_type: RelationType.Thread, event_id: ROOT } } : {}
      );
      const audit = run('$audit', 40, {}, thread ? reference() : {});
      const quiet = thread
        ? projectThreadSilentRuns([prompt], [audit], ROOT, undefined, new Set(), room)
        : undefined;
      const { container } = quiet
        ? renderProjectedRoom(
            room,
            { entries: [], projection: quiet, view: quiet.view },
            {
              overrides: { threadId: ROOT, threadEvents: quiet.rows, silentRuns: quiet.view },
            }
          )
        : renderProjectedRoom(room, projectRoom([prompt, audit], { room }));
      const pill = screen.getByRole('button', { name: /Checked once/ });
      fireEvent.click(pill);
      expect(pill.getAttribute('aria-expanded')).toBe('true');
      const tile = pill.closest('[data-quiet-fold-id="$audit"]')!;
      vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 120));
      vi.spyOn(container, 'clientHeight', 'get').mockReturnValue(120);
      vi.spyOn(container, 'scrollHeight', 'get').mockReturnValue(800);
      vi.spyOn(tile, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -50, 320, 240));
      const place = { eventId: '$trigger', offset: -50, preserveFold: true };
      if (thread) {
        const memory: ThreadReadingMemory = {};
        renderHook(() => useThreadReadingPlace(memory, container, false, { current: false }));
        memory.capture?.();
        expect(memory.place).toEqual(place);
        return;
      }
      const memoryRef = { current: undefined as RoomRowsPlace | undefined };
      const scrollRef = { current: container };
      const capture = renderHook(() =>
        useThreadReturnPlace({
          memoryRef,
          roomId: room.roomId,
          eventId: undefined,
          roomRowsShown: true,
          latestAtTop: false,
          scrollRef,
        })
      );
      capture.unmount();
      expect(memoryRef.current).toEqual({ roomId: room.roomId, ...place });
    }
  );

  it('restores encrypted inline images when expanding a paired schedule', async ({
    onTestFinished,
  }) => {
    const { mx, room } = fixture();
    const valid = 'mxc://example.org/sample-image';
    const malformed = 'mxc://example.org/invalid-image';
    const prompt = scheduledPrompt({
      format: 'org.matrix.custom.html',
      formatted_body: `<p><img src="${valid}" alt="Sample image"><img src="${malformed}" alt="Invalid image"></p>`,
      [INLINE_MEDIA_CONTENT_KEY]: {
        [valid]: {
          url: valid,
          v: 'v2',
          key: {
            kty: 'oct',
            key_ops: ['encrypt', 'decrypt'],
            alg: 'A256CTR',
            k: 'sample',
            ext: true,
          },
          iv: 'sample',
          hashes: { sha256: 'sample' },
          mimetype: 'image/png',
        },
        [malformed]: { url: malformed, v: 'v1' },
      },
    });
    const audit = run('$audit-inline-images', 40, { description: 'Check sample images' });
    const projected = projectRoom([prompt, audit], { room });
    expect(projected.projection.rows).toEqual([audit]);

    const blobUrl = 'blob:sample-image';
    const load = vi
      .spyOn(imageOriginal, 'loadImageOriginal')
      .mockResolvedValue(loadedImage(blobUrl));
    onTestFinished(() => {
      load.mockRestore();
    });
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetch);
    renderProjectedRoom(room, projected);
    fireEvent.click(screen.getByRole('button', { name: /nothing to report/i }));
    expect(load).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /check sample images/i, expanded: false }));

    expect.soft(screen.queryByRole('button', { name: 'Invalid image' })).toBeNull();
    const image = await screen.findByRole('img', { name: 'Sample image' });
    expect(image.getAttribute('src')).toBe(blobUrl);
    expect(load).toHaveBeenCalledExactlyOnceWith(
      mx,
      expect.objectContaining({
        url: valid,
        encInfo: expect.objectContaining({ url: valid, v: 'v2' }),
        owner: {
          roomId: ROOM,
          eventId: '$trigger',
          revisionTs: prompt.getTs(),
          revisionId: '',
          redacted: false,
        },
      })
    );
    expect(screen.getByText('Invalid image')).toBeTruthy();
    expect(screen.queryByRole('img', { name: 'Invalid image' })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'places room unread on an audit holding an unread scheduled prompt (later message=%s)',
    (later) => {
      const { room } = fixture();
      const rows = [
        event('$read', 10),
        scheduledPrompt(),
        run('$audit', 40, { task_id: 'sample-task' }),
        ...(later ? [event('$later', 50)] : []),
      ];
      const projected = projectRoom(rows, { room });
      const { projection } = projected;
      expect(ids(projection.rows)).toEqual(['$read', '$audit', ...(later ? ['$later'] : [])]);
      renderProjectedRoom(room, projected, { readUpto: 0 });
      expect(
        screen
          .getByText('New Messages')
          .closest('[data-room-row-index]')
          ?.querySelector('[data-silent-run-break]')
      ).toBeTruthy();
    }
  );

  it.each([0, 2])(
    'seeds room unread past a fold whose prompt precedes an unread message (window start=%s)',
    (windowStart) => {
      const { room } = fixture();
      const rows = [
        scheduledPrompt(),
        event('$unread', 30),
        run('$audit', 40, { task_id: 'sample-task' }),
        event('$later', 50),
      ];
      const projected = projectRoom(rows, { room });
      const { projection } = projected;
      expect(ids(projection.rows)).toEqual(['$unread', '$audit', '$later']);
      renderProjectedRoom(room, projected, {
        indexes: [2 - windowStart],
        windowStart,
        readUpto: 0,
      });
      expect(screen.getByText('$later')).toBeTruthy();
      expect(screen.queryByText('New Messages')).toBeNull();
    }
  );

  it('does not advance room unread past an already-read reply with a bare audit in its fold', () => {
    const { room } = fixture();
    const rows = [quietAnswer(), run('$audit', 40), event('$later', 50)];
    const projected = projectRoom(rows, { room });
    const { projection } = projected;
    expect(ids(projection.rows)).toEqual(['$answer', '$later']);
    renderProjectedRoom(room, projected, { readUpto: 0 });
    expect(
      screen.getByText('New Messages').closest('[data-room-row-index]')?.textContent
    ).toContain('$later');
  });

  it('folds the window as a unit and shows the newest ten runs before the full list and inline sub-disclosure', () => {
    const { room } = fixture();
    const rows = Array.from({ length: 12 }, (_, index) =>
      run(
        `$${index}`,
        index,
        { outcome: 'suppressed' },
        index
          ? {}
          : {
              'io.mindroom.tool_trace': {
                version: 2,
                events: [{ tool_name: 'compare_samples', is_error: true }],
              },
            }
      )
    );
    const projected = projectRoom(rows);
    const { projection } = projected;
    expect(ids(projection.rows)).toEqual(['$0']);
    expect(rowRangeOfLoaded(projection, { start: 3, end: 6 })).toEqual({ start: 0, end: 1 });
    renderProjectedRoom(room, projected);
    fireEvent.click(screen.getByRole('button', { name: /Checked 12 times.*1 tool error/ }));
    expect(screen.getAllByRole('button', { name: /Sample check/ })).toHaveLength(10);
    expect(screen.getAllByRole('button', { name: /Sample check/ })[0]?.textContent).toContain(
      '$11'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Show all 12 runs' }));
    expect(screen.getAllByRole('button', { name: /Sample check/ })).toHaveLength(12);
    const item = screen.getByRole('button', { name: /Sample check \$0.*1 tool error/ });
    const time = item.querySelector('time')?.textContent;
    fireEvent.click(item);
    expect(item.getAttribute('aria-expanded')).toBe('true');
    const row = within(item.parentElement!);
    expect(row.getByText('Hidden by hook')).toBeTruthy();
    expect(row.getAllByText('Sample check $0')).toHaveLength(1);
    expect(row.getAllByText(time!)).toHaveLength(1);
    expect(row.getByText('compare_samples')).toBeTruthy();
    fireEvent.click(item);
    expect(row.queryByText('compare_samples')).toBeNull();
  });

  it.each([
    ['Sample sensor check', true],
    ['Another check', false],
  ])('labels two silent runs when the second description is %s', (description, shared) => {
    const first = readSilentRun(run('$first', 10, { description: 'Sample sensor check' }))!;
    const second = readSilentRun(run('$second', 20, { description }))!;
    render(<SilentRunBreak runs={[first, second]} />);
    expect(
      screen
        .getByRole('button', { name: /Checked 2 times/ })
        .textContent?.includes('Sample sensor check')
    ).toBe(shared);
  });

  it('labels mixed checks without claiming nothing to report, using the reader’s clock and date', () => {
    const store = createStore();
    const initial = store.get(settingsAtom);
    store.set(settingsAtom, { ...initial, hour24Clock: true, dateFormatString: 'YYYY/MM/DD' });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 2, 22));
    try {
      const { room } = fixture();
      const root = event(ROOT, 0);
      const trigger = wake('$trigger-day', 10);
      const yesterday = new Date(2026, 10, 1, 23, 40).getTime() - now;
      const today = new Date(2026, 10, 2, 20, 31).getTime() - now;
      const audits = [
        run(
          '$matched',
          yesterday,
          { trigger_event_id: trigger.getId(), description: undefined },
          { ...reference(), 'com.mindroom.source_kind': undefined }
        ),
        run(
          '$unmatched',
          today,
          { outcome: 'suppressed', description: undefined },
          {
            ...reference(),
            'io.mindroom.tool_trace': {
              version: 3,
              events: [
                {
                  type: 'tool_call_completed',
                  tool_name: 'read_sensor',
                  is_error: true,
                },
              ],
            },
          }
        ),
      ];
      const view = projectThreadSilentRuns(
        [root, trigger],
        audits,
        ROOT,
        undefined,
        new Set(),
        room
      ).view;
      const fold = view.breaks.get('$matched')!.fold;
      if (!('runs' in fold)) throw new Error('Expected a run fold');
      const show = (runs: typeof fold.runs) => (
        <Provider store={store}>
          <SilentRunBreak runs={runs} />
        </Provider>
      );
      const { rerender } = render(show(fold.runs));
      const mixed = screen.getByRole('button', {
        name: /^Checked 2 times\s*·\s*20:31\s*·\s*1 tool error$/,
      });
      expect(mixed.hasAttribute('aria-label')).toBe(false);
      rerender(show(fold.runs.slice(0, 1)));
      expect(
        screen.getByRole('button', {
          name: /^Checked 1 update · nothing to report\s*·\s*Yesterday$/,
        })
      ).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /Checked 1 update/ }));
      expect(
        screen.getByRole('button', { name: /Pull request update.*Yesterday 23:40/ })
      ).toBeTruthy();
      vi.setSystemTime(new Date(2026, 10, 4));
      rerender(show([fold.runs[0]!]));
      expect(
        screen.getByRole('button', {
          name: /^Checked 1 update · nothing to report\s*·\s*2026\/11\/01$/,
        })
      ).toBeTruthy();
    } finally {
      act(() => store.set(settingsAtom, initial));
      vi.useRealTimers();
    }
  });

  it('names unloaded reactive and external trigger runs without exposing task IDs in the list', () => {
    const runs = ['reactive_trigger', 'external_trigger'].map((source, index) =>
      readSilentRun(
        run(
          `$unloaded-${index}`,
          10 + index,
          { description: undefined },
          { 'com.mindroom.source_kind': source }
        )
      )!
    );
    render(<SilentRunBreak runs={runs} />);
    fireEvent.click(screen.getByRole('button', { name: /Checked 2 updates/ }));
    expect(screen.getAllByRole('button', { name: /^Trigger/ })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /fixture-\$/ })).toBeNull();
  });

  it('counts senders by Matrix ID when an audit has a short label and its quiet reply does not', () => {
    const { room } = fixture();
    const [quiet] = planSilentRunFolds([quietAnswer()], () => false, { room });
    const audit = readSilentRun(run('$audit', 40))!;
    const other = { ...audit, id: '$other', sender: '@mindroom_other:example.org', agent: 'other' };
    render(<SilentRunBreak runs={[audit, ...quiet!.runs, other]} viewerId={ME} />);
    const label = screen.getByRole('button', { name: /nothing to report/i });
    expect(label.textContent).toContain('@fixture, @other');
    expect(label.textContent).not.toContain('@mindroom_fixture:example.org');
  });

  it('shows a shared task and sender once in the panel and leaves only times and stats on its run buttons', () => {
    const audit = (id: string, offset: number) =>
      readSilentRun(
        run(
          id,
          offset,
          { description: 'Check sample battery' },
          {
            'io.mindroom.tool_trace': { version: 2, events: [{ tool_name: 'read_sample' }] },
          }
        )
      )!;
    render(
      <SilentRunBreak runs={[audit('$same-first', 0), audit('$same-last', 60_000)]} viewerId={ME} />
    );
    const pill = screen.getByRole('button', { name: /Checked 2 times/ });
    fireEvent.click(pill);
    const items = screen.getAllByRole('button', { name: /1 tool/ });
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).not.toContain('Check sample battery');
    fireEvent.click(items[0]!);
    expect(
      screen.getAllByText('Check sample battery').filter((node) => !pill.contains(node))
    ).toHaveLength(1);
    expect(screen.getAllByText('@fixture')).toHaveLength(1);
  });

  it('publishes one SDK snapshot per encrypted page without delaying earlier keys or live audits', async () => {
    const { mx, room, live } = fixture();
    const last = deferPage();
    const lastKey = defer<void>();
    const decode = mockAuditDecrypt(mx);
    const decrypt = decode.getMockImplementation()!;
    decode.mockImplementation((item) => {
      if (item.getId() === '$earlier-key') return Promise.resolve();
      if (item.getId() === '$last-key') return lastKey.promise.then(() => decrypt(item));
      return decrypt(item);
    });
    const encrypted = (id: string, ts: number) => wire(cipher(id, ts, reference()));
    live.push(run('$initial-live', 30, {}, reference()));
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({
        chunk: [encrypted('$first-page', 20), encrypted('$earlier-key', 25)],
        next_batch: 'older',
      })
      .mockReturnValueOnce(last.promise);
    const changes = vi.fn();
    const unsubscribe = subscribeLoadedThreadSilentRuns(room, ROOT, changes);
    const { result } = renderHook(() => useThreadSilentRuns(room, ROOT));
    expect(ids(result.current)).toEqual(['$initial-live']);
    const initial = result.current;
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(changes).toHaveBeenCalledOnce();
    expect(result.current).toBe(initial);
    expect(getLoadedThreadSilentRuns(room, ROOT).complete).toBe(false);
    expect(ids(getLoadedThreadSilentRuns(room, ROOT).events)).toEqual([
      '$first-page',
      '$initial-live',
    ]);
    await act(async () => {
      last.resolve({ chunk: [encrypted('$last-page', 10), encrypted('$last-key', 15)] });
    });
    expect(changes).toHaveBeenCalledOnce();
    await act(async () => decrypt(room.getKnownEvent('$earlier-key')!));
    expect(changes).toHaveBeenCalledTimes(2);
    expect(ids(getLoadedThreadSilentRuns(room, ROOT).events)).toEqual([
      '$first-page',
      '$earlier-key',
      '$initial-live',
    ]);
    act(() => {
      mx.emit(ClientEvent.Event, run('$new-live', 40, {}, reference()));
    });
    expect(changes).toHaveBeenCalledTimes(3);
    expect(ids(result.current)).toEqual(['$initial-live', '$new-live']);
    await act(async () => lastKey.resolve());
    expect(changes).toHaveBeenCalledTimes(4);
    const loaded = getLoadedThreadSilentRuns(room, ROOT);
    expect(loaded.complete).toBe(true);
    expect(ids(loaded.events)).toEqual([
      '$last-page',
      '$last-key',
      '$first-page',
      '$earlier-key',
      '$initial-live',
      '$new-live',
    ]);
    expect(ids(result.current).sort()).toEqual(ids(loaded.events).sort());
    unsubscribe();
  });

  it('publishes empty exhaustion and follows unreadable live and detached candidates', async () => {
    const { mx, room } = fixture();
    const page = deferPage();
    const pending = cipher('$pending', 20, reference());
    const failed = cipher('$failed', 30, reference());
    await failed.attemptDecryption({
      decryptEvent: async () => {
        throw new DecryptionError(
          DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID,
          'No key'
        );
      },
    } as never);
    expect(failed.isDecryptionFailure()).toBe(true);
    const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockResolvedValue(undefined);
    const fetch = vi.spyOn(mx, 'fetchRelations').mockReturnValue(page.promise);
    const changes: boolean[] = [];
    const unsubscribe = subscribeLoadedThreadSilentRuns(room, ROOT, () => {
      changes.push(getLoadedThreadSilentRuns(room, ROOT).complete);
    });
    const hook = renderHook(() => useThreadSilentRuns(room, ROOT));
    await act(async () => page.resolve({ chunk: [] }));
    expect(changes).toEqual([true]);

    await act(async () => room.addLiveEvents([pending, failed], { addToState: false }));
    expect(decrypt.mock.calls.map(([item]) => item)).toEqual([pending]);
    expect(changes).toEqual([true, false]);
    await act(async () => {
      await pending.attemptDecryption({
        decryptEvent: async () => ({ clearEvent: event('$pending', 20).event }),
      } as never);
      mx.emit(MatrixEventEvent.Decrypted, pending);
    });
    expect(changes).toEqual([true, false]);

    // Recovery can redact an unreadable candidate without emitting a Room redaction.
    await act(async () => {
      failed.makeRedacted(event('$removed', 40, 'm.room.redaction'), room);
    });
    expect(changes).toEqual([true, false, true]);

    const detached = cipher('$detached-pending', 50, reference());
    fetch.mockResolvedValue({ chunk: [wire(detached)] });
    act(() => room.resetLiveTimeline('gap', null));
    await waitFor(() => expect(room.getKnownEvent('$detached-pending')).toBeDefined());
    const target = room.getKnownEvent('$detached-pending')!;
    expect(changes).toEqual([true, false, true, false]);
    await act(async () => {
      await target.attemptDecryption({
        decryptEvent: async () => ({ clearEvent: event('$detached-pending', 50).event }),
      } as never);
      mx.emit(MatrixEventEvent.Decrypted, target);
    });
    expect(changes).toEqual([true, false, true, false, true]);
    hook.unmount();
    expect(room.getKnownEvent('$detached-pending')).toBeUndefined();
    expect(changes).toEqual([true, false, true, false, true, false]);
    unsubscribe();
  });

  it('publishes loaded audits but not complete coverage when the server repeats its cursor', async () => {
    const { mx, room } = fixture();
    const audit = run('$partial', 10, {}, reference());
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({ chunk: [], next_batch: 'loop' })
      .mockResolvedValue({ chunk: [wire(audit)], next_batch: 'loop' });
    const { result } = renderHook(() => useThreadSilentRuns(room, ROOT));
    await waitFor(() => expect(ids(result.current)).toEqual(['$partial']));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(getLoadedThreadSilentRuns(room, ROOT)).toEqual({
      events: result.current,
      complete: false,
    });
  });

  it('merges live events and paged Matrix references, filters after decryption, deduplicates and interleaves', async () => {
    const { mx, room, live } = fixture();
    const first = run('$audit-early', 10, {}, reference());
    const current = run('$audit-live', 30, { thread_id: ROOT });
    const encrypted = event('$cipher', 20, 'm.room.encrypted', {
      ...reference(),
      ...silent,
      ciphertext: 'placeholder',
    });
    const unrelated = event('$unrelated', 29, 'm.room.encrypted', reference());
    const wrong = run('$elsewhere', 11, {}, reference('$different'));
    live.push(current);
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({
        chunk: [current, first, wrong, unrelated].map(wire),
        next_batch: 'next',
      })
      .mockResolvedValueOnce({ chunk: [wire(encrypted)] });
    const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (item) => {
      if (!item.isEncrypted()) return;
      const clear = run('$cipher', 20);
      await item.attemptDecryption({
        decryptEvent: async () => ({ clearEvent: clear.event }),
      } as never);
    });
    const hook = renderHook(({ root }) => useThreadSilentRuns(room, root), {
      initialProps: { root: ROOT },
    });
    await waitFor(() =>
      expect(ids(hook.result.current).sort()).toEqual(['$audit-early', '$audit-live', '$cipher'])
    );
    const options = expect.objectContaining({
      dir: 'b',
      limit: 100,
      abortSignal: expect.any(AbortSignal),
    });
    expect(fetch).toHaveBeenNthCalledWith(1, ROOM, ROOT, 'm.reference', null, options);
    expect(fetch.mock.calls[1]?.[4]?.from).toBe('next');
    expect(decrypt.mock.calls.some(([item]) => item.getId() === '$unrelated')).toBe(false);
    const fresh = run('$audit-new', 35, {}, reference());
    act(() => {
      room.emit(RoomEvent.Timeline, fresh, room, false, false, {
        liveEvent: true,
        timeline: room.getLiveTimeline(),
      });
    });
    const projection = projectThreadSilentRuns(
      [event(ROOT, 0), event('$reply', 25)],
      hook.result.current,
      ROOT,
      undefined,
      new Set(),
      room
    );
    expect(ids(projection.rows)).toEqual([ROOT, '$audit-early', '$reply', '$audit-live']);
    expect(projection.foldedRows.get('$cipher')).toBe(1);
    expect(projection.foldedRows.get('$audit-new')).toBe(3);
    hook.rerender({ root: '$different' });
    expect(hook.result.current).toEqual([]);
  });

  it('hides departed agent ciphertext but still discovers the thread audit on open', async () => {
    const { mx, room, live } = fixture();
    bindRoster(room);
    const audit = new MatrixEvent({
      ...wire(cipher('$departed-audit', 10, reference())),
      sender: ROSTER_AGENT,
    });
    live.push(
      audit,
      new MatrixEvent({ ...wire(cipher('$departed-room-audit', 20)), sender: ROSTER_AGENT }),
      new MatrixEvent({ ...wire(cipher('$marked-member-message', 30)), sender: MEMBER })
    );
    bindRoster(room, 'leave');
    expect(isSilentScheduledEvent(audit, room)).toBe(false);
    setKnownMindroomAgents(ME, new Set([ROSTER_AGENT]));

    expect({
      allThreads: scanStandaloneThreadEntries(room, ME).entries.map(
        ({ threadRootId }) => threadRootId
      ),
      classic: ids(
        getRenderableEvents(
          [room.getLiveTimeline()],
          room,
          undefined,
          new Set(),
          false,
          false,
          false
        )
      ),
    }).toEqual({
      allThreads: ['$marked-member-message'],
      classic: ['$marked-member-message'],
    });

    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    mockAuditDecrypt(mx);
    const { result } = renderHook(() => useThreadSilentRuns(room, ROOT));
    await waitFor(() =>
      expect(result.current.map(readSilentRun)).toMatchObject([
        { id: '$departed-audit', sender: ROSTER_AGENT },
      ])
    );
  });

  it.each(['history', 'history after leave', 'live'])(
    'discovers %s thread audits without hiding ordinary references',
    async (source) => {
      const { mx, room } = fixture();
      bindRoster(room, source === 'history after leave' ? 'leave' : 'join');
      if (source === 'history after leave') setKnownMindroomAgents(ME, new Set([ROSTER_AGENT]));
      const audit = new MatrixEvent({
        ...wire(cipher('$roster-audit', 10, reference())),
        sender: ROSTER_AGENT,
      });
      const other = new MatrixEvent({
        ...wire(cipher('$ordinary-reference', 20, reference())),
        sender: MEMBER,
      });
      vi.spyOn(mx, 'fetchRelations').mockResolvedValue({
        chunk: source === 'live' ? [] : [wire(audit), wire(other)],
      });
      const ordinary = event('$ordinary-reference', 20, 'm.room.message', {
        ...silent,
        msgtype: 'm.text',
        body: 'Sample message',
      });
      const decrypt = mockAuditDecrypt(mx, (item) =>
        item.getSender() === MEMBER ? ordinary : run(item.getId()!, item.getTs() - now)
      );
      const { result } = renderHook(() => useThreadSilentRuns(room, ROOT));
      if (source === 'live') {
        act(() => {
          mx.emit(ClientEvent.Event, audit);
          mx.emit(ClientEvent.Event, other);
        });
      }
      await waitFor(() =>
        expect(result.current.map(readSilentRun)).toMatchObject([
          { id: '$roster-audit', sender: ROSTER_AGENT },
        ])
      );
      expect(decrypt.mock.calls.map(([item]) => item.getId())).toEqual([
        '$roster-audit',
        '$ordinary-reference',
      ]);
      const message = room.getKnownEvent('$ordinary-reference')!;
      await waitFor(() => expect(message.getType()).toBe('m.room.message'));
      const projection = projectThreadSilentRuns(
        [event(ROOT, 0), message],
        result.current,
        ROOT,
        undefined,
        new Set(),
        room
      );
      expect(ids(projection.rows)).toContain('$ordinary-reference');
    }
  );

  it('authorizes detached sync redactions against the SDK target, even when the page arrives later', async () => {
    const { mx, room } = fixture();
    const old = run('$detached', 30, { prompt_preview: 'Sample details' }, reference());
    const other = run('$retained', 10, {}, reference());
    const removedBeforeArrival = run('$removed-in-flight', 5, {}, reference());
    const visitor = '@visitor:elsewhere.org';
    room.currentState.setStateEvents([
      new MatrixEvent({
        ...wire(event('$power', 0, 'm.room.power_levels', { redact: 50, users_default: 0 })),
        state_key: '',
      }),
      new MatrixEvent({
        ...wire(event('$member', 0, 'm.room.member', { membership: 'join' })),
        sender: visitor,
        state_key: visitor,
      }),
    ]);
    const late = deferPage();
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({ chunk: [wire(old)], next_batch: 'older' })
      .mockReturnValueOnce(late.promise);
    const hook = renderHook(() => useThreadSilentRuns(room, ROOT));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const detached = room.getKnownEvent('$detached');
    expect(detached).toBeDefined();
    expect(room.getTimelineForEvent('$detached')).toBeNull();

    const target = { redacts: '$detached' };
    const pending = event('~redaction', 40, 'm.room.redaction', target);
    pending.setStatus(EventStatus.SENDING);
    const deny = (id: string, victim: string) =>
      new MatrixEvent({
        ...wire(event(id, 40, 'm.room.redaction', { redacts: victim })),
        sender: visitor,
        redacts: victim,
      });
    act(() => {
      mx.emit(ClientEvent.Event, pending);
      mx.emit(ClientEvent.Event, event('$not-redaction', 41, 'm.room.message', target));
      mx.emit(
        ClientEvent.Event,
        new MatrixEvent({
          ...wire(event('$other-room', 42, 'm.room.redaction', target)),
          room_id: '!other:example.org',
        })
      );
      mx.emit(ClientEvent.Event, deny('$denied', '$detached'));
      mx.emit(ClientEvent.Event, deny('$early-denied', '$retained'));
      mx.emit(
        ClientEvent.Event,
        event('$early-allowed', 42, 'm.room.redaction', {
          redacts: '$removed-in-flight',
        })
      );
    });
    expect(readSilentRun(detached!)?.prompt).toBe('Sample details');
    act(() => {
      mx.emit(ClientEvent.Event, event('$redaction', 43, 'm.room.redaction', target));
    });
    expect(hook.result.current).toEqual([]);
    expect(room.getKnownEvent('$detached')?.isRedacted()).toBe(true);
    await act(async () => late.resolve({ chunk: [old, other, removedBeforeArrival].map(wire) }));
    expect(ids(hook.result.current)).toEqual(['$retained']);
    expect(getLoadedThreadSilentRuns(room, ROOT)).toEqual({
      events: hook.result.current,
      complete: true,
    });
    expect(room.getKnownEvent('$removed-in-flight')?.isRedacted()).toBe(true);
    hook.unmount();
    expect(getLoadedThreadSilentRuns(room, ROOT)).toEqual({ events: [], complete: false });
    expect(room.getKnownEvent('$detached')).toBeUndefined();
    expect(room.getKnownEvent('$retained')).toBeUndefined();
  });

  it('keeps detached recovery redaction working after the first thread view closes', async () => {
    const { mx, room } = fixture();
    const audit = run('$recovered', 10, { prompt_preview: 'Sample recovered prompt' }, reference());
    const visitor = '@visitor:elsewhere.org';
    room.currentState.setStateEvents([
      new MatrixEvent({
        ...wire(event('$power', 0, 'm.room.power_levels', { redact: 50, users_default: 0 })),
        state_key: '',
      }),
      new MatrixEvent({
        ...wire(event('$member', 0, 'm.room.member', { membership: 'join' })),
        sender: visitor,
        state_key: visitor,
      }),
    ]);
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [wire(audit)] });
    const onRoomRedaction = vi.fn();
    room.on(RoomEvent.Redaction, onRoomRedaction);
    const first = renderHook(() => useThreadSilentRuns(room, ROOT));
    await waitFor(() => expect(ids(first.result.current)).toEqual(['$recovered']));
    const view = render(<ThreadAuditHistory room={room} />);
    fireEvent.click(await screen.findByRole('button', { name: /Checked once/ }));
    expect(screen.getByText('Sample recovered prompt')).toBeTruthy();
    const target = room.getKnownEvent('$recovered');
    expect(target).toBeDefined();
    expect(room.getTimelineForEvent('$recovered')).toBeNull();

    const redaction = (id: string, sender: string) =>
      new MatrixEvent({
        ...wire(event(id, 20, 'm.room.redaction')),
        sender,
        redacts: '$recovered',
      });
    await act(async () => {
      mx.emit(ClientEvent.Event, redaction('$denied', visitor));
    });
    expect(target?.isRedacted()).toBe(false);
    expect(screen.getByText('Sample recovered prompt')).toBeTruthy();

    first.unmount();
    expect(getLoadedThreadSilentRuns(room, ROOT)).toEqual({ events: [target], complete: true });
    const readAfterChange = vi.fn(() => getLoadedThreadSilentRuns(room, ROOT));
    const unsubscribe = subscribeLoadedThreadSilentRuns(room, ROOT, readAfterChange);
    await act(async () => {
      room.tryApplyRedaction(redaction('$recovery', audit.getSender()!), [], false);
    });
    expect(onRoomRedaction).not.toHaveBeenCalled();
    expect(target?.isRedacted()).toBe(true);
    expect(readAfterChange).toHaveBeenCalledOnce();
    expect(readAfterChange).toHaveReturnedWith({ events: [], complete: true });
    expect(screen.queryByText('Sample recovered prompt')).toBeNull();
    expect(screen.queryByRole('button', { name: /Checked/ })).toBeNull();
    view.unmount();
    expect(room.getKnownEvent('$recovered')).toBeUndefined();
    expect(getLoadedThreadSilentRuns(room, ROOT)).toEqual({ events: [], complete: false });
    unsubscribe();
  });

  it('filters ignored and invalid carriers even if the SDK put them in ordinary thread rows', async () => {
    const { mx, room } = fixture();
    const ignoredAudit = run('$ignored-audit', 10, {}, reference());
    const invalidAudit = run('$future-version', 15, { version: 2 }, reference());
    const markedCiphertext = cipher('$marked-ciphertext', 20, reference());
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({
      chunk: [ignoredAudit, invalidAudit].map(wire),
    });
    const { result } = renderHook(() => useThreadSilentRuns(room, ROOT));
    await waitFor(() => expect(ids(result.current)).toEqual(['$ignored-audit']));
    const projection = projectThreadSilentRuns(
      [event(ROOT, 0), ignoredAudit, invalidAudit, markedCiphertext, event('$reply', 30)],
      result.current,
      ROOT,
      undefined,
      new Set([ignoredAudit.getSender()!]),
      room
    );
    expect(ids(projection.rows)).toEqual([ROOT, '$reply']);
    expect(projection.view.breaks.size).toBe(0);
  });

  it('replaces detached history after a room timeline reset and drops results from the aborted page', async () => {
    const { mx, room } = fixture();
    const stale = run('$stale-audit', 10, {}, reference());
    const redacted = run('$redacted-during-reset', 11, {}, reference());
    const late = run('$late-audit', 5, {}, reference());
    const fresh = run('$current-audit', 20, {}, reference());
    const inFlight = deferPage();
    const refreshed = deferPage();
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({ chunk: [wire(stale), wire(redacted)] })
      .mockReturnValueOnce(inFlight.promise)
      .mockReturnValueOnce(refreshed.promise);
    const { result } = renderHook(() => useThreadSilentRuns(room, ROOT));
    await waitFor(() =>
      expect(ids(result.current)).toEqual(['$stale-audit', '$redacted-during-reset'])
    );
    const previous = result.current;
    expect(getLoadedThreadSilentRuns(room, ROOT).complete).toBe(true);
    act(() => room.resetLiveTimeline('first-gap', null));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result.current).toBe(previous);
    expect(getLoadedThreadSilentRuns(room, ROOT)).toEqual({ events: previous, complete: false });
    await act(async () => {
      room.tryApplyRedaction(
        new MatrixEvent({
          ...wire(event('$redaction-during-reset', 12, 'm.room.redaction')),
          redacts: redacted.getId(),
        }),
        [],
        false
      );
    });
    expect(ids(result.current)).toEqual(['$stale-audit']);
    const afterRedaction = result.current;
    const signal = fetch.mock.calls[1]?.[4]?.abortSignal;
    act(() => room.resetLiveTimeline('new-gap', null));
    expect(signal?.aborted).toBe(true);
    expect(result.current).toBe(afterRedaction);
    expect(fetch.mock.calls[2]?.[4]).toMatchObject({ limit: 100 });
    expect(fetch.mock.calls[2]?.[4]?.from).toBeUndefined();
    await act(async () => inFlight.resolve({ chunk: [wire(late)] }));
    expect(result.current).toBe(afterRedaction);
    await act(async () => refreshed.resolve({ chunk: [wire(fresh), wire(redacted)] }));
    expect(ids(result.current)).toEqual(['$current-audit']);
    expect(room.getKnownEvent('$stale-audit')).toBeUndefined();
    expect(room.getKnownEvent('$late-audit')).toBeUndefined();
  });

  it('keeps and watches published thread audits when a timeline reset refresh fails', async () => {
    const { mx, room } = fixture();
    const visible = run('$visible-audit', 10, {}, reference());
    const fresh = run('$fresh-audit', 20, {}, reference());
    const firstPage = deferPage();
    const retryTail = deferPage();
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({ chunk: [wire(visible)] })
      .mockReturnValueOnce(firstPage.promise)
      .mockResolvedValueOnce({ chunk: [wire(fresh)], next_batch: 'older' })
      .mockReturnValueOnce(retryTail.promise);
    const { result } = renderHook(() => useThreadSilentRuns(room, ROOT));
    await waitFor(() => expect(ids(result.current)).toEqual(['$visible-audit']));
    const previous = result.current;
    act(() => room.resetLiveTimeline('gap', null));
    await act(async () => firstPage.reject(new Error('Offline')));
    expect(result.current).toBe(previous);
    expect(getLoadedThreadSilentRuns(room, ROOT)).toEqual({ events: previous, complete: false });

    act(() => {
      mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting);
    });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    await act(async () => retryTail.reject(new Error('Offline again')));
    expect(ids(result.current)).toEqual(['$visible-audit', '$fresh-audit']);

    await act(async () => {
      room.tryApplyRedaction(
        new MatrixEvent({
          ...wire(event('$confirmed-redaction', 30, 'm.room.redaction')),
          redacts: visible.getId(),
        }),
        [],
        false
      );
    });
    expect(ids(result.current)).toEqual(['$fresh-audit']);
  });

  it('resumes the failed Matrix cursor on reconnect without losing earlier results and aborts on thread change', async () => {
    const { mx, room } = fixture();
    const first = run('$recent', 30, {}, reference());
    const missing = run('$missing', 20, {}, reference());
    const old = run('$old', 10, {}, reference());
    const offline = deferPage();
    const stale = deferPage();
    const next = deferPage();
    const fetch = vi
      .spyOn(mx, 'fetchRelations')
      .mockResolvedValueOnce({ chunk: [wire(first)], next_batch: 'older' })
      .mockReturnValueOnce(offline.promise)
      .mockResolvedValueOnce({ chunk: [wire(missing)], next_batch: 'oldest' })
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(next.promise);
    const hook = renderHook(({ root }) => useThreadSilentRuns(room, root), {
      initialProps: { root: ROOT },
    });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await act(async () => offline.reject(new Error('Offline')));
    expect(ids(hook.result.current)).toEqual(['$recent']);
    act(() => {
      mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    act(() => {
      mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Error);
    });
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    expect(fetch.mock.calls.map((call) => call[4]?.from)).toEqual([
      undefined,
      'older',
      'older',
      'oldest',
    ]);
    expect(ids(hook.result.current)).toEqual(['$recent']);
    const staleSignal = fetch.mock.calls[3]?.[4]?.abortSignal;
    expect(staleSignal?.aborted).toBe(false);
    hook.rerender({ root: '$different' });
    expect(staleSignal?.aborted).toBe(true);
    expect(fetch.mock.calls[4]?.[2]).toBe('m.reference');
    expect(fetch.mock.calls[4]?.[1]).toBe('$different');
    await act(async () => stale.resolve({ chunk: [wire(old)] }));
    expect(hook.result.current).toEqual([]);
    const nextSignal = fetch.mock.calls[4]?.[4]?.abortSignal;
    hook.unmount();
    expect(nextSignal?.aborted).toBe(true);
  });
});
