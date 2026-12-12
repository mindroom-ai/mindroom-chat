import { SUBMISSION_CONTENT_KEY } from '../../matrix/protocol/submission';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import {
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  DIRECT_ROOM_TIMELINE_FILTER_STATE,
  resolveRoomTimelineViewState,
} from '../../event-store/timeline/roomTimelineViewState';
import { buildThreadRecordMap } from '../../event-store/threads/threadRecord';
import type { ThreadRecord } from '../../event-store/threads/types';
import { classifyCompactRoomEmptyState } from './CompactRoomEmptyState';
import { resolveThreadIndexSnapshot } from './useThreadIndex';

const makeFilterState = (overrides: Partial<ThreadFilterState> = {}): ThreadFilterState => ({
  ...createDefaultThreadFilterState(),
  sortBy: 'natural',
  tags: new Map(),
  ...overrides,
});

const makeRecord = (threadRootId: string, overrides: Partial<ThreadRecord> = {}): ThreadRecord => ({
  roomId: '!room:example.org',
  threadRootId,
  rootEventId: threadRootId,
  absoluteIndex: 0,
  presentation: {
    summaryInfo: undefined,
    summaryText: threadRootId,
    rootPreviewText: undefined,
    latestReplyPreviewText: undefined,
    lastSenderId: undefined,
    lastSenderDisplayName: undefined,
    messageCount: 0,
    participantIds: [],
    replyParticipantIds: [],
    primarySummaryText: threadRootId,
    recentThreadSummaryText: threadRootId,
  },
  status: {
    isKnownThreadRoot: true,
    replyCount: 0,
    isResolved: false,
    isUnread: false,
    isStreaming: false,
    scheduledTaskCount: 0,
    lastActivityTs: undefined,
    tags: [],
  },
  cache: {
    eventCount: 0,
    relationSnapshotComplete: false,
    tailLoaded: false,
  },
  ...overrides,
});

const userId = '@alice:example.org';
const room = new Room(
  '!room:example.org',
  createClient({ baseUrl: 'https://example.org', userId }),
  userId
);

describe('resolveThreadIndexSnapshot', () => {
  it.each([
    [false, 'include', ['$agent']],
    [false, 'exclude', ['$human', '$foreign']],
    [true, 'include', ['$human', '$agent', '$foreign']],
    [true, 'exclude', []],
  ] as const)('filters each room list (agent DM=%s, filter=%s)', (isAgentDm, agent, expected) => {
    const recordMap = new Map([
      ['$human', ['@alice:example.org', '@bob:example.org']],
      ['$agent', ['@alice:example.org', '@mindroom_bot:example.org']],
      ['$foreign', ['@mindroom_bot:foreign.example.org']],
    ] as const);
    const records = new Map(
      [...recordMap].map(([id, peopleIds]) => {
        const record = makeRecord(id);
        return [
          id,
          { ...record, presentation: { ...record.presentation, peopleIds: [...peopleIds] } },
        ];
      })
    );
    const ids = [...records.keys()];
    const snapshot = resolveThreadIndexSnapshot({
      room,
      isAgentDm,
      threadId: undefined,
      compactViewRequested: true,
      visibleThreadRootIds: ids,
      compactThreadRootIds: ids,
      normalThreadRecordMap: records,
      compactThreadRecordMap: records,
      threadFilterState: makeFilterState({ agent }),
      fallbackThreadFilterState: DIRECT_ROOM_TIMELINE_FILTER_STATE,
      threadSortFreezeState: null,
      threadSortControlSignature: 'agent',
      focusedRoomOverviewRequested: false,
      focusedRoomOverviewRootId: undefined,
    });
    expect(snapshot.compactOverviewOrdering.filteredIds).toEqual(expected);
    expect(snapshot.normalOverviewOrdering.filteredIds).toEqual(expected);
  });

  it('filters a loaded submission as a unit, keeping independent peers and searching its filenames', async () => {
    const fixture = new Room(room.roomId, room.client, userId);
    const message = (id: string, body: string, msgtype = 'm.file', send = 'upload') =>
      new MatrixEvent({
        event_id: id,
        room_id: fixture.roomId,
        sender: userId,
        type: 'm.room.message',
        origin_server_ts: Date.now(),
        content: { msgtype, body, [SUBMISSION_CONTENT_KEY]: { id: send, more: true } },
      });
    const anchor = message('$anchor', 'first.png');
    const peer = message('$peer', 'second.png');
    const caption = message('$caption', 'Shipment photos', 'm.text');
    const pinned = message('$pinned', 'pinned.png');
    const independent = message('$independent', 'discussed.png');
    const done = message('$done', 'reviewed.png');
    const snoozed = message('$snoozed', 'later.png');
    const detached = message('$detached', 'detached.png');
    const live = [anchor, peer, caption, pinned, independent, done, snoozed];
    await fixture.addLiveEvents(live, { addToState: false });
    const events = new Map([...live, detached].map((event) => [event.getId()!, event]));
    const ids = [...events.keys()];
    const records = buildThreadRecordMap({
      room: fixture,
      threadRootIds: ids,
      threadRootEventMap: events,
    });
    const resolve = (
      filters: Partial<ThreadFilterState> = {},
      compactViewRequested = true,
      source = records
    ) =>
      resolveThreadIndexSnapshot({
        room: fixture,
        threadId: undefined,
        compactViewRequested,
        visibleThreadRootIds: [...source.keys()],
        compactThreadRootIds: [...source.keys()],
        compactThreadRootEventMap: events,
        pinnedThreadRootIds: ['$pinned'],
        normalThreadRecordMap: source,
        compactThreadRecordMap: source,
        threadFilterState: makeFilterState({ resolved: 'exclude', snoozed: 'exclude', ...filters }),
        fallbackThreadFilterState: DIRECT_ROOM_TIMELINE_FILTER_STATE,
        threadSortFreezeState: null,
        threadSortControlSignature: '',
        focusedRoomOverviewRequested: false,
        focusedRoomOverviewRootId: undefined,
        now: 1_000,
      });
    const activePeers = ['$pinned', '$independent', '$detached'];
    const anchorRecord = records.get('$anchor')!;
    records.get('$independent')!.status.replyCount = 1;
    expect(anchorRecord.presentation.rootPreviewText).toBe('Shipment photos');
    expect(resolve({ freeText: 'second.png' }).overviewThreadRootIds).toEqual(['$anchor']);

    anchorRecord.status.isResolved = true;
    expect(resolve().overviewThreadRootIds).toEqual(activePeers);
    const onlySubmission = new Map(
      ['$anchor', '$peer', '$caption'].map((id) => [id, records.get(id)!])
    );
    const doneSnapshot = resolve({}, true, onlySubmission);
    expect(doneSnapshot.overviewThreadRootIds).toEqual([]);
    expect(
      classifyCompactRoomEmptyState(
        doneSnapshot.threadRecordMap,
        doneSnapshot.effectiveThreadFilterState,
        1_000
      )
    ).toMatchObject({
      kind: 'inboxZero',
      totalCount: 1,
      openCount: 0,
      recentlyResolved: [anchorRecord],
    });
    expect([...doneSnapshot.compactThreadRecordMap.keys()]).toEqual([...onlySubmission.keys()]);
    records.get('$done')!.status.isResolved = true;
    records.get('$snoozed')!.status.snoozedUntilTs = 2_000;
    expect(resolve({ resolved: 'include' }).overviewThreadRootIds).toEqual(['$anchor', '$done']);
    anchorRecord.status.isResolved = false;
    anchorRecord.status.snoozedUntilTs = 2_000;
    expect(resolve().overviewThreadRootIds).toEqual(activePeers);
    expect(resolve({ snoozed: 'include' }).overviewThreadRootIds).toEqual(['$anchor', '$snoozed']);
    expect(resolve({}, false).normalOverviewOrdering.filteredIds).toEqual(activePeers);

    anchorRecord.status.isIgnored = true;
    expect(resolve()).toMatchObject({
      overviewThreadRootIds: activePeers,
      ignoredCount: 1,
      totalThreadCount: 5,
      statusCounts: { resolved: 1, snoozed: 1 },
    });
    const missingAnchor = new Map(records);
    missingAnchor.delete('$anchor');
    expect(resolve({ freeText: 'second.png' }, true, missingAnchor).overviewThreadRootIds).toEqual([
      '$peer',
    ]);
  });

  it('admits a root to room For Me when its available opening caption mentions me', () => {
    const rootId = '$upload';
    const sender = '@bob:example.org';
    const event = (id: string, content: object) =>
      new MatrixEvent({
        event_id: id,
        room_id: room.roomId,
        sender,
        type: 'm.room.message',
        origin_server_ts: id === rootId ? 1 : 2,
        content: { ...content, [SUBMISSION_CONTENT_KEY]: { id: 'upload', more: id === rootId } },
      });
    const root = event(rootId, { msgtype: 'm.file', body: 'notes.txt' });
    const caption = event('$caption', {
      msgtype: 'm.text',
      body: 'For Alice',
      'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      'm.mentions': { user_ids: [userId] },
    });
    const records = new Map([[rootId, makeRecord(rootId)]]);
    const resolve = (evidence: MatrixEvent[]) =>
      resolveThreadIndexSnapshot({
        room,
        threadId: undefined,
        compactViewRequested: true,
        visibleThreadRootIds: [rootId],
        compactThreadRootIds: [rootId],
        compactThreadRootEventMap: new Map([[rootId, root]]),
        cachedSubmissionEventsMap: new Map([[rootId, evidence]]),
        normalThreadRecordMap: records,
        compactThreadRecordMap: records,
        threadFilterState: makeFilterState({ forMe: true }),
        fallbackThreadFilterState: DIRECT_ROOM_TIMELINE_FILTER_STATE,
        threadSortFreezeState: null,
        threadSortControlSignature: 'for-me',
        focusedRoomOverviewRequested: false,
        focusedRoomOverviewRootId: undefined,
      }).compactOverviewOrdering.filteredIds;
    expect(resolve([])).toEqual([]);
    expect(resolve([caption])).toEqual([rootId]);
  });

  it('selects the compact record map and derives counts from the active root set', () => {
    const normalRecord = makeRecord('$normal', {
      status: {
        ...makeRecord('$normal').status,
        isResolved: true,
        tags: ['normal'],
      },
    });
    const compactRecord = makeRecord('$compact', {
      status: {
        ...makeRecord('$compact').status,
        isUnread: true,
        tags: ['compact'],
      },
    });

    const snapshot = resolveThreadIndexSnapshot({
      room,
      threadId: undefined,
      compactViewRequested: true,
      visibleThreadRootIds: ['$normal'],
      compactThreadRootIds: ['$compact'],
      pinnedThreadRootIds: ['$compact'],
      normalThreadRecordMap: new Map([['$normal', normalRecord]]),
      compactThreadRecordMap: new Map([['$compact', compactRecord]]),
      // The pin shows because it matches the filter, as any thread must.
      threadFilterState: makeFilterState({ unread: 'include' }),
      fallbackThreadFilterState: makeFilterState(),
      threadSortFreezeState: null,
      threadSortControlSignature: 'normal',
      focusedRoomOverviewRequested: false,
      focusedRoomOverviewRootId: undefined,
    });

    expect(snapshot.showCompactRoomView).toBe(true);
    expect(snapshot.threadRecordMap.get('$compact')).toBe(compactRecord);
    expect(snapshot.overviewThreadRootIds).toEqual(['$compact']);
    expect(snapshot.statusCounts).toMatchObject({ unread: 1, resolved: 0 });
    expect(snapshot.tagCounts).toEqual({ compact: 1 });
  });

  it('keeps ignored roots out of active counts while allowing Classic and focused routes', () => {
    const fig = makeRecord('$fig');
    const sage = makeRecord('$sage');
    fig.status.isIgnored = true;
    fig.status.isUnread = true;
    fig.status.tags = ['tree'];
    sage.status.tags = ['herb'];
    const normalThreadRecordMap = new Map([
      [fig.threadRootId, fig],
      [sage.threadRootId, sage],
    ]);
    const run = (threadFilterState: ThreadFilterState, focused = false) =>
      resolveThreadIndexSnapshot({
        room,
        threadId: undefined,
        compactViewRequested: false,
        visibleThreadRootIds: [fig.threadRootId, sage.threadRootId],
        compactThreadRootIds: [],
        normalThreadRecordMap,
        compactThreadRecordMap: new Map(),
        threadFilterState,
        fallbackThreadFilterState: DIRECT_ROOM_TIMELINE_FILTER_STATE,
        threadSortFreezeState: null,
        threadSortControlSignature: 'natural',
        focusedRoomOverviewRequested: focused,
        focusedRoomOverviewRootId: focused ? fig.threadRootId : undefined,
      });

    const natural = run(makeFilterState());
    expect(natural.normalOverviewOrdering.filteredIds).toEqual(['$sage']);
    expect(natural).toMatchObject({
      ignoredCount: 1,
      totalThreadCount: 1,
      roomThreadFilterActive: false,
    });
    expect(natural.statusCounts.unread).toBe(0);
    expect(natural.tagCounts).toEqual({ herb: 1 });
    const classic = run(DIRECT_ROOM_TIMELINE_FILTER_STATE);
    expect(classic.normalOverviewOrdering.filteredIds).toEqual(['$fig', '$sage']);
    expect(classic.roomThreadFilterActive).toBe(false);
    expect(run(makeFilterState(), true).effectiveThreadFilterState).toBe(
      DIRECT_ROOM_TIMELINE_FILTER_STATE
    );
  });

  it('filters snoozed threads under Natural sort in an agent room Threads view', () => {
    const active = makeRecord('$active');
    const later = makeRecord('$later', { status: { ...active.status, snoozedUntilTs: 2_000 } });
    const view = resolveRoomTimelineViewState({
      threadFilterState: makeFilterState({ snoozed: 'exclude' }),
      viewMode: 'threaded',
    });
    const snapshot = resolveThreadIndexSnapshot({
      focusedRoomOverviewRequested: view.focusedRoomOverviewRequested,
      room,
      threadId: undefined,
      compactViewRequested: false,
      visibleThreadRootIds: ['$active', '$later'],
      compactThreadRootIds: [],
      normalThreadRecordMap: new Map([
        ['$active', active],
        ['$later', later],
      ]),
      compactThreadRecordMap: new Map(),
      threadFilterState: view.requestedThreadFilterState,
      fallbackThreadFilterState: DIRECT_ROOM_TIMELINE_FILTER_STATE,
      threadSortFreezeState: null,
      threadSortControlSignature: 'natural-active',
      focusedRoomOverviewRootId: undefined,
      now: 1_000,
    });

    expect(snapshot.roomThreadFilterActive).toBe(true);
    expect(snapshot.overviewThreadRootIds).toEqual(['$active']);
  });

  it('bypasses filtered overview state for a focused room route that is filtered out', () => {
    const fallbackThreadFilterState = makeFilterState();
    const filteredState = makeFilterState({ resolved: 'include', freeText: 'root' });

    const snapshot = resolveThreadIndexSnapshot({
      room,
      threadId: undefined,
      compactViewRequested: false,
      visibleThreadRootIds: ['$root'],
      compactThreadRootIds: [],
      normalThreadRecordMap: new Map([['$root', makeRecord('$root')]]),
      compactThreadRecordMap: new Map(),
      threadFilterState: filteredState,
      fallbackThreadFilterState,
      threadSortFreezeState: null,
      threadSortControlSignature: 'filtered',
      focusedRoomOverviewRequested: true,
      focusedRoomOverviewRootId: '$root',
    });

    expect(snapshot.normalOverviewOrdering.filteredIds).toEqual([]);
    expect(snapshot.focusedRoomOverviewBypass).toBe(true);
    expect(snapshot.effectiveThreadFilterState).toBe(fallbackThreadFilterState);
    expect(snapshot.roomThreadFilterActive).toBe(false);
    expect(snapshot.overviewThreadRootIds).toEqual([]);
    expect(snapshot.searchQuery).toBe('root');
  });
});
