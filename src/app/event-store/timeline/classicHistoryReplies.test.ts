import 'fake-indexeddb/auto';
import {
  ClientEvent,
  Direction,
  MatrixClient,
  MatrixEvent,
  MemoryStore,
  RoomEvent,
  Room,
  type IRoomEvent,
} from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import { keepCachedHistoryReplies } from '../cache/cachedHistoryReplies';
import {
  deleteCacheStoreDb,
  loadCachedRoomEvent,
  saveRoomEventsToCache,
  saveThreadEventsToCache,
} from '../cache/db';
import { loadThreadLinkPointers, rememberThreadLinkPointers } from '../cache/eventRepository';
import { createSyncEngine } from '../engine/syncEngine';
import { primeThreadLinks, recordThreadLinkHistory } from '../thread-links/threadLinkHistory';
import { threadLinkIndex } from '../thread-links/threadLinkIndex';
import {
  getHistoryReplies,
  getShownHistoryReplies,
  takePageThreadEvents,
} from './classicHistoryReplies';
import { paginateRoomHistory } from '../sdk/roomHistoryPageSdk';

const ROOM_ID = '!room:example.org';

class ThreadEnabledClient extends MatrixClient {
  constructor() {
    super({
      baseUrl: 'https://example.org',
      userId: '@alice:example.org',
      store: new MemoryStore(),
    });
    // startClient normally stores this option after server discovery and starts sync.
    this.clientOpts = { threadSupport: true };
  }
}

const raw = (id: string, ts: number, content: Record<string, unknown> = {}): IRoomEvent => ({
  event_id: id,
  room_id: ROOM_ID,
  sender: '@agent:example.org',
  type: 'm.room.message',
  origin_server_ts: ts,
  content: { msgtype: 'm.text', body: id, ...content },
});

const inThread = { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } };
const reactionTo = (eventId: string): IRoomEvent => ({
  ...raw('$reaction', 5),
  type: 'm.reaction',
  content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: eventId, key: '+1' } },
});
const editOf = (eventId: string) => ({
  'm.new_content': { msgtype: 'm.text', body: 'edited' },
  'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
});

/** A room whose server answers each history page with `chunk`, newest first. */
const setup = (chunk: IRoomEvent[]) => {
  const mx = new ThreadEnabledClient();
  const room = new Room(ROOM_ID, mx, '@alice:example.org', { timelineSupport: true });
  const edge = room.getLiveTimeline();
  edge.setPaginationToken('older', Direction.Backward);
  const request = vi
    .spyOn(mx, 'createMessagesRequest')
    .mockImplementation(async () => ({ chunk, start: 'older', end: 'oldest' }));
  return { mx, room, edge, request };
};

const FILTERS = {
  ignoredUsersSet: new Set<string>(),
  showHiddenEvents: false,
  hideMembershipEvents: false,
  hideNickAvatarEvents: false,
};

describe('paginateRoomHistory', () => {
  it.each(['server', 'cache'] as const)(
    'renders Classic %s citations but indexes only independent observations',
    async (source) => {
      const root = raw('$root', 1);
      const target = raw('$target', 2);
      const body = `See https://matrix.to/#/${ROOM_ID}/$target`;
      const citation = raw('$citation', 3, { ...inThread, body });
      const reply = raw('$reply', 4, inThread);
      const edit = raw('$edit', 5, {
        ...editOf('$reply'),
        'm.new_content': { msgtype: 'm.text', body },
      });
      const { mx, room, edge } = setup([edit, reply, citation]);
      mx.store.storeRoom(room);
      room.updateMyMembership('join');
      onTestFinished(recordThreadLinkHistory(mx));
      for (const rawRoot of [root, target]) {
        const event = new MatrixEvent(rawRoot);
        edge.getTimelineSet().addLiveEvent(event, { addToState: false });
        mx.emit(ClientEvent.Event, event);
      }

      if (source === 'server') {
        await paginateRoomHistory(mx, room, edge, true, 50, true);
      } else {
        const sessionId = 'classic-link-history';
        onTestFinished(() => deleteCacheStoreDb(sessionId));
        await saveThreadEventsToCache(sessionId, ROOM_ID, '$root', [citation, reply, edit], root);
        await keepCachedHistoryReplies({
          mx,
          sessionId,
          room,
          timeline: edge,
          from: { eventId: '$root', ts: 1 },
        });
      }

      expect(
        getHistoryReplies([edge])
          .map((event) => event.getId())
          .sort()
      ).toEqual(['$citation', '$reply']);
      expect(room.getThread('$root')).toBeNull();
      const index = threadLinkIndex(mx);
      for (const id of ['$root', '$target', '$citation', '$reply']) {
        expect(index.event(ROOM_ID, id)?.getId(), id).toBe(id);
      }
      const links = index.connections({ roomId: ROOM_ID, threadId: '$target' });
      if (source === 'cache') {
        const cached = getHistoryReplies([edge]).find((event) => event.getId() === '$reply')!;
        expect(
          getLatestMessageContent(cached, getEditedEvent('$reply', cached, edge.getTimelineSet()))
            .body
        ).toBe(body);
        expect(links).toEqual([]);
      } else {
        expect(links).toMatchObject([{ other: { threadId: '$root' } }]);
        expect(links[0]?.evidence.map(({ there }) => there).sort()).toEqual([
          '$citation',
          '$reply',
        ]);
      }
    }
  );

  it('indexes a wire citation from the reused cache model after a failed replay', async () => {
    const target = raw('$target', 1);
    const citation = raw('$citation', 2, { body: `See https://matrix.to/#/${ROOM_ID}/$target` });
    const { mx, room, edge } = setup([structuredClone(citation), target]);
    mx.store.storeRoom(room);
    room.updateMyMembership('join');
    mx.reEmitter.reEmit(room, [RoomEvent.Timeline]);
    onTestFinished(recordThreadLinkHistory(mx));
    const sessionId = 'cached-room-citation';
    onTestFinished(() => deleteCacheStoreDb(sessionId));
    await saveRoomEventsToCache(sessionId, ROOM_ID, [citation]);
    const cached = room.addKnownEvent(
      mx.getEventMapper()((await loadCachedRoomEvent(sessionId, ROOM_ID, '$citation'))!)
    );
    const index = threadLinkIndex(mx);
    const links = () => index.connections({ roomId: ROOM_ID, threadId: '$target' });
    expect(index.checkReplay(ROOM_ID, '$citation', new AbortController().signal)).toBeTypeOf(
      'function'
    );
    expect(links()).toEqual([]);

    await paginateRoomHistory(mx, room, edge, true, 50, false);
    expect(room.findTimelineEventById('$citation')).toBe(cached);
    expect(links()).toMatchObject([{ evidence: [{ kind: 'reference', there: '$citation' }] }]);
  });

  it('uses an unbundled standalone edit from a newer backward page', async () => {
    const citation = raw('$citation', 2, { body: `See https://matrix.to/#/${ROOM_ID}/$target` });
    const edit = raw('$edit', 3, editOf('$citation'));
    const { mx, room, edge, request } = setup([edit]);
    mx.store.storeRoom(room);
    room.updateMyMembership('join');
    mx.reEmitter.reEmit(room, [RoomEvent.Timeline]);
    onTestFinished(recordThreadLinkHistory(mx));

    await paginateRoomHistory(mx, room, edge, true, 50, false);
    expect(room.findEventById('$edit')).toBeUndefined();
    request.mockResolvedValue({ chunk: [citation, raw('$target', 1)], start: 'oldest' });
    await paginateRoomHistory(mx, room, edge, true, 50, false);
    const index = threadLinkIndex(mx);
    const shown = room.findTimelineEventById('$citation')!;
    expect(
      getLatestMessageContent(shown, getEditedEvent('$citation', shown, edge.getTimelineSet())).body
    ).toBe('edited');
    expect(index.connections({ roomId: ROOM_ID, threadId: '$target' })).toEqual([]);
  });

  it.each([
    ['cleartext', true],
    ['late key', true],
    ['left before key', true],
    ['cleartext', false],
  ] as const)(
    'recovers manual links from pages that precede both roots (%s, keepReplies: %s)',
    async (encoding, keepReplies) => {
      const marker = (id: string, root: string) => ({
        ...raw(id, 4),
        type: 'io.mindroom.thread.link',
        unsigned: {},
        content: {
          v: 1,
          op: 'link',
          id: 'a'.repeat(64),
          'm.relates_to': { rel_type: 'm.reference', event_id: root },
        },
      });
      const a = marker('$halfA', '$root');
      const b = marker('$halfB', '$target');
      const wrapped = {
        ...a,
        type: 'm.room.encrypted',
        content: { ciphertext: 'opaque', 'm.relates_to': a.content['m.relates_to'] },
      };
      const { mx, room, edge, request } = setup(encoding === 'cleartext' ? [a, b] : [wrapped, b]);
      mx.store.storeRoom(room);
      room.updateMyMembership('join');
      mx.reEmitter.reEmit(room, [RoomEvent.Timeline]);
      onTestFinished(recordThreadLinkHistory(mx));
      let locked: MatrixEvent | undefined;
      vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
        if (event.isEncrypted()) locked = event;
      });
      await paginateRoomHistory(mx, room, edge, true, 50, keepReplies);
      expect(room.findEventById('$halfA')).toBeUndefined();
      expect(room.findEventById('$halfB')).toBeUndefined();

      request.mockResolvedValue({ chunk: [raw('$target', 2), raw('$root', 1)], start: 'oldest' });
      await paginateRoomHistory(mx, room, edge, true, 50, keepReplies);
      const index = threadLinkIndex(mx);
      const endpoint = { roomId: ROOM_ID, threadId: '$target' };
      const relations = vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [b] });
      const controller = new AbortController();
      onTestFinished(() => controller.abort());
      primeThreadLinks(mx, room, endpoint.threadId, controller.signal);
      if (encoding !== 'cleartext') {
        expect(index.connections(endpoint)).toEqual([]);
        expect(locked?.getId()).toBe(a.event_id);
        if (encoding === 'left before key') {
          room.updateMyMembership('leave');
          mx.emit(RoomEvent.MyMembership, room, 'leave', 'join');
        }
        await locked!.attemptDecryption({
          decryptEvent: () => Promise.resolve({ clearEvent: a }),
        } as never);
      }
      index.flush();
      if (encoding === 'left before key') expect(index.connections(endpoint)).toEqual([]);
      else
        expect(index.connections(endpoint)).toMatchObject([
          { other: { threadId: '$root' }, evidence: [{ kind: 'manual' }] },
        ]);
      expect(relations.mock.calls.map(([, id]) => id)).toEqual(['$target']);
    }
  );

  it.each(['server edit', 'overlapping cache and server replies'] as const)(
    'keeps a Classic backlink through incomplete replay after %s',
    async (arrival) => {
      const target = raw('$target', 2);
      const body = `See https://matrix.to/#/${ROOM_ID}/$target`;
      const overlap = arrival === 'overlapping cache and server replies';
      const reply = raw('$reply', 3, overlap ? { ...inThread, body } : inThread);
      const currentEdit = raw('$edit', 24, {
        ...editOf(reply.event_id),
        'm.new_content': { msgtype: 'm.text', body },
      });
      const { mx, room, edge } = setup(overlap ? [reply] : [currentEdit, reply]);
      mx.store.storeRoom(room);
      room.updateMyMembership('join');
      const engine = createSyncEngine({ mx });
      const { sessionId } = engine;
      onTestFinished(() => deleteCacheStoreDb(sessionId));
      onTestFinished(recordThreadLinkHistory(mx, engine));
      for (const original of [raw('$root', 1), target]) {
        const event = new MatrixEvent(original);
        edge.getTimelineSet().addLiveEvent(event, { addToState: false });
        mx.emit(ClientEvent.Event, event);
      }
      if (overlap) {
        await saveThreadEventsToCache(sessionId, ROOM_ID, '$root', [reply]);
        await keepCachedHistoryReplies({
          mx,
          sessionId,
          room,
          timeline: edge,
          from: { eventId: '$root', ts: 1 },
        });
        expect(getHistoryReplies([edge]).map((event) => event.getId())).toEqual([reply.event_id]);
      }
      await paginateRoomHistory(mx, room, edge, true, 50, true);
      expect(room.getThread('$root')).toBeNull();
      expect(getHistoryReplies([edge]).map((event) => event.getId())).toEqual([reply.event_id]);

      const index = threadLinkIndex(mx);
      const links = () => index.connections({ roomId: ROOM_ID, threadId: target.event_id });
      await vi.waitFor(async () => {
        const hints = await loadThreadLinkPointers(sessionId, ROOM_ID);
        expect(hints.events).toContain(reply.event_id);
      });
      const expected = [
        { other: { threadId: '$root' }, evidence: [{ kind: 'reference', there: reply.event_id }] },
      ];
      expect(links()).toMatchObject(expected);
      vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(reply);
      const relations = vi
        .spyOn(mx, 'fetchRelations')
        .mockImplementation(async (_room, _id, rel) =>
          rel === 'm.replace' ? { chunk: [], next_batch: 'more' } : { chunk: [] }
        );
      const controller = new AbortController();
      onTestFinished(() => controller.abort());
      primeThreadLinks(mx, room, target.event_id, controller.signal, sessionId);
      await vi.waitFor(() => {
        expect(relations).toHaveBeenCalledWith(
          ROOM_ID,
          reply.event_id,
          'm.replace',
          expect.anything(),
          expect.anything()
        );
        expect(links()).toMatchObject(expected);
      });
    }
  );

  it('keeps a known edit when Classic sees the original again after a failed cold check', async () => {
    const reply = raw('$reply', 3, {
      ...inThread,
      body: `See https://matrix.to/#/${ROOM_ID}/$target`,
    });
    const edit = raw('$redirect', 4, {
      ...editOf(reply.event_id),
      'm.new_content': { msgtype: 'm.text', body: `See https://matrix.to/#/${ROOM_ID}/$other` },
    });
    const { mx, room, edge, request } = setup([edit, reply]);
    mx.store.storeRoom(room);
    room.updateMyMembership('join');
    onTestFinished(recordThreadLinkHistory(mx));
    const sessionId = 'classic-cold-check';
    onTestFinished(() => deleteCacheStoreDb(sessionId));
    await rememberThreadLinkPointers(
      sessionId,
      ROOM_ID,
      { events: ['$target', '$reply'], manualRoots: [] },
      () => true
    );
    for (const id of ['$root', '$target']) mx.emit(ClientEvent.Event, new MatrixEvent(raw(id, 1)));
    await paginateRoomHistory(mx, room, edge, true, 50, true);
    const index = threadLinkIndex(mx);
    const links = (threadId: string) => index.connections({ roomId: ROOM_ID, threadId });
    expect(links('$target')).toEqual([]);

    const pointRead = vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue(new Error('Offline'));
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    const controller = new AbortController();
    onTestFinished(() => controller.abort());
    primeThreadLinks(mx, room, '$target', controller.signal, sessionId);
    await vi.waitFor(() =>
      expect(pointRead).toHaveBeenCalledWith(ROOM_ID, reply.event_id, expect.anything())
    );

    // The server supplies the same reply without a replacement bundle on the next page.
    request.mockResolvedValue({ chunk: [reply], start: 'oldest', end: 'more' });
    await paginateRoomHistory(mx, room, edge, true, 50, true);
    mx.emit(ClientEvent.Event, new MatrixEvent(raw('$other', 2)));
    index.flush();
    expect(links('$target')).toEqual([]);
    expect(links('$other')).toMatchObject([
      { evidence: [{ kind: 'reference', there: reply.event_id }] },
    ]);
  });

  it('makes a cached Classic reply readable, not authoritative, when its key arrives', async () => {
    const body = `See https://matrix.to/#/${ROOM_ID}/$target`;
    const clear = raw('$late', 3, { ...inThread, body });
    const encrypted = { ...clear, type: 'm.room.encrypted', content: { ...inThread } };
    const { mx, room, edge } = setup([]);
    mx.store.storeRoom(room);
    room.updateMyMembership('join');
    onTestFinished(recordThreadLinkHistory(mx));
    for (const root of [raw('$root', 1), raw('$target', 2)]) {
      mx.emit(ClientEvent.Event, new MatrixEvent(root));
    }
    const sessionId = 'classic-late-key';
    onTestFinished(() => deleteCacheStoreDb(sessionId));
    await saveThreadEventsToCache(sessionId, ROOM_ID, '$root', [encrypted]);
    await keepCachedHistoryReplies({
      mx,
      sessionId,
      room,
      timeline: edge,
      from: { eventId: '$root', ts: 1 },
    });

    const index = threadLinkIndex(mx);
    const links = () => index.connections({ roomId: ROOM_ID, threadId: '$target' });
    const [cached] = getHistoryReplies([edge]);
    expect(cached?.getId()).toBe(clear.event_id);
    expect(links()).toEqual([]);
    await cached!.attemptDecryption({
      decryptEvent: () => Promise.resolve({ clearEvent: clear }),
    } as never);
    index.flush();
    expect(index.event(ROOM_ID, clear.event_id)?.getOriginalContent().body).toBe(body);
    expect(links()).toEqual([]);
  });

  it.each(['detached Classic', 'SDK-owned'] as const)(
    'keeps a verified %s citation when cache hydration carries a stale bundle',
    async (source) => {
      const reply = raw('$reply', 4, {
        ...inThread,
        body: `See https://matrix.to/#/${ROOM_ID}/$target`,
      });
      const staleEdit = raw('$staleEdit', 5, {
        ...editOf(reply.event_id),
        'm.new_content': { msgtype: 'm.text', body: `See https://matrix.to/#/${ROOM_ID}/$other` },
      });
      const { mx, room, edge } = setup([reply]);
      mx.store.storeRoom(room);
      room.updateMyMembership('join');
      const engine = createSyncEngine({ mx });
      const { sessionId } = engine;
      onTestFinished(() => deleteCacheStoreDb(sessionId));
      onTestFinished(recordThreadLinkHistory(mx, engine));
      for (const root of [raw('$root', 1), raw('$target', 2), raw('$other', 3)]) {
        mx.emit(ClientEvent.Event, new MatrixEvent(root));
      }
      const timelineSet = room.getUnfilteredTimelineSet();
      if (source === 'SDK-owned') {
        const sdkCopy = mx.getEventMapper()(reply);
        const thread = room.createThread('$root', new MatrixEvent(raw('$root', 1)), [], false);
        thread.timelineSet.addEventsToTimeline([sdkCopy], true, false, thread.liveTimeline);
        mx.emit(ClientEvent.Event, sdkCopy);
      } else await paginateRoomHistory(mx, room, edge, true, 50, true);
      expect(!!room.findEventById(reply.event_id)).toBe(source === 'SDK-owned');
      if (source === 'detached Classic') {
        expect(getHistoryReplies([edge]).map((event) => event.getId())).toEqual([reply.event_id]);
      }

      const index = threadLinkIndex(mx);
      const links = (threadId: string) => index.connections({ roomId: ROOM_ID, threadId });
      const expected = [{ evidence: [{ kind: 'reference', there: reply.event_id }] }];
      await vi.waitFor(async () => {
        expect(links('$target')).toMatchObject(expected);
        expect((await loadThreadLinkPointers(sessionId, ROOM_ID)).events).toContain(reply.event_id);
      });
      const pointRead = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(reply);
      const relations = vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
      const controller = new AbortController();
      onTestFinished(() => controller.abort());
      primeThreadLinks(mx, room, '$target', controller.signal, sessionId);
      await vi.waitFor(() => {
        expect(pointRead).toHaveBeenCalledWith(ROOM_ID, reply.event_id, expect.anything());
        expect(relations).toHaveBeenCalledWith(
          ROOM_ID,
          reply.event_id,
          'm.replace',
          expect.anything(),
          expect.anything()
        );
      });
      expect(links('$target')).toMatchObject(expected);

      // A jump hydrates another Classic chain, so the same reply can be read from disk again.
      await saveThreadEventsToCache(sessionId, ROOM_ID, '$root', [
        { ...reply, unsigned: { 'm.relations': { 'm.replace': staleEdit } } },
      ]);
      const cachedEdge = timelineSet.addTimeline();
      await keepCachedHistoryReplies({
        mx,
        sessionId,
        room,
        timeline: cachedEdge,
        from: { eventId: '$root', ts: 1 },
      });
      const [cached] = getHistoryReplies([cachedEdge]);
      // Ordinary timeline hydration is unchanged. The stale edit must not become link evidence.
      expect(cached?.replacingEvent()?.getId()).toBe(staleEdit.event_id);
      if (source === 'SDK-owned') expect(cached).toBe(room.findEventById(reply.event_id));
      index.flush();
      expect(links('$target')).toMatchObject(expected);
      expect(links('$other')).toEqual([]);

      const live = { ...staleEdit, event_id: '$freshEdit', origin_server_ts: 6 };
      mx.emit(ClientEvent.Event, new MatrixEvent(live));
      index.flush();
      expect(links('$target')).toEqual([]);
      expect(links('$other')).toMatchObject(expected);
      const redaction = {
        ...raw('$redaction', 7),
        type: 'm.room.redaction',
        redacts: live.event_id,
        unsigned: {},
      };
      pointRead.mockResolvedValueOnce({
        ...live,
        content: {},
        unsigned: { redacted_because: redaction },
      });
      mx.emit(ClientEvent.Event, new MatrixEvent(redaction));
      await vi.waitFor(() => expect(links('$target')).toMatchObject(expected));
      expect(links('$other')).toEqual([]);
    }
  );

  it('keeps the thread replies of a room page, which the SDK drops, with their edits', async () => {
    const { mx, room, edge, request } = setup([
      raw('$edit', 4, editOf('$reply')),
      raw('$reply', 3, inThread),
      raw('$root', 2),
      raw('$note', 1),
    ]);

    await expect(paginateRoomHistory(mx, room, edge, true, 50, true)).resolves.toBe(true);

    expect(request).toHaveBeenCalledWith(ROOM_ID, 'older', 50, Direction.Backward, undefined);
    expect(edge.getEvents().map((event) => event.getId())).toEqual(['$note', '$root']);
    expect(edge.getPaginationToken(Direction.Backward)).toBe('oldest');
    const replies = getHistoryReplies([edge]);
    expect(replies.map((event) => event.getId())).toEqual(['$reply']);
    const [reply] = replies as [MatrixEvent];
    expect(getEditedEvent('$reply', reply, room.getUnfilteredTimelineSet())?.getId()).toBe('$edit');

    // The same reply again (a page asked twice) is kept once.
    edge.setPaginationToken('older', Direction.Backward);
    await paginateRoomHistory(mx, room, edge, true, 50, true);
    expect(getHistoryReplies([edge])).toHaveLength(1);
  });

  it.each(['oldest', undefined])(
    'keeps only the part of a backward Classic page before the live barrier (end: %s)',
    async (end) => {
      const { mx, room, edge: live, request } = setup([]);
      const timelineSet = room.getUnfilteredTimelineSet();
      timelineSet.addLiveEvent(new MatrixEvent(raw('$barrier', 3)), { addToState: false });
      const edge = timelineSet.addTimeline();
      edge.setPaginationToken('older', Direction.Backward);
      request.mockResolvedValue({
        chunk: [
          raw('$keptReply', 5, inThread),
          raw('$kept', 4),
          raw('$barrier', 3),
          raw('$discardedReply', 2, inThread),
          raw('$discarded', 1),
        ],
        start: 'older',
        end,
      });

      await expect(paginateRoomHistory(mx, room, edge, true, 50, true)).resolves.toBe(false);

      expect(edge.getEvents().map((event) => event.getId())).toEqual(['$kept']);
      expect(live.getEvents().map((event) => event.getId())).toEqual(['$barrier']);
      expect(getHistoryReplies([edge]).map((event) => event.getId())).toEqual(['$keptReply']);
      expect(takePageThreadEvents(edge).map((event) => event.getId())).toEqual(['$keptReply']);
      expect(edge.getBackwardPaginationTokenForCache()).toBeUndefined();
    }
  );

  it('does not cache a null backward cursor on a detached segment joined before the live barrier', async () => {
    const barrier = raw('$barrier', 2);
    const overlap = raw('$overlap', 4);
    const {
      mx,
      room,
      edge: live,
    } = setup([raw('$bridge', 5), overlap, raw('$kept', 3), barrier, raw('$discarded', 1)]);
    const timelineSet = room.getUnfilteredTimelineSet();
    timelineSet.addLiveEvent(new MatrixEvent(barrier), { addToState: false });
    const older = timelineSet.addTimeline();
    timelineSet.addEventsToTimeline(
      [new MatrixEvent(overlap)],
      true,
      false,
      older,
      'before_overlap'
    );
    const edge = timelineSet.addTimeline();
    timelineSet.addEventsToTimeline(
      [new MatrixEvent(raw('$target', 6))],
      true,
      false,
      edge,
      'older'
    );

    await expect(paginateRoomHistory(mx, room, edge, true, 50, true)).resolves.toBe(false);

    expect(edge.getNeighbouringTimeline(Direction.Backward)).toBe(older);
    expect(older.getNeighbouringTimeline(Direction.Backward)).toBeNull();
    expect(older.getEvents().map((event) => event.getId())).toEqual(['$kept', '$overlap']);
    expect(older.getPaginationToken(Direction.Backward)).toBeNull();
    expect(older.getBackwardPaginationTokenForCache()).toBeUndefined();
    expect(live.getEvents().map((event) => event.getId())).toEqual(['$barrier']);
  });

  it('refuses to paginate forward from the live timeline in Classic', async () => {
    const { mx, room, edge, request } = setup([raw('$msg1', 1), raw('$reply', 2, inThread)]);
    edge.setPaginationToken('newer', Direction.Forward);

    await expect(paginateRoomHistory(mx, room, edge, false, 50, true)).resolves.toBe(false);

    expect(request).not.toHaveBeenCalled();
    expect(edge.getEvents()).toEqual([]);
    expect(getHistoryReplies([edge])).toEqual([]);
    expect(takePageThreadEvents(edge)).toEqual([]);
  });

  it('keeps no replies for the other views, and a redaction of an older event stays out quietly', async () => {
    const { mx, room, edge } = setup([
      {
        ...raw('$redaction', 4),
        type: 'm.room.redaction',
        redacts: '$gone',
        content: {},
      } as IRoomEvent,
      raw('$reply', 3, inThread),
      raw('$root', 2),
      raw('$gone', 1),
    ]);
    const warn = vi.spyOn(logger, 'warn');

    await paginateRoomHistory(mx, room, edge, true, 50, false);

    const warnings = warn.mock.calls.map((args) => args.join(' '));
    warn.mockRestore();
    expect(warnings.filter((text) => /cannot be added|does not belong/.test(text))).toEqual([]);
    expect(edge.getEvents().map((event) => event.getId())).toEqual(['$gone', '$root']);
    expect(getHistoryReplies([edge])).toEqual([]);
  });

  it('shows an edit that came with a newer page once its reply arrives', async () => {
    const { mx, room, edge, request } = setup([raw('$edit', 4, editOf('$reply')), raw('$b', 3)]);
    await paginateRoomHistory(mx, room, edge, true, 50, true);
    request.mockImplementation(async () => ({
      chunk: [raw('$reply', 2, inThread), raw('$root', 1)],
      start: 'oldest',
      end: undefined,
    }));

    await expect(paginateRoomHistory(mx, room, edge, true, 50, true)).resolves.toBe(false);

    const [reply] = getHistoryReplies([edge]) as [MatrixEvent];
    await vi.waitFor(() => expect(reply.replacingEvent()?.getId()).toBe('$edit'));
    expect(edge.getPaginationToken(Direction.Backward)).toBeNull();
  });
});

describe('takePageThreadEvents', () => {
  it('hands the cache each page thread events once, with a reaction that came before its reply', async () => {
    const { mx, room, edge, request } = setup([reactionTo('$reply'), raw('$b', 4)]);
    await paginateRoomHistory(mx, room, edge, true, 50, true);
    // The reaction's reply, and so its thread, is not known yet.
    expect(takePageThreadEvents(edge)).toEqual([]);

    request.mockImplementation(async () => ({
      chunk: [raw('$edit', 3, editOf('$reply')), raw('$reply', 2, inThread), raw('$root', 1)],
      start: 'oldest',
      end: undefined,
    }));
    await paginateRoomHistory(mx, room, edge, true, 50, true);

    const held = takePageThreadEvents(edge);
    expect(held.map((event) => [event.getId(), event.threadRootId])).toEqual([
      ['$edit', '$root'],
      ['$reply', '$root'],
      ['$reaction', '$root'],
    ]);
    expect(takePageThreadEvents(edge)).toEqual([]);
  });
});

describe('getShownHistoryReplies', () => {
  it('passes the kept replies through the filters of the room rows', async () => {
    const { mx, room, edge } = setup([
      raw('$reply', 3, inThread),
      raw('$root', 2),
      raw('$note', 1),
    ]);
    await paginateRoomHistory(mx, room, edge, true, 50, true);

    expect(getShownHistoryReplies(room, [edge], FILTERS).map((event) => event.getId())).toEqual([
      '$reply',
    ]);
    const ignored = { ...FILTERS, ignoredUsersSet: new Set(['@agent:example.org']) };
    expect(getShownHistoryReplies(room, [edge], ignored)).toEqual([]);
  });
});
