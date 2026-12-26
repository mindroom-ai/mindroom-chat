// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import {
  ClientEvent,
  ConnectionError,
  createClient,
  Direction,
  KnownMembership,
  MatrixError,
  MatrixEvent,
  Room,
  RoomEvent,
  SyncState,
} from 'matrix-js-sdk';
import { createElement, useCallback, useRef, useState, type SetStateAction } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearRoomCachedContent,
  loadCachedRoomEvent as readSavedEvent,
  saveRoomEventsToCache,
  saveThreadEventsToCache,
} from '../event-store/cache/db';
import { captureCacheStoreWriteLease, openCacheStore } from '../event-store/cache/db/cacheStoreDb';
import { saveRoomChunkToCacheCommitted } from '../event-store/cache/db/cacheStoreSaves';
import { requestResult, transactionComplete } from '../event-store/cache/db/cacheStorePages';
import { putLegacyRows } from '../event-store/cache/db/__tests__/legacyRows';
import {
  EMBEDDED_EVENTS_STORE,
  EMBED_REPLACEMENT,
  EVENTS_BY_ROOM_EVENT_INDEX,
  PRE_V10_ROWS_KEY,
  ROOM_SCOPE,
} from '../event-store/cache/db/cacheStoreSchema';
import * as repository from '../event-store/cache/eventRepository';
import { readRecallReplacementPages } from '../event-store/cache/recallRepository';
import { createThreadOpenTargetSession } from '../threads/open/threadOpenTargetEvent';
import { createSyncEngine } from '../event-store/engine/syncEngine';
import {
  getEmptyTimeline,
  type RecalibrateFilterOpts,
  type Timeline,
} from '../event-store/timeline/timelinePagination';
import { receiptReadTs } from '../matrix/receiptReadTs';
import { getEditedEvent, getLatestMessageContent } from '../matrix/room';
import { createSessionId } from '../matrix/session/sessions';
import { useCachedRoomPermalinkRecovery } from './roomCachedPermalink';
import { useRoomEventOpenController } from './roomEventOpenController';
import { useRoomLiveRenderController } from './roomLiveRenderController';
import { useRoomRowEntries } from './roomTimelineRows';
import { useRoomTimelineResetRelink } from './roomTimelineResetRelink';

const loadCachedRoomEvent = vi.fn<typeof readSavedEvent>();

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
  const reader = '@reader:example.org';
  const clientRoom = () => {
    const mx = createClient({
      baseUrl: 'https://example.org',
      userId: reader,
      timelineSupport: true,
    });
    const room = new Room(roomId, mx, reader, { timelineSupport: true });
    mx.store.storeRoom(room);
    join(room, '$join', 1);
    return { mx, room };
  };
  const join = (room: Room, id: string, ts: number) => {
    room.currentState.setStateEvents([
      new MatrixEvent({
        event_id: id,
        room_id: roomId,
        type: 'm.room.member',
        state_key: reader,
        sender: reader,
        origin_server_ts: ts,
        content: { membership: 'join' },
      }),
    ]);
    room.updateMyMembership(KnownMembership.Join);
  };
  beforeEach(async () => {
    vi.spyOn(repository, 'loadCachedEventsAcrossRoomScopes').mockImplementation(
      async (session, room, [id], _lane, roomScopeIds) => {
        const row = id && (await loadCachedRoomEvent(session, room, id));
        if (!id || !row) return new Map();
        roomScopeIds?.add(id);
        return new Map([[id, row]]);
      }
    );
    for (const session of [sessionId, createSessionId('https://example.org', reader)]) {
      await clearRoomCachedContent(session, roomId);
    }
  });
  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    vi.restoreAllMocks();
    vi.mocked(loadCachedRoomEvent).mockReset();
  });

  const mount = (online = false, hasMindroomAgents = false, cacheSessionId = sessionId) => {
    const setOnline = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online);
    const { mx, room } = clientRoom();
    const engine = createSyncEngine({
      mx,
      getPrefetchConfig: () => ({ scope: 'current-room-only' }),
    });
    vi.spyOn(room, 'getMyMembership').mockReturnValue('join');
    const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue(new Error('Unavailable'));
    const context = vi.spyOn(mx, 'getEventTimeline').mockResolvedValue(null);
    const setFocusItem = vi.fn();
    let changeTimeline!: (next: SetStateAction<Timeline>) => void;
    const setTimeline = vi.fn((next: SetStateAction<Timeline>) => changeTimeline(next));
    let open!: ReturnType<typeof useRoomEventOpenController>['openRoomEventRoute'];
    const filterOpts: RecalibrateFilterOpts = {
      ...filters,
      room,
      threadId: undefined,
      showThreadRepliesInRoom: false,
    };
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
        hideActivity: false,
        markLiveExpansionCandidate: () => undefined,
        onStoreThreadSummary: () => undefined,
      });
      const repaint = useCallback(() => setTimeline((current) => ({ ...current })), []);
      useCachedRoomPermalinkRecovery(
        room,
        routeEventId,
        timeline,
        engine.subscribeRoomRecovery,
        repaint,
        getEmptyTimeline,
        setTimeline,
        setFocusItem
      );
      const { renderableEventEntries } = useRoomRowEntries(filterOpts, timeline);
      return renderableEventEntries.map(({ event }) => {
        const id = event.getId() ?? '';
        const edit = getEditedEvent(id, event, room.getUnfilteredTimelineSet());
        const { body } = getLatestMessageContent(event, edit);
        return createElement('p', { key: id }, typeof body === 'string' ? body : undefined);
      });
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
      engine,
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

  it('cold-opens a saved standalone edit from another cache scope before Recall runs', async () => {
    const edit = {
      ...raw,
      event_id: '$standalone-edit',
      origin_server_ts: 3,
      content: {
        ...raw.content,
        'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
        'm.new_content': { ...raw.content, body: 'Revised saved message.' },
      },
    };
    const older = {
      ...edit,
      event_id: '$older-edit',
      origin_server_ts: 2,
      content: { ...edit.content, 'm.new_content': { ...raw.content, body: 'Earlier revision.' } },
    };
    const bundled = { ...raw, unsigned: { 'm.relations': { 'm.replace': older } } };
    vi.mocked(repository.loadCachedEventsAcrossRoomScopes).mockRestore();
    await putLegacyRows(sessionId, roomId, { events: [{ scope: '$thread', rawEvent: edit }] });
    expect(
      await saveRoomChunkToCacheCommitted({
        sessionId,
        roomId,
        writeLease: captureCacheStoreWriteLease(sessionId, roomId),
        roomSave: { rawEvents: [bundled] },
        threadSaves: [{ threadId: '$thread', rawEvents: [edit] }],
      })
    ).toBe(true);
    // More than one key page of newer edits cannot replace another sender's message.
    await saveThreadEventsToCache(
      sessionId,
      roomId,
      '$thread',
      Array.from({ length: 33 }, (_, i) => ({
        ...edit,
        event_id: `$unauthorized-${i}`,
        origin_server_ts: 4 + i,
        sender: '@other:example.org',
      }))
    );

    const view = mount();
    await view.openSaved();
    expect(view.shownBodies()).toEqual(['Revised saved message.']);
    expect(view.setFocusItem).toHaveBeenCalledWith({
      eventId,
      index: 0,
      highlight: true,
      scrollTo: true,
    });
    expect(view.fetch).not.toHaveBeenCalled();
    expect(view.room.findTimelineEventById(eventId)).toBeUndefined();
    view.unmount();

    await saveThreadEventsToCache(sessionId, roomId, '$duplicate', [edit]);
    await saveRoomEventsToCache(sessionId, roomId, [
      {
        event_id: '$edit-redaction',
        origin_server_ts: 38,
        room_id: roomId,
        sender: raw.sender,
        type: 'm.room.redaction',
        redacts: edit.event_id,
        content: {},
      },
    ]);
    const reopened = mount();
    await reopened.openSaved();
    expect(reopened.shownBodies()).toEqual(['Earlier revision.']);
    await clearRoomCachedContent(sessionId, roomId);
    const db = await openCacheStore(sessionId);
    const embeds = db!.transaction(EMBEDDED_EVENTS_STORE).objectStore(EMBEDDED_EVENTS_STORE);
    expect(
      await requestResult(embeds.getKey([roomId, eventId, EMBED_REPLACEMENT, 3, edit.event_id]))
    ).toBeUndefined();
  });

  it('cold-opens a legacy standalone edit without verification after the winner is redacted', async () => {
    const cacheSession = 'legacy-permalink';
    const older = {
      ...raw,
      event_id: '$legacy-edit',
      origin_server_ts: 2,
      content: {
        ...raw.content,
        'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
        'm.new_content': { ...raw.content, body: 'Earlier saved edit.' },
      },
    };
    const winner = {
      ...older,
      event_id: '$winning-edit',
      origin_server_ts: 3,
      content: { ...older.content, 'm.new_content': { ...raw.content, body: 'Winning edit.' } },
    };
    vi.mocked(repository.loadCachedEventsAcrossRoomScopes).mockRestore();
    await putLegacyRows(cacheSession, roomId, { events: [{ scope: ROOM_SCOPE, rawEvent: older }] });
    const db = (await openCacheStore(cacheSession))!;
    const txn = db.transaction(EMBEDDED_EVENTS_STORE, 'readwrite');
    txn.objectStore(EMBEDDED_EVENTS_STORE).put(1, ['__pre-v10']);
    await transactionComplete(txn);
    await saveRoomEventsToCache(cacheSession, roomId, [
      { ...raw, unsigned: { 'm.relations': { 'm.replace': winner } } },
    ]);
    await saveRoomEventsToCache(cacheSession, roomId, [
      {
        event_id: '$winning-edit-redacted',
        origin_server_ts: 4,
        room_id: roomId,
        sender: raw.sender,
        type: 'm.room.redaction',
        redacts: winner.event_id,
        content: {},
      },
    ]);
    const view = mount(false, false, cacheSession);
    await view.openSaved();
    expect(view.shownBodies()).toEqual(['Earlier saved edit.']);
  });

  const legacyFillFixture = async (cacheSession: string) => {
    const threadId = '$thread';
    const reply = {
      ...raw,
      content: {
        ...raw.content,
        'm.relates_to': { rel_type: 'm.thread', event_id: threadId },
      },
    };
    const body = 'The standalone legacy edit.';
    const edit = {
      ...raw,
      event_id: '$z-edit',
      origin_server_ts: 3,
      content: {
        ...raw.content,
        'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
        'm.new_content': { ...raw.content, body },
      },
    };
    const duplicate = { ...edit, event_id: '$filler-0255', origin_server_ts: 1 };
    vi.mocked(repository.loadCachedEventsAcrossRoomScopes).mockRestore();
    await putLegacyRows(cacheSession, roomId, {
      events: [
        ...Array.from({ length: 800 }, (_, i) => i)
          .filter((i) => i !== 255)
          .map((i) => ({
            scope: ROOM_SCOPE,
            rawEvent: { ...raw, event_id: `$filler-${String(i).padStart(4, '0')}` },
          })),
        // The scan boundary splits two copies with the same room/event index key.
        { scope: threadId, rawEvent: duplicate },
        { scope: ROOM_SCOPE, rawEvent: { ...duplicate, origin_server_ts: 2 } },
        { scope: threadId, rawEvent: reply },
        { scope: threadId, rawEvent: edit },
      ],
    });
    const db = (await openCacheStore(cacheSession))!;
    const txn = db.transaction(EMBEDDED_EVENTS_STORE, 'readwrite');
    txn.objectStore(EMBEDDED_EVENTS_STORE).put(1, PRE_V10_ROWS_KEY);
    await transactionComplete(txn);
    return {
      body,
      duplicateId: duplicate.event_id,
      threadId,
      listed: () =>
        requestResult(
          db
            .transaction(EMBEDDED_EVENTS_STORE)
            .objectStore(EMBEDDED_EVENTS_STORE)
            .getKey([roomId, '__replacements'])
        ),
      candidates: () => readRecallReplacementPages(cacheSession, roomId, eventId).next(),
    };
  };

  const watchLegacyFill = (scan: (txn: IDBTransaction) => void) => {
    const open = IDBIndex.prototype.openCursor;
    vi.spyOn(IDBIndex.prototype, 'openCursor').mockImplementation(function (
      this: IDBIndex,
      ...args
    ) {
      const req = open.apply(this, args);
      if (
        this.name === EVENTS_BY_ROOM_EVENT_INDEX &&
        this.objectStore.transaction.mode === 'readwrite'
      )
        scan(this.objectStore.transaction);
      return req;
    });
  };

  it('lets a normal save finish before the legacy replacement fill', async () => {
    const cacheSession = 'legacy-fill-save';
    const { candidates, listed } = await legacyFillFixture(cacheSession);
    let save: Promise<IDBValidKey | undefined> | undefined;
    watchLegacyFill(() => {
      save ??= saveRoomEventsToCache(cacheSession, roomId, [{ ...raw, event_id: '$new' }]).then(
        listed
      );
    });
    await candidates();
    expect(save).toBeDefined();
    await expect(save).resolves.toBeUndefined();
    await expect(readSavedEvent(cacheSession, roomId, '$new')).resolves.toMatchObject({
      event_id: '$new',
    });
  });

  it('shows the edited offline reply after a shared multi-batch legacy replacement fill', async () => {
    const cacheSession = 'legacy-fill-reply';
    const { body, duplicateId, threadId, candidates } = await legacyFillFixture(cacheSession);
    const scans = vi.fn();
    watchLegacyFill(scans);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const { mx, room } = clientRoom();
    const shown = vi.fn();
    const queue = vi.fn();
    const target = createThreadOpenTargetSession({
      mx,
      room,
      sessionId: cacheSession,
      threadId,
      eventId,
      isCurrentThreadOpen: () => true,
      notifyEventsChanged: vi.fn(),
      readRows: () => [],
      showDetachedTarget: (event) => shown(event.getContent().body),
      targets: {
        queue,
        getPending: () => undefined,
        complete: vi.fn(),
        discard: vi.fn(),
        advanceAttempt: vi.fn(),
        wakeRetry: vi.fn(),
      },
    });
    try {
      const [lookup] = await Promise.all([candidates(), target.loadCached()]);
      expect(lookup.value).toEqual([
        [roomId, eventId, EMBED_REPLACEMENT, 3, '$z-edit'],
        [roomId, eventId, EMBED_REPLACEMENT, 2, duplicateId],
        [roomId, eventId, EMBED_REPLACEMENT, 1, duplicateId],
      ]);
      expect(shown).toHaveBeenCalledWith(body);
      expect(queue).toHaveBeenCalledWith({ threadId, eventId, highlight: true });
      expect(scans).toHaveBeenCalledTimes(4);
    } finally {
      target.cleanup();
    }
  });

  it('does not mark an interrupted legacy replacement fill as listed', async () => {
    const { candidates, listed } = await legacyFillFixture('legacy-fill-interrupted');
    let batches = 0;
    watchLegacyFill((txn) => {
      if (++batches === 2) txn.abort();
    });
    await expect(candidates()).rejects.toBeDefined();
    await expect(listed()).resolves.toBeUndefined();
    await expect(candidates()).resolves.toMatchObject({ done: false });
    await expect(listed()).resolves.toEqual([roomId, '__replacements']);
  });

  it.each([true, false])(
    'opens the readable saved revision of an encrypted message (edit key: %s)',
    async (unlocked) => {
      const original = {
        ...raw,
        type: 'm.room.encrypted',
        content: { ciphertext: 'sealed original' },
      };
      const edit = {
        ...original,
        event_id: '$sealed-edit',
        origin_server_ts: 2,
        content: {
          ciphertext: 'sealed edit',
          'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
        },
      };
      vi.mocked(repository.loadCachedEventsAcrossRoomScopes).mockRestore();
      await saveRoomEventsToCache(sessionId, roomId, [original, edit]);
      const view = mount();
      const decryptEvent = vi.fn(async (event: MatrixEvent) => {
        if (event.getId() === eventId)
          return { clearEvent: { type: raw.type, content: raw.content } };
        if (!unlocked) throw new Error('No key for edit');
        return {
          clearEvent: {
            type: raw.type,
            content: { 'm.new_content': { ...raw.content, body: 'Revised encrypted message.' } },
          },
        };
      });
      vi.spyOn(view.mx, 'getCrypto').mockReturnValue({ decryptEvent } as unknown as ReturnType<
        typeof view.mx.getCrypto
      >);
      await view.openSaved();
      expect(view.shownBodies()).toEqual(
        unlocked ? ['Revised encrypted message.'] : [raw.content.body]
      );
      expect(decryptEvent.mock.calls.map(([event]) => event.getId())).toEqual([
        eventId,
        edit.event_id,
      ]);
      expect(view.room.findEventById(edit.event_id)).toBeUndefined();
      expect(await readSavedEvent(sessionId, roomId, edit.event_id)).toMatchObject(edit);
    }
  );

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
    const { engine } = view;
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

  it.each([
    'redaction',
    'edit',
    'edit redaction',
    'older edit redaction',
    'rejected edit redaction',
  ] as const)(
    'paints a mounted saved message when gap recovery commits a missing %s',
    async (change) => {
      const cacheSessionId = createSessionId('https://example.org', '@reader:example.org');
      const view = mount(false, false, cacheSessionId);
      const { engine, room, mx } = view;
      const editedBody = 'A corrected saved message.';
      const edit = {
        ...raw,
        event_id: '$edit',
        origin_server_ts: 2,
        content: {
          ...raw.content,
          body: `* ${editedBody}`,
          'm.new_content': { ...raw.content, body: editedBody },
          'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
        },
      };
      const hasEdit = change.endsWith('edit redaction');
      const rejected = change === 'rejected edit redaction';
      const redacts =
        change === 'older edit redaction' ? '$older' : hasEdit ? edit.event_id : eventId;
      const redaction = {
        ...raw,
        event_id: '$missed-redaction',
        type: 'm.room.redaction',
        sender: rejected ? '@visitor:elsewhere.org' : raw.sender,
        origin_server_ts: 3,
        ...(change === 'redaction' ? { redacts } : {}),
        content: { redacts },
      };
      type Page = Awaited<ReturnType<typeof mx.createMessagesRequest>>;
      let resolvePage!: (value: Page) => void;
      const page = new Promise<Page>((resolve) => {
        resolvePage = resolve;
      });
      const messages = vi.spyOn(mx, 'createMessagesRequest').mockReturnValue(page);
      const recovered = vi.fn();
      const stopObserve = engine.subscribeRoomRecovery(roomId, recovered);
      const liveRedaction = vi.fn();
      room.on(RoomEvent.Redaction, liveRedaction);
      vi.mocked(loadCachedRoomEvent).mockImplementation(readSavedEvent);
      const cached = hasEdit ? { ...raw, unsigned: { 'm.relations': { 'm.replace': edit } } } : raw;
      await saveRoomEventsToCache(cacheSessionId, roomId, [cached]);
      try {
        await view.openSaved();
        const displayed = room.getKnownEvent(eventId);
        const before = hasEdit ? editedBody : raw.content.body;
        expect(view.shownBodies()).toEqual([before]);
        view.setOnline.mockReturnValue(true);
        mx.reEmitter.reEmit(room, [
          RoomEvent.Timeline,
          RoomEvent.TimelineReset,
          RoomEvent.Redaction,
        ]);
        engine.start();
        engine.noteRoomFocused(roomId);
        mx.emit(ClientEvent.Sync, SyncState.Syncing, null, {});
        await act(async () => {
          room.resetLiveTimeline('limited');
          await room.addLiveEvents(
            [new MatrixEvent({ ...raw, event_id: '$after-gap', origin_server_ts: 4 })],
            { addToState: false }
          );
        });
        await vi.waitFor(() =>
          expect(messages).toHaveBeenCalledWith(
            roomId,
            'limited',
            expect.any(Number),
            Direction.Backward
          )
        );
        expect(view.shownBodies()).toEqual([before]);

        const recoveredEvent = change === 'edit' ? edit : redaction;
        if (rejected) {
          // A committed page must not reinstate an association rejected by the SDK's live batch.
          const denied = new MatrixEvent({
            ...redaction,
            redacts,
            content: { ...redaction.content },
          });
          await act(async () => room.addLiveEvents([denied], { addToState: false }));
          expect(denied.getAssociatedId()).toBeUndefined();
        }
        await act(async () => {
          resolvePage({ start: 'limited', chunk: [recoveredEvent] });
          await vi.waitFor(() =>
            expect(recovered).toHaveBeenCalledWith(
              expect.arrayContaining([
                expect.objectContaining({
                  event: expect.objectContaining({ event_id: recoveredEvent.event_id }),
                }),
              ])
            )
          );
        });
        const stored = await readSavedEvent(cacheSessionId, roomId, eventId);
        if (change === 'redaction') {
          expect(displayed?.isRedacted()).toBe(true);
          expect(stored?.content).toEqual({});
        } else if (change === 'edit redaction') {
          expect(stored?.unsigned?.['m.relations']?.['m.replace']).toBeUndefined();
        } else {
          expect(stored?.unsigned?.['m.relations']?.['m.replace']?.event_id).toBe(edit.event_id);
        }
        expect(liveRedaction).not.toHaveBeenCalled();
        expect(room.getTimelineForEvent(eventId)).toBeNull();
        expect(view.shownBodies()).toEqual(
          change === 'redaction'
            ? []
            : [
                change === 'edit'
                  ? editedBody
                  : change === 'edit redaction'
                    ? raw.content.body
                    : before,
              ]
        );
        if (change === 'edit redaction') {
          view.setOnline.mockReturnValue(false);
          view.retarget('$another');
          expect(room.getKnownEvent(eventId)).toBeUndefined();
          view.retarget(eventId);
          await view.openSaved();
          expect(view.shownBodies()).toEqual([raw.content.body]);
        }
      } finally {
        stopObserve();
        engine.stop();
        await clearRoomCachedContent(cacheSessionId, roomId);
      }
    }
  );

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
    act(() => view.room.clearKnownEvents());
    expect(view.shownBodies()).toEqual(['Unrelated live message.', 'Live context.']);
  });

  it('withdraws the mounted saved row and its focus when downloaded content is cleared', async () => {
    const session = createSessionId('https://example.org', '@reader:example.org');
    const view = mount(false, false, session);
    vi.mocked(loadCachedRoomEvent).mockResolvedValue(raw);
    view.engine.start();
    try {
      await view.openSaved();
      expect(view.shownBodies()).toEqual([raw.content.body]);
      act(() => {
        view.room.addKnownEvent(new MatrixEvent({ ...raw, event_id: '$other' }));
        view.room.forgetKnownEvent('$other');
      });
      expect(view.shownBodies()).toEqual([raw.content.body]);
      await act(async () => {
        await clearRoomCachedContent(session, roomId);
      });
      expect(view.room.getKnownEvent(eventId)).toBeUndefined();
      expect(view.shownBodies()).toEqual([]);
      expect(view.setFocusItem).toHaveBeenLastCalledWith(expect.any(Function));
      const clearFocus = view.setFocusItem.mock.lastCall?.[0];
      const focused = { eventId, index: 0, scrollTo: true, highlight: true };
      expect(typeof clearFocus === 'function' && clearFocus(focused)).toBeUndefined();
    } finally {
      view.engine.stop();
    }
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

  it('opens a saved row when the same membership is redelivered during the read', async () => {
    const view = mount();
    const { event } = view.room.getMember(reader)!.events.member!;
    vi.mocked(loadCachedRoomEvent).mockImplementationOnce(() => {
      view.room.currentState.setStateEvents([new MatrixEvent({ ...event })]);
      return Promise.resolve(raw);
    });
    await view.openSaved();
    expect(view.shownBodies()).toEqual([raw.content.body]);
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
      await vi.waitFor(() => expect(loadCachedRoomEvent).toHaveBeenCalledOnce());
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

  const connectionLost = () => new ConnectionError('Unreachable fixture');
  const online = () => {
    const view = mount(true);
    view.fetch.mockRejectedValue(connectionLost());
    view.context.mockRejectedValue(connectionLost());
    vi.mocked(loadCachedRoomEvent).mockResolvedValue(raw);
    return view;
  };

  it('highlights the exact saved row after an online context transport failure', async () => {
    const view = online();
    await view.openSaved();
    expect(view.setFocusItem).toHaveBeenCalledExactlyOnceWith({
      eventId,
      index: 0,
      highlight: true,
      scrollTo: true,
    });
    expect(view.shownBodies()).toEqual([raw.content.body]);
    expect(view.context).toHaveBeenCalledOnce();
    expect(loadCachedRoomEvent).toHaveBeenCalledExactlyOnceWith(sessionId, roomId, eventId);
    expect(view.context.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(loadCachedRoomEvent).mock.invocationCallOrder[0]!
    );
    expect(view.room.getTimelineForEvent(eventId)).toBeNull();
  });

  it.each(['forbidden', 'not found', 'missing', 'aborted', 'redirect denied'] as const)(
    'does not use the saved row after %s',
    async (reason) => {
      const view = online();
      const forbidden = new MatrixError({ errcode: 'M_FORBIDDEN', error: 'Fixture denial' }, 403);
      if (reason === 'redirect denied') view.fetch.mockRejectedValue(forbidden);
      else if (reason === 'forbidden') view.context.mockRejectedValue(forbidden);
      else if (reason === 'not found')
        view.context.mockRejectedValue(new MatrixError({ errcode: 'M_NOT_FOUND' }, 404));
      else if (reason === 'missing') view.context.mockResolvedValue(null);
      else view.context.mockRejectedValue(new DOMException('Fixture cancel', 'AbortError'));
      await view.openSaved();
      expect(view.context).toHaveBeenCalledOnce();
      expect(loadCachedRoomEvent).not.toHaveBeenCalled();
      expect(view.setFocusItem).not.toHaveBeenCalled();
    }
  );

  it.each(['route', 'lease', 'SDK placement'] as const)(
    'does not publish a transport fallback when %s changes during the saved read',
    async (change) => {
      const view = online();
      let current = true;
      let finishRead!: (value: typeof raw) => void;
      const pending = new Promise<typeof raw>((resolve) => {
        finishRead = resolve;
      });
      vi.mocked(loadCachedRoomEvent).mockReturnValue(pending);
      let opening: Promise<boolean> | undefined;
      await act(async () => {
        opening = view.open(eventId, () => current, false);
      });
      await vi.waitFor(() => expect(loadCachedRoomEvent).toHaveBeenCalledOnce());
      await act(async () => {
        if (change === 'route') current = false;
        if (change === 'lease') await clearRoomCachedContent(sessionId, roomId);
        if (change === 'SDK placement') {
          const placed = new MatrixEvent({ ...raw, content: { ...raw.content, body: 'SDK row.' } });
          await view.room.addLiveEvents([placed], { addToState: false });
        }
        finishRead(raw);
        await opening;
      });
      expect(view.shownBodies()).not.toContain(raw.content.body);
      if (change === 'SDK placement') {
        expect(view.setFocusItem).toHaveBeenCalledWith({
          eventId,
          index: 0,
          highlight: true,
          scrollTo: true,
        });
        expect(view.shownBodies()).toContain('SDK row.');
      } else expect(view.setFocusItem).not.toHaveBeenCalled();
    }
  );

  it('keeps the server context path online', async () => {
    vi.mocked(loadCachedRoomEvent).mockResolvedValue(raw);
    const view = mount(true);
    view.fetch.mockResolvedValue(raw);
    view.context.mockRestore();
    const context = vi.spyOn(view.mx, 'getEventTimeline');
    vi.spyOn(view.mx, 'getEventContext').mockResolvedValue({
      event: { ...raw, content: { ...raw.content, body: 'Online context.' } },
      events_before: [],
      events_after: [],
      state: [],
      start: 'back',
      end: 'forward',
    });
    await view.openSaved();
    expect(view.shownBodies()).toEqual(['Online context.']);
    expect(view.setFocusItem).toHaveBeenCalledWith({
      eventId,
      index: 0,
      highlight: true,
      scrollTo: true,
    });
    expect(loadCachedRoomEvent).not.toHaveBeenCalled();
    expect(view.fetch).toHaveBeenCalledWith(roomId, eventId);
    expect(context).toHaveBeenCalledWith(view.room.getUnfilteredTimelineSet(), eventId);
    expect(view.room.getTimelineForEvent(eventId)).not.toBeNull();
  });
});
