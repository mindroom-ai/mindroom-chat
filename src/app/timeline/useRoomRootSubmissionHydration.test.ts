// @vitest-environment jsdom

import 'fake-indexeddb/auto';
import { renderHook, waitFor } from '@testing-library/react';
import {
  Direction,
  MatrixEvent,
  type EventTimelineSet,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  deleteCacheStoreDb,
  saveRoomEventsToCache,
  saveThreadEventsToCache,
} from '../event-store/cache/db';
import {
  loadEarliestCachedThreadEventsBatch,
  loadLatestCachedThreadEventsBatch,
} from '../event-store/cache/eventRepository';
import { createBackfillScheduler, type SyncEngine } from '../event-store/engine';
import { getSubmissionRowActions } from './message-rendering/renderSubmissionGroupRow';
import { planSubmissionMessageGroups, projectSubmissionEvidence } from './submissionMessageGroups';
import { toggleReaction } from '../messages/reactions/reactionToggle';
import { SUBMISSION_CONTENT_KEY } from '../matrix/protocol/submission';
import { THREAD_SUMMARY_METADATA_KEY } from '../matrix/protocol/threadSummary';
import {
  fetchRootSubmissionMembers,
  needsRootSubmissionHead,
  roomRootSubmissionMembers,
  useRoomRootSubmissionHydration,
} from './useRoomRootSubmissionHydration';

const rootId = '$root';
const roomId = '!room:test';
const sender = '@sender:test';
const raw = (ts: number, marked = true) => ({
  event_id: ts ? `$reply-${ts}` : rootId,
  origin_server_ts: ts,
  room_id: roomId,
  sender,
  type: 'm.room.message',
  content: {
    msgtype: ts ? 'm.text' : 'm.image',
    body: 'caption',
    ...(ts
      ? { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId, is_falling_back: true } }
      : {}),
    ...(marked ? { [SUBMISSION_CONTENT_KEY]: { id: 'send', more: !ts } } : {}),
  },
});

const root = new MatrixEvent(raw(0));
const makeRoom = (opts = {}) =>
  ({
    roomId,
    findEventById: () => undefined,
    getThread: () => undefined,
    ...opts,
  }) as unknown as Room;

it('finds the root caption outside a busy thread’s newest 32 cached events', async () => {
  const session = 'root-submission-cache';
  try {
    await saveThreadEventsToCache(
      session,
      roomId,
      rootId,
      [raw(1), ...Array.from({ length: 65 }, (_, i) => raw(i + 2, false))],
      raw(0)
    );
    const tail =
      (await loadLatestCachedThreadEventsBatch(session, roomId, [rootId], 32)).get(rootId)
        ?.events ?? [];
    const head =
      (await loadEarliestCachedThreadEventsBatch(session, roomId, [rootId], 32)).get(rootId) ?? [];
    expect(
      roomRootSubmissionMembers(
        makeRoom(),
        root,
        [],
        tail.map((event) => new MatrixEvent(event))
      )
    ).toEqual([]);
    const matches = roomRootSubmissionMembers(
      makeRoom(),
      root,
      [],
      head.map((event) => new MatrixEvent(event))
    );
    expect(matches.map((event) => event.getId())).toEqual(['$reply-1']);
  } finally {
    await deleteCacheStoreDb(session);
  }
});

it.each([
  { bundledEditTs: 3, cachedEditTs: 0, body: 'Bundle edit' },
  { bundledEditTs: 0, cachedEditTs: 4, body: 'Cached edit' },
  { bundledEditTs: 3, cachedEditTs: 4, body: 'Cached edit' },
])(
  'uses the current caption revision behind a title preview ($bundledEditTs, $cachedEditTs)',
  ({ bundledEditTs, cachedEditTs, body }) => {
    const caption = raw(1);
    const replacement = (ts: number, body: string) => ({
      ...raw(ts, false),
      content: {
        msgtype: 'm.text',
        body: `* ${body}`,
        'm.new_content': { msgtype: 'm.text', body },
        'm.relates_to': { rel_type: 'm.replace', event_id: caption.event_id },
      },
    });
    const rawTitle = raw(5, false);
    const title = {
      ...rawTitle,
      content: { ...rawTitle.content, msgtype: 'm.notice', [THREAD_SUMMARY_METADATA_KEY]: true },
    };
    const bundledRoot = new MatrixEvent({
      ...raw(0),
      unsigned: {
        'm.relations': {
          'm.thread': {
            count: 2,
            latest_event: title,
            'io.mindroom.latest_reply': bundledEditTs
              ? {
                  ...caption,
                  unsigned: {
                    'm.relations': { 'm.replace': replacement(bundledEditTs, 'Bundle edit') },
                  },
                }
              : caption,
          },
        },
      },
    });
    const room = makeRoom({
      getThread: () => ({ replyToEvent: new MatrixEvent(title), findEventById: () => undefined }),
    });
    const cached = new MatrixEvent(structuredClone(caption));
    if (cachedEditTs)
      cached.makeReplaced(new MatrixEvent(replacement(cachedEditTs, 'Cached edit')));
    const members = roomRootSubmissionMembers(room, bundledRoot, [], [cached]);
    expect(members.map((event) => event.getContent().body)).toEqual([body]);

    cached.makeRedacted(
      new MatrixEvent({ type: 'm.room.redaction', redacts: caption.event_id }),
      room
    );
    expect(roomRootSubmissionMembers(room, bundledRoot, [], [cached])).toEqual([]);
  }
);

it('prefers the edited SDK preview of an unopened thread to its stale cached caption', () => {
  const cached = new MatrixEvent(raw(1));
  const preview = new MatrixEvent(raw(1));
  preview.makeReplaced(
    new MatrixEvent({
      ...raw(2, false),
      content: {
        msgtype: 'm.text',
        body: '* Edited caption',
        'm.new_content': { msgtype: 'm.text', body: 'Edited caption' },
        'm.relates_to': { rel_type: 'm.replace', event_id: cached.getId() },
      },
    })
  );
  const room = makeRoom({ getThread: () => ({ events: [], replyToEvent: preview }) });
  const members = roomRootSubmissionMembers(room, root, [], [cached]);
  expect(members[0]).toBe(preview);
  expect(members[0]?.getContent().body).toBe('Edited caption');
});

it('prefers a live redaction to a cached caption', () => {
  const caption = new MatrixEvent(raw(1));
  const live = new MatrixEvent(raw(1));
  live.makeRedacted(
    new MatrixEvent({ type: 'm.room.redaction', redacts: live.getId() }),
    makeRoom()
  );
  const room = makeRoom({ getThread: () => ({ replyToEvent: live }) });
  expect(roomRootSubmissionMembers(room, root, [], [caption])).toEqual([]);
});

it('fetches from the start via the scheduler and persists only matching members without coverage claims', async () => {
  const fetchRelations = vi.fn().mockResolvedValue({ chunk: [raw(1), raw(2, false)] });
  const client = {
    fetchRelations,
    getEventMapper: () => (event: object) => new MatrixEvent(event),
    getRoom: () => undefined,
  };
  const room = makeRoom({ client });
  const persistThreadEventCache = vi.fn();
  const scheduler = createBackfillScheduler();
  const engine = {
    scheduler,
    persist: { forRoom: () => ({ persistThreadEventCache }) },
  } as unknown as SyncEngine;
  const backward = scheduler.enqueue({
    roomId,
    threadId: rootId,
    kind: 'thread-backfill',
    priority: 1,
    execute: () => Promise.resolve({ expectedReplyCount: 2 }),
  });
  const results = await fetchRootSubmissionMembers(
    engine,
    room,
    root,
    new AbortController().signal
  );
  expect(await backward).toEqual({ expectedReplyCount: 2 });
  expect(fetchRelations).toHaveBeenCalledTimes(1);
  expect(fetchRelations.mock.calls[0]?.[4]).toMatchObject({ dir: Direction.Forward });
  expect(results.map((event) => event.getId())).toEqual(['$reply-1']);
  expect(persistThreadEventCache).toHaveBeenCalledWith(rootId, results);

  const owner = new AbortController();
  fetchRelations.mockImplementationOnce(async (...args: unknown[]) => {
    owner.abort();
    expect((args[4] as { abortSignal: AbortSignal }).abortSignal.aborted).toBe(true);
    return { chunk: [raw(1)] };
  });
  await expect(fetchRootSubmissionMembers(engine, room, root, owner.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(persistThreadEventCache).toHaveBeenCalledTimes(1);
});

it('uses reply coverage even when a known caption closes the submission', () => {
  const caption = new MatrixEvent(raw(2));
  expect(
    needsRootSubmissionHead(makeRoom({ getThread: () => ({ length: 42 }) }), root, [caption])
  ).toBe(true);
  expect(
    needsRootSubmissionHead(makeRoom({ getThread: () => ({ length: 1 }) }), root, [caption])
  ).toBe(false);
});

it('hydrates a retried attachment after reload when a genuine reply displaced it from the bundle', async () => {
  const sessionId = 'submission-retried-file';
  const closingRoot = new MatrixEvent({
    ...raw(0),
    content: {
      ...raw(0).content,
      [SUBMISSION_CONTENT_KEY]: { id: 'send', more: false },
    },
  });
  const retried = {
    ...raw(1),
    content: { ...raw(1).content, msgtype: 'm.image', body: 'retried.png' },
  };
  const latest = raw(2, false);
  const fetchRelations = vi.fn().mockResolvedValue({ chunk: [retried, latest] });
  const room = makeRoom({
    getThread: () => ({ length: 2, replyToEvent: new MatrixEvent(latest) }),
    client: { fetchRelations, getEventMapper: () => (event: object) => new MatrixEvent(event) },
  });
  const engine = {
    scheduler: createBackfillScheduler(),
    persist: { forRoom: () => ({ persistThreadEventCache: vi.fn() }) },
  } as unknown as SyncEngine;
  const { result, unmount } = renderHook(() =>
    useRoomRootSubmissionHydration({
      engine,
      room,
      sessionId,
      windowEvents: [closingRoot],
      retained: [],
      enabled: true,
      revision: 0,
    })
  );
  try {
    await waitFor(() =>
      expect(result.current.rootChildren.map((event) => event.getId())).toEqual([retried.event_id])
    );
    expect(fetchRelations).toHaveBeenCalledTimes(1);
  } finally {
    unmount();
    await deleteCacheStoreDb(sessionId);
  }
});

it('does not resurrect a redacted cache member from an earlier forward fetch', () => {
  const fetched = new MatrixEvent(raw(1));
  const cached = new MatrixEvent(raw(1));
  cached.makeRedacted(
    new MatrixEvent({ type: 'm.room.redaction', redacts: cached.getId() }),
    makeRoom()
  );
  expect(roomRootSubmissionMembers(makeRoom(), root, [], [fetched, cached])).toEqual([]);
});

it('restores cached annotations without SDK timelines and toggles off a cold own reaction', async () => {
  const sessionId = 'submission-annotations';
  const caption = raw(1);
  const reaction = (id: string, target: string, ts: number) => ({
    ...raw(ts),
    event_id: id,
    type: 'm.reaction',
    content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: target, key: '👍' } },
  });
  const client = {
    getUserId: () => sender,
    getRoom: () => undefined,
    getEventMapper: () => (event: object) => new MatrixEvent(event),
    makeTxnId: () => 'txn',
    redactEvent: vi.fn().mockResolvedValue({}),
    sendEvent: vi.fn(),
  } as unknown as MatrixClient;
  const room = makeRoom({ client });
  await saveThreadEventsToCache(
    sessionId,
    roomId,
    rootId,
    [
      caption,
      reaction('$own', caption.event_id, 2),
      reaction('$redacted', caption.event_id, 3),
      reaction('$unrelated', '$other', 4),
      { ...raw(5), type: 'm.room.redaction', redacts: '$redacted', content: {} },
    ],
    raw(0)
  );
  const { result, unmount } = renderHook(() =>
    useRoomRootSubmissionHydration({
      engine: {} as SyncEngine,
      room,
      sessionId,
      windowEvents: [root],
      retained: [],
      enabled: true,
      revision: 0,
    })
  );
  try {
    await waitFor(() =>
      expect(result.current.rootChildren.map((event) => event.getId())).toEqual([caption.event_id])
    );
    const { rootChildren, cachedAnnotations } = result.current;
    const plan = planSubmissionMessageGroups({
      ...projectSubmissionEvidence([root], rootChildren),
      pasteAttachments: { byCaption: new Map(), hiddenEventIds: new Set() },
      unavailable: () => false,
    });
    const actions = getSubmissionRowActions(
      plan.byAnchor.get(rootId)!,
      room,
      undefined,
      {} as EventTimelineSet,
      () => true,
      cachedAnnotations
    );
    const reactions = actions.relations?.getSortedAnnotationsByKey()?.[0]?.[1];
    expect(Array.from(reactions ?? [], (event) => event.getId())).toEqual(['$own']);
    await toggleReaction(client, {
      room,
      targetEventId: actions.primaryId,
      key: '👍',
      relations: actions.relations,
    });
    expect(client.redactEvent).toHaveBeenCalledWith(roomId, '$own', 'txn');
    expect(client.sendEvent).not.toHaveBeenCalled();
    // Sync cannot attribute this redaction to a thread: the SDK never held the annotation.
    expect(room.findEventById('$own')).toBeUndefined();
    await saveRoomEventsToCache(sessionId, roomId, [
      { ...raw(6), type: 'm.room.redaction', redacts: '$own', content: {} },
    ]);
    await waitFor(() => expect(result.current.cachedAnnotations.size).toBe(0));
  } finally {
    unmount();
    await deleteCacheStoreDb(sessionId);
  }
});
