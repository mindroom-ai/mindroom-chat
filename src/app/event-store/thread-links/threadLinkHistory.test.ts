import 'fake-indexeddb/auto';
import {
  ClientEvent,
  MatrixEvent,
  Room,
  RoomEvent,
  RoomStateEvent,
  createClient,
  type IEvent,
} from 'matrix-js-sdk';
import { DecryptionError } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  clearRoomCachedContent,
  deleteCacheStoreDb,
  loadCachedRoomEvent,
  openCacheStore,
  saveRoomEventsToCache,
  saveThreadEventsToCache,
  META_STORE,
  type CachedMetaRecord,
} from '../cache/db';
import {
  createPreferLiveEventMapper,
  loadThreadCachedPaginationSnapshot,
  rememberThreadLinkPointers,
} from '../cache/eventRepository';
import { createSyncEngine } from '../engine/syncEngine';
import { insertCachedRoomTimeline, prependCachedRoomTimeline } from '../sdk/roomTimelineSdk';
import { loadRoomStandaloneRoots } from '../threads/roomStandaloneRoots';
import { keepSyncedEdits } from '../../matrix/client/syncedEdits';
import { markUncheckedLinkEvent } from '../../matrix/editEvent';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import { STREAM_STATUS_KEY } from '../../matrix/protocol/aiRun';
import { getAppliedEdit, installEventContentGuard } from '../../matrix/protocol/untrustedContent';
import { deferred } from '../../threads/open/test-utils/deferred';
import { buildRoomTimelineReplyDraft } from '../../timeline/roomTimelineReplyDraft';
import {
  createThreadLinkHistoryReader,
  primeThreadLinks,
  recordThreadLinkHistory,
} from './threadLinkHistory';
import { threadLinkIndex } from './threadLinkIndex';

installEventContentGuard();

const roomId = '!room:example.org';
const userId = '@alice:example.org';
const markerSender = '@carol:example.org';
const origin = '$a';
const destination = '$b';
const cite = '$citation';
const target = '$target';
const pair = 'a'.repeat(64);
const markerType = 'io.mindroom.thread.link';
const raw = (event_id: string, type: string, content: Record<string, unknown>): IEvent =>
  ({ room_id: roomId, sender: userId, event_id, origin_server_ts: 1, type, content }) as IEvent;
const text = (id: string, body: string, root?: string) =>
  raw(id, 'm.room.message', {
    msgtype: 'm.text',
    body,
    ...(root ? { 'm.relates_to': { rel_type: 'm.thread', event_id: root } } : {}),
  });
const marker = (id: string, root: string, op: 'link' | 'unlink' = 'link') => ({
  ...raw(id, markerType, {
    v: 1,
    op,
    id: pair,
    'm.relates_to': { rel_type: 'm.reference', event_id: root },
  }),
  sender: markerSender,
});
const a = text(origin, 'A');
const b = { ...text(destination, 'B'), sender: '@bob:example.org' };
const reply = text(target, 'Exact destination', destination);
const citationBody = `Invented citation https://matrix.to/#/${roomId}/${target}`;
const citation = text(cite, citationBody, origin);
const halfA = marker('$halfA', origin);
const halfB = marker('$halfB', destination);
const ordinary = text('$ordinary', 'Nothing linked');
const edit = raw('$newEdit', 'm.room.message', {
  msgtype: 'm.text',
  body: '* Citation removed',
  'm.relates_to': { rel_type: 'm.replace', event_id: cite },
  'm.new_content': { msgtype: 'm.text', body: 'Citation removed' },
});
const tombstone = marker('$unlink', origin, 'unlink');
const redaction = { ...raw('$redaction', 'm.room.redaction', {}), redacts: cite };
const encrypt = (event: IEvent): IEvent => ({
  ...event,
  type: 'm.room.encrypted',
  content: { ciphertext: 'opaque', 'm.relates_to': event.content['m.relates_to'] },
});
const enableEncryption = (room: Room) =>
  room.currentState.setStateEvents([
    new MatrixEvent({
      ...raw('$encryption', 'm.room.encryption', { algorithm: 'm.megolm.v1.aes-sha2' }),
      state_key: '',
    }),
  ]);
const decrypt = (event: MatrixEvent, clearEvent?: IEvent) =>
  event.attemptDecryption({
    decryptEvent: () => {
      if (!clearEvent) {
        throw new DecryptionError(
          DecryptionFailureCode.HISTORICAL_MESSAGE_NO_KEY_BACKUP,
          'No key yet'
        );
      }
      return Promise.resolve({ clearEvent });
    },
  } as never);

const sessions = new Set<string>();
const cleanups: Array<() => void> = [];
afterEach(async () => {
  cleanups.splice(0).forEach((stop) => stop());
  await Promise.all([...sessions].map(deleteCacheStoreDb));
  sessions.clear();
});

function start() {
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(roomId, mx, userId);
  mx.store.storeRoom(room);
  room.updateMyMembership('join');
  const engine = createSyncEngine({ mx });
  const { sessionId } = engine;
  sessions.add(sessionId);
  const stop = recordThreadLinkHistory(mx, engine);
  cleanups.push(stop);
  const sync = (...events: IEvent[]) => {
    for (const item of events) mx.emit(ClientEvent.Event, new MatrixEvent(item));
  };
  const blockMarkerSender = (blocked: boolean) => {
    const accountData = new MatrixEvent({
      type: 'm.ignored_user_list',
      content: { ignored_users: blocked ? { [markerSender]: {} } : {} },
    });
    mx.store.storeAccountDataEvents([accountData]);
    mx.emit(ClientEvent.AccountData, accountData, undefined);
  };
  const index = threadLinkIndex(mx);
  const evidence = (threadId: string) => index.connections({ roomId, threadId })[0]?.evidence;
  const controller = new AbortController();
  cleanups.push(() => controller.abort());
  return {
    mx,
    room,
    sessionId,
    sync,
    blockMarkerSender,
    evidence,
    stop,
    controller,
    open: (id = destination) => primeThreadLinks(mx, room, id, controller.signal, sessionId),
  };
}

async function readMetadata(sessionId: string): Promise<CachedMetaRecord[]> {
  const db = (await openCacheStore(sessionId))!;
  return new Promise((resolve, reject) => {
    const request = db.transaction(META_STORE).objectStore(META_STORE).getAll();
    request.onsuccess = () => resolve(request.result as CachedMetaRecord[]);
    request.onerror = () => reject(request.error);
  });
}

function cold({
  citations = [citation] as readonly IEvent[],
  edits = [] as readonly IEvent[],
  sourceMarkers = [halfA] as readonly IEvent[],
  targetMarkers = [halfB] as readonly IEvent[],
  citedReply = reply,
} = {}) {
  const next = start();
  // New SDK store: only the destination thread and its local relation page are naturally read.
  next.sync(b, reply, ordinary);
  const fetchRoomEvent = next.mx.fetchRoomEvent.bind(next.mx);
  const pointRead = vi.spyOn(next.mx, 'fetchRoomEvent').mockImplementation(fetchRoomEvent);
  vi.spyOn(next.mx.http, 'authedRequest').mockImplementation(async (_method, path) => {
    const item = [a, b, citedReply, ...citations].find(
      (event) =>
        path === `/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(event.event_id)}`
    );
    if (!item) throw new Error('Not in test history');
    return structuredClone(item);
  });
  const relations = vi
    .spyOn(next.mx, 'fetchRelations')
    .mockImplementation(async (room, id, rel) => {
      if (room !== roomId) throw new Error('Wrong room');
      if (rel === 'm.replace') {
        return { chunk: id === cite ? [...edits] : [] };
      }
      if (rel === 'm.reference' && id === origin) return { chunk: [...sourceMarkers] };
      if (rel === 'm.reference' && id === destination) return { chunk: [...targetMarkers] };
      if (rel === 'm.reference') return { chunk: [] };
      throw new Error('Not in test history');
    });
  return { ...next, pointRead, relations };
}

async function observeWarm() {
  const warm = start();
  warm.sync(a, b, reply, citation, halfA, halfB, ordinary);
  await vi.waitFor(() =>
    expect(warm.evidence(origin)).toMatchObject([{ kind: 'manual' }, { kind: 'reference' }])
  );
  expect(warm.evidence(destination)).toMatchObject([
    { kind: 'manual' },
    { kind: 'reference', here: target, there: cite, outgoing: false },
  ]);
  await readMetadata(warm.sessionId);
  warm.stop();
  return warm.sessionId;
}

const incomingReference = { kind: 'reference', here: target, there: cite, outgoing: false };
const expected = [{ kind: 'manual' }, incomingReference];
const rememberCitationPointers = (sessionId: string) =>
  rememberThreadLinkPointers(
    sessionId,
    roomId,
    { events: [cite, destination], manualRoots: [] },
    () => true
  );

function publishSdkHistory({ mx, room }: ReturnType<typeof start>, event: MatrixEvent) {
  const timelineSet = room.getUnfilteredTimelineSet();
  const timeline = timelineSet.getLiveTimeline();
  timelineSet.addEventsToTimeline([event], true, false, timeline);
  mx.emit(RoomEvent.Timeline, event, room, true, false, { timeline, liveEvent: false });
}

const readCachedEdits = ({ mx, room, sessionId }: ReturnType<typeof start>) =>
  loadThreadCachedPaginationSnapshot({
    sessionId,
    roomId,
    threadId: origin,
    earliestLoadedReply: new MatrixEvent({
      ...text('$laterReply', 'Later', origin),
      origin_server_ts: 10,
    }),
    heldEventIds: new Set([cite]),
    mapEvent: createPreferLiveEventMapper(room, mx.getEventMapper({ decrypt: false })),
    limit: 20,
  });

it('observes a failed bundled edit when the parent decrypts before the edit key arrives', async () => {
  const { mx, sync, evidence } = start();
  sync(a, b, reply);
  const parent = mx.getEventMapper({ decrypt: false })({
    ...encrypt(citation),
    unsigned: { 'm.relations': { 'm.replace': encrypt(edit) } },
  });
  const applied = getAppliedEdit(parent)!;
  await decrypt(applied);
  expect(applied.isDecryptionFailure()).toBe(true);
  expect(parent.replacingEvent()).toBeNull();
  mx.emit(ClientEvent.Event, parent);
  await decrypt(parent, citation);

  const index = threadLinkIndex(mx);
  index.flush();
  expect(evidence(destination)).toMatchObject([incomingReference]);

  await decrypt(applied, edit);
  expect(parent.getContent().body).toBe('Citation removed');
  index.flush();
  expect(evidence(destination)).toBeUndefined();
});

it.each(['bare', 'bundled edit'] as const)(
  'records a background SDK thread root from /event (%s) without reviving a stale citation',
  async (mode) => {
    const { mx, room, sync, evidence } = start();
    sync(b, reply);
    const root = text(origin, mode === 'bare' ? citationBody : 'Original root');
    const replacement = {
      ...edit,
      room_id: roomId,
      content: {
        ...edit.content,
        'm.relates_to': { rel_type: 'm.replace', event_id: origin },
        'm.new_content': { msgtype: 'm.text', body: citationBody },
      },
    };
    if (mode === 'bundled edit') root.unsigned = { 'm.relations': { 'm.replace': replacement } };
    const request = vi.spyOn(mx.http, 'authedRequest').mockResolvedValueOnce(root);
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const thread = room.createThread(origin, undefined, [], true, true);
    expect(request).not.toHaveBeenCalled();
    await room.addLiveEvents([new MatrixEvent(text('$recent', 'Recent reply', origin))], {
      addToState: false,
      fromCache: false,
    });
    await vi.waitFor(() => expect(thread.rootEvent?.getContent().body).toBe(citationBody));
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]?.[1]).toContain('/event/%24a');
    expect(threadLinkIndex(mx).root({ roomId, threadId: origin })).toBe(thread.rootEvent);
    expect(evidence(destination)).toEqual(
      mode === 'bare'
        ? undefined
        : [{ kind: 'reference', here: target, there: origin, outgoing: false }]
    );
  }
);

it('resolves a citation to a sticker root opened by a normal SDK thread reply', async () => {
  const { mx, room, evidence } = start();
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  mx.reEmitter.reEmit(room, [RoomEvent.Timeline]);
  const sticker = raw(origin, 'm.sticker', { body: 'Wave', url: 'mxc://example.org/wave' });
  await room.addLiveEvents([new MatrixEvent(sticker)], { addToState: false });
  const draft = buildRoomTimelineReplyDraft(room, origin, true);
  expect(draft?.threadRootId).toBe(origin);
  const sent = text('$stickerReply', 'Hello');
  sent.content['m.relates_to'] = draft?.draft.relation;
  await room.addLiveEvents([new MatrixEvent(sent)], { addToState: false, fromCache: false });
  expect(room.getThread(origin)?.rootEvent?.getType()).toBe(sticker.type);
  expect(threadLinkIndex(mx).locate(roomId, origin)).toEqual({
    roomId,
    threadId: origin,
    eventId: origin,
  });

  const citation = text(cite, `See https://matrix.to/#/${roomId}/${origin}`);
  await room.addLiveEvents([new MatrixEvent(citation)], { addToState: false });
  expect(evidence(origin)).toMatchObject([{ kind: 'reference', here: origin, there: cite }]);
});

it('withdraws a citation when a named room stops advertising the cited alias', () => {
  const { mx, sync } = start();
  const linked = new Room('!linked:example.org', mx, userId);
  linked.name = 'Named destination';
  linked.updateMyMembership('join');
  mx.store.storeRoom(linked);
  const alias = '#old:example.org';
  const advertise = (alt_aliases: string[]) => {
    const event = new MatrixEvent({
      ...raw(`$aliases-${alt_aliases.length}`, 'm.room.canonical_alias', { alt_aliases }),
      room_id: linked.roomId,
      state_key: '',
    });
    linked.currentState.setStateEvents([event]);
    mx.emit(RoomStateEvent.Events, event, linked.currentState, null);
  };
  advertise([alias]);
  sync(
    { ...b, room_id: linked.roomId },
    text(origin, `See https://matrix.to/#/${alias}/${destination}`)
  );
  const index = threadLinkIndex(mx);
  const source = { roomId, threadId: origin };
  index.flush();
  expect(index.connections(source)).toMatchObject([
    { other: { roomId: linked.roomId, threadId: destination }, evidence: [{ kind: 'reference' }] },
  ]);

  advertise([]);
  expect(linked.getAltAliases()).toEqual([]);
  index.flush();
  expect(index.connections(source)).toEqual([]);
});

describe('previously observed links on a cold destination', () => {
  it('observes decrypted manual links and citations without persisting discovery hints', async () => {
    const { mx, room, sessionId, evidence } = start();
    enableEncryption(room);
    expect(room.hasEncryptionStateEvent()).toBe(true);
    const mapEvent = mx.getEventMapper({ decrypt: false });
    await Promise.all(
      [a, b, reply, citation, halfA, halfB].map((clearEvent) => {
        const event = mapEvent(encrypt(clearEvent));
        mx.emit(ClientEvent.Event, event);
        return decrypt(event, clearEvent);
      })
    );
    threadLinkIndex(mx).flush();

    expect(evidence(destination)).toMatchObject(expected);
    expect((await readMetadata(sessionId)).some((row) => row.threadLinkPointers)).toBe(false);
  });

  it('does not write queued hints if encryption starts before the cache write', async () => {
    const { mx, room, sessionId, sync, evidence } = start();
    await openCacheStore(sessionId);
    sync(a, b, reply, citation, halfA, halfB);
    threadLinkIndex(mx).flush();
    expect(evidence(destination)).toMatchObject(expected);
    enableEncryption(room);

    expect((await readMetadata(sessionId)).some((row) => row.threadLinkPointers)).toBe(false);
  });

  it('rediscovers a citation added by an edit when sync restored only the original body', async () => {
    await observeWarm();
    const original = text(cite, 'No citation', origin);
    const next = cold({
      citations: [original],
      edits: [{ ...edit, content: { ...edit.content, 'm.new_content': citation.content } }],
    });
    publishSdkHistory(next, new MatrixEvent(original));
    next.open();
    await vi.waitFor(() => expect(next.evidence(destination)).toMatchObject(expected));
    expect(next.pointRead).toHaveBeenCalledWith(roomId, cite, expect.anything());
  });

  it('withdraws a citation whose restored anchor was redacted on the server', async () => {
    await observeWarm();
    const next = cold({
      citedReply: {
        ...reply,
        content: {},
        unsigned: { redacted_because: { ...redaction, redacts: target } },
      },
    });
    const sdkReply = new MatrixEvent(reply);
    publishSdkHistory(next, sdkReply);
    next.sync(a, citation, halfA, halfB);
    threadLinkIndex(next.mx).flush();
    expect(next.evidence(destination)).toMatchObject(expected);
    next.open();
    await vi.waitFor(() =>
      expect(next.evidence(destination)).toEqual([expect.objectContaining({ kind: 'manual' })])
    );
    expect(next.pointRead).toHaveBeenCalledWith(roomId, target, expect.anything());
    expect(sdkReply.isRedacted()).toBe(false);
  });

  it('rediscovers the same-room pair and exact incoming citation on older browsers', async () => {
    const original = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
    Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true });
    onTestFinished(() => {
      if (original) Object.defineProperty(AbortSignal, 'any', original);
      else Reflect.deleteProperty(AbortSignal, 'any');
    });
    const session = await observeWarm();
    const next = cold();
    next.open();
    await vi.waitFor(() => expect(next.evidence(destination)).toMatchObject(expected));
    expect(next.pointRead.mock.calls.map(([, id]) => id).sort()).toEqual(
      [origin, destination, cite, target].sort()
    );
    expect(next.relations).toHaveBeenCalledTimes(6);
    const stored = JSON.stringify(await readMetadata(session));
    expect(stored).not.toContain(pair);
    expect(stored).not.toContain('Invented citation');
    expect(stored).not.toContain(ordinary.event_id);
  });

  it.each(['live', 'replayed'] as const)(
    'hides Carol’s %s pair between Alice and Bob, but not Alice’s citation',
    async (arrival) => {
      if (arrival === 'replayed') await observeWarm();
      const next = cold();
      const checkBothEnds = (kinds: string[]) => {
        for (const root of [origin, destination]) {
          expect(next.evidence(root)?.map(({ kind }) => kind)).toEqual(kinds);
        }
      };
      if (arrival === 'replayed') {
        next.blockMarkerSender(true);
        next.open();
      } else {
        next.sync(a, citation, halfA, halfB);
        await vi.waitFor(() => checkBothEnds(['manual', 'reference']));
        next.blockMarkerSender(true);
      }
      await vi.waitFor(() => checkBothEnds(['reference']));
      next.blockMarkerSender(false);
      await vi.waitFor(() => checkBothEnds(['manual', 'reference']));
    }
  );

  it.each(['missed edit', 'stale bundle', 'missed redaction'] as const)(
    'validates a citation already in the SDK when replay fills its missing root (%s)',
    async (reason) => {
      await observeWarm();
      const original = reason === 'stale bundle' ? text(cite, 'No citation', origin) : citation;
      const next = cold({
        citations: [
          reason === 'missed redaction'
            ? { ...original, content: {}, unsigned: { redacted_because: redaction } }
            : original,
        ],
        edits: reason === 'missed edit' ? [edit] : [],
      });
      const sdkCopy = new MatrixEvent(
        reason === 'stale bundle'
          ? {
              ...original,
              unsigned: {
                'm.relations': {
                  'm.replace': {
                    ...edit,
                    content: { ...edit.content, 'm.new_content': citation.content },
                  },
                },
              },
            }
          : original
      );
      next.room.getUnfilteredTimelineSet().addLiveEvent(sdkCopy, { addToState: false });
      next.mx.emit(ClientEvent.Event, sdkCopy);
      const index = threadLinkIndex(next.mx);
      expect(index.event(roomId, cite)).toBe(sdkCopy);
      expect(next.evidence(destination)).toBeUndefined();
      const seen = new Set<string>();
      cleanups.push(
        index.subscribe(() => next.evidence(destination)?.forEach(({ kind }) => seen.add(kind)))
      );
      next.open();
      await vi.waitFor(() =>
        expect(next.evidence(destination)).toMatchObject([{ kind: 'manual' }])
      );
      expect(seen).toEqual(new Set(['manual']));
      expect(next.pointRead).toHaveBeenCalledWith(roomId, cite, expect.anything());
      // Freshness of the link index must not rewrite the SDK's copy.
      expect(sdkCopy.isRedacted()).toBe(false);
      if (reason === 'stale bundle') {
        expect(sdkCopy.getUnsigned()['m.relations']?.['m.replace']?.event_id).toBe(edit.event_id);
      }
    }
  );

  it('uses a bare point lookup as an exact reply anchor, not as proof of its old citation', async () => {
    const next = cold({ edits: [edit] });
    next.sync(a);
    const { mx, room, controller } = next;
    const { loadExact } = createThreadLinkHistoryReader(mx, room, controller.signal);
    await loadExact(cite);
    const index = threadLinkIndex(mx);
    index.flush();
    expect(index.locate(roomId, cite)).toEqual({ roomId, threadId: origin, eventId: cite });
    expect(next.pointRead).toHaveBeenCalledTimes(1);
    expect(next.relations).not.toHaveBeenCalled();
    expect(next.evidence(destination)).toBeUndefined();

    // The normal history path can still supply independent revisions of the same message.
    next.sync(citation);
    index.flush();
    expect(next.evidence(destination)).toMatchObject([incomingReference]);
    next.sync(edit);
    index.flush();
    expect(next.evidence(destination)).toBeUndefined();
    next.sync({
      ...edit,
      event_id: '$freshCitation',
      origin_server_ts: 3,
      content: { ...edit.content, 'm.new_content': citation.content },
    });
    index.flush();
    expect(next.evidence(destination)).toMatchObject([incomingReference]);
  });

  it('recovers a previously missing citation from normal sync after replay fails', async () => {
    await observeWarm();
    const next = cold();
    next.sync(a);
    next.pointRead.mockRejectedValue(new Error('Offline'));
    next.open();
    await vi.waitFor(() => {
      expect(next.pointRead).toHaveBeenCalledWith(roomId, cite, expect.anything());
      expect(next.evidence(destination)).toMatchObject([{ kind: 'manual' }]);
    });

    next.sync(citation);
    threadLinkIndex(next.mx).flush();
    expect(next.evidence(destination)).toMatchObject(expected);
    expect(next.evidence(origin)).toMatchObject([
      { kind: 'manual' },
      { kind: 'reference', here: cite, there: target, outgoing: true },
    ]);
  });

  it.each(['truncated', 'offline', 'abort'] as const)(
    'publishes trusted sync citations when an incomplete check ends (%s)',
    async (failure) => {
      await observeWarm();
      const next = cold();
      const point = deferred<IEvent>();
      const fetch = next.pointRead.getMockImplementation()!;
      next.pointRead.mockImplementation((...args) =>
        args[1] === cite ? point.promise : fetch(...args)
      );
      if (failure === 'truncated') {
        const relations = next.relations.getMockImplementation()!;
        next.relations.mockImplementation((...args) =>
          args[1] === cite && args[2] === 'm.replace'
            ? Promise.resolve({ chunk: [], next_batch: 'more' })
            : relations(...args)
        );
      }
      next.sync(citation);
      next.open();
      await vi.waitFor(() =>
        expect(next.pointRead).toHaveBeenCalledWith(roomId, cite, expect.anything())
      );
      // The source root has now arrived but the earlier unresolved citation is still being checked.
      await vi.waitFor(() =>
        expect(threadLinkIndex(next.mx).root({ roomId, threadId: origin })).toBeDefined()
      );
      expect(next.evidence(destination)?.some(({ kind }) => kind === 'reference')).not.toBe(true);
      if (failure === 'truncated') {
        // Another visit must not make the first visit's still-gated citation visible.
        next.open();
        await vi.waitFor(() =>
          expect(next.pointRead.mock.calls.filter(([, id]) => id === cite)).toHaveLength(2)
        );
        const index = threadLinkIndex(next.mx);
        index.refresh();
        index.flush();
        expect(next.evidence(destination)?.some(({ kind }) => kind === 'reference')).not.toBe(true);
      }
      if (failure === 'offline') point.reject(new Error('Offline'));
      else {
        if (failure === 'abort') next.controller.abort();
        point.resolve(citation);
      }
      await vi.waitFor(() =>
        expect(next.evidence(destination)).toEqual(
          expect.arrayContaining([expect.objectContaining(incomingReference)])
        )
      );
    }
  );

  it('does not restore a removed citation on an SDK reply after detached history is evicted', async () => {
    const next = cold({ edits: [edit] });
    const legacyEdit = {
      ...edit,
      event_id: '$legacyCitation',
      content: { ...edit.content, 'm.new_content': citation.content },
    };
    for (const event of [a, b, reply, citation]) {
      publishSdkHistory(next, new MatrixEvent(event));
    }
    next.sync(legacyEdit);
    await saveThreadEventsToCache(next.sessionId, roomId, origin, [legacyEdit]);
    await vi.waitFor(async () => {
      expect(next.evidence(destination)).toMatchObject([incomingReference]);
      expect(JSON.stringify(await readMetadata(next.sessionId))).toContain(cite);
    });
    next.open();
    await vi.waitFor(() => expect(next.evidence(destination)).toBeUndefined());
    const index = threadLinkIndex(next.mx);
    for (let i = 0; i < 1024; i += 1) next.sync(text(`$detached${i}`, 'Detached history'));
    const held = next.room.findEventById(cite);
    const refreshed = next.mx.getEventMapper()(await next.mx.fetchRoomEvent(roomId, cite));
    expect(refreshed).toBe(held);
    next.mx.emit(ClientEvent.Event, refreshed);

    const cached = await readCachedEdits(next);
    expect(cached.events.map((event) => event.getId())).toEqual([legacyEdit.event_id]);
    cached.events.forEach(index.record);
    index.flush();
    expect(next.evidence(destination)).toBeUndefined();
    next.sync({ ...legacyEdit, event_id: '$freshEdit', origin_server_ts: 2 });
    index.flush();
    expect(next.evidence(destination)).toMatchObject([incomingReference]);
  });

  it('does not preview an SDK cached edit disproved by a complete replay', async () => {
    const original = text(cite, citationBody);
    const next = cold({ citations: [original] });
    const { mx, room, sessionId, controller } = next;
    const held = mx.getEventMapper()(structuredClone(original));
    for (const event of [b, reply]) publishSdkHistory(next, new MatrixEvent(event));
    publishSdkHistory(next, held);
    await saveRoomEventsToCache(sessionId, roomId, [
      { ...original, unsigned: { 'm.relations': { 'm.replace': edit } } },
    ]);
    await loadRoomStandaloneRoots({ room, sessionId, signal: controller.signal });
    const index = threadLinkIndex(mx);
    index.flush();
    expect(held.getContent().body).toBe('Citation removed');
    expect(next.evidence(destination)).toBeUndefined();

    // The complete replacement page disproves the cached edit without rewriting the SDK row.
    await rememberCitationPointers(sessionId);
    next.open();
    await vi.waitFor(() => expect(next.evidence(destination)).toMatchObject([incomingReference]));
    expect(held.getContent().body).toBe('Citation removed');
    expect(index.currentContent(roomId, held).body).toBe(citationBody);
    for (let i = 0; i < 1024; i += 1) next.sync(text(`$detached${i}`, 'Detached history'));

    expect(index.locate(roomId, target)?.threadId).toBe(destination);
    const refreshed = mx.getEventMapper()(await mx.fetchRoomEvent(roomId, cite));
    expect(refreshed).toBe(held);
    mx.emit(ClientEvent.Event, refreshed);
    index.flush();
    expect(next.evidence(destination)).toMatchObject([incomingReference]);
    expect(held.getContent().body).toBe('Citation removed');
    expect(index.currentContent(roomId, held).body).toBe(citationBody);

    // A later verified edit can still display via a matching SDK copy after eviction.
    const fresh = { ...edit, event_id: '$laterEdit', origin_server_ts: 3 };
    next.sync(fresh);
    const applied = new MatrixEvent(structuredClone(fresh));
    held.makeReplaced(applied);
    expect(index.displayRevision(roomId, held)?.shown).toBe(applied);
    for (let i = 0; i < 1024; i += 1) next.sync(text(`$otherDetached${i}`, 'Detached history'));
    expect(index.event(roomId, fresh.event_id)).toBeUndefined();
    expect(index.displayRevision(roomId, held)?.shown).toBe(applied);
  });

  it('keeps a new sync edit when the earlier replacement check completes', async () => {
    await observeWarm();
    const next = cold({ edits: [edit] });
    const page = deferred<Awaited<ReturnType<typeof next.mx.fetchRelations>>>();
    const fetch = next.relations.getMockImplementation()!;
    next.relations.mockImplementation((room, id, relation, ...options) =>
      id === cite && relation === 'm.replace' ? page.promise : fetch(room, id, relation, ...options)
    );
    const index = threadLinkIndex(next.mx);
    next.sync(a, citation);
    next.open();
    await vi.waitFor(() =>
      expect(next.relations).toHaveBeenCalledWith(
        roomId,
        cite,
        'm.replace',
        expect.anything(),
        expect.anything()
      )
    );
    next.sync({
      ...edit,
      event_id: '$newerCitation',
      origin_server_ts: 2,
      content: { ...edit.content, 'm.new_content': citation.content },
    });
    page.resolve({ chunk: [edit] });
    await vi.waitFor(() => expect(index.event(roomId, edit.event_id)).toBeDefined());
    expect(next.evidence(destination)).toMatchObject(expected);
    expect(index.displayRevision(roomId, index.event(roomId, cite)!)?.shown?.getId()).toBe(
      '$newerCitation'
    );
  });

  it.each(['clear', 'encrypted'] as const)(
    'does not revive a redacted %s edit from a later cache-only thread page',
    async (encoding) => {
      const original = text(cite, 'No citation', origin);
      const legacyEdit = {
        ...edit,
        origin_server_ts: 2,
        content: { ...edit.content, 'm.new_content': citation.content },
      };
      const warm = start();
      warm.sync(a, b, reply, original, legacyEdit, halfA, halfB);
      await vi.waitFor(() => expect(warm.evidence(destination)).toMatchObject(expected));
      // The cache missed a server redaction. Its edit is absent from the checked relations page.
      await saveThreadEventsToCache(warm.sessionId, roomId, origin, [
        encoding === 'encrypted' ? encrypt(legacyEdit) : legacyEdit,
      ]);
      warm.stop();

      const next = cold({ citations: [original] });
      const index = threadLinkIndex(next.mx);
      next.open();
      await vi.waitFor(() => {
        expect(index.event(roomId, cite)?.getOriginalContent().body).toBe('No citation');
        expect(next.evidence(destination)).toMatchObject([{ kind: 'manual' }]);
      });
      expect(next.relations).toHaveBeenCalledWith(
        roomId,
        cite,
        'm.replace',
        expect.anything(),
        expect.anything()
      );
      const cached = await readCachedEdits(next);
      expect(cached.status).toBe('cache-hit');
      expect(cached.events.map((event) => event.getId())).toEqual([legacyEdit.event_id]);
      cached.events.forEach(index.record);
      if (encoding === 'encrypted') await decrypt(cached.events[0]!, legacyEdit);
      index.flush();
      expect(next.evidence(destination)).toMatchObject([{ kind: 'manual' }]);

      const fresh = { ...legacyEdit, event_id: '$newLiveCitation', origin_server_ts: 4 };
      if (encoding === 'encrypted') {
        const sdkEdit = next.mx.getEventMapper({ decrypt: false })(encrypt(fresh));
        next.mx.emit(ClientEvent.Event, sdkEdit);
        index.flush();
        expect(next.evidence(destination)).toMatchObject([{ kind: 'manual' }]);
        await decrypt(sdkEdit, fresh);
      } else next.sync(fresh);
      index.flush();
      expect(next.evidence(destination)).toMatchObject(expected);
    }
  );

  it.each(['sync', 'SDK history', 'SDK bundle'] as const)(
    'keeps a citation from %s when the reply has more edits than one replay page',
    async (source) => {
      await observeWarm();
      const original = text(cite, 'Streaming…', origin);
      const revisions = Array.from({ length: 24 }, (_, i) => ({
        ...edit,
        event_id: `$stream-${i}`,
        origin_server_ts: i + 2,
        content: {
          ...edit.content,
          [STREAM_STATUS_KEY]: i === 23 ? 'completed' : 'streaming',
          'm.new_content': i === 23 ? citation.content : { msgtype: 'm.text', body: `Chunk ${i}` },
        },
      }));
      const next = cold({ citations: [original] });
      cleanups.push(keepSyncedEdits(next.mx));
      const finalEdit = revisions.at(-1)!;
      const sdkCopy = new MatrixEvent(
        source === 'SDK bundle'
          ? { ...original, unsigned: { 'm.relations': { 'm.replace': finalEdit } } }
          : original
      );
      if (source !== 'SDK bundle') sdkCopy.makeReplaced(new MatrixEvent(finalEdit));
      publishSdkHistory(next, sdkCopy);
      next.sync(a, halfA, halfB);
      if (source === 'sync') next.sync(...revisions);
      const fallback = next.relations.getMockImplementation()!;
      next.relations.mockImplementation((room, id, relation, ...options) =>
        id === cite && relation === 'm.replace'
          ? // Backward pagination is not a guarantee of global origin_server_ts order.
            Promise.resolve({ chunk: revisions.slice(0, 16).reverse(), next_batch: 'more' })
          : fallback(room, id, relation, ...options)
      );
      const index = threadLinkIndex(next.mx);
      index.flush();
      expect(next.evidence(destination)).toMatchObject(expected);
      const duringVisit: unknown[] = [];
      cleanups.push(index.subscribe(() => duringVisit.push(next.evidence(destination))));
      next.open();
      await vi.waitFor(() => {
        expect(next.relations).toHaveBeenCalledWith(
          roomId,
          cite,
          'm.replace',
          expect.anything(),
          expect.anything()
        );
      });
      expect(next.evidence(destination)).toMatchObject(expected);
      expect(next.evidence(origin)).toMatchObject([
        { kind: 'manual' },
        { kind: 'reference', here: cite, there: target, outgoing: true },
      ]);
      duringVisit.forEach((evidence) => expect(evidence).toMatchObject(expected));
    }
  );

  it.each(['insert', 'prepend', 'overlay', 'saved sync'] as const)(
    'keeps only SDK-owned citation evidence through rejected replay (%s)',
    async (source) => {
      const original = text(cite, 'No citation');
      const stale = { ...edit, content: { ...edit.content, 'm.new_content': citation.content } };
      const warm = start();
      warm.sync(b, reply, original, stale);
      await vi.waitFor(async () => {
        expect(warm.evidence(destination)).toMatchObject([{ kind: 'reference', there: cite }]);
        expect(JSON.stringify(await readMetadata(warm.sessionId))).toContain(cite);
      });
      warm.stop();

      const next = cold({ citations: [original] });
      const { mx, room } = next;
      mx.reEmitter.reEmit(room, [RoomEvent.Timeline, RoomEvent.TimelineReset]);
      const bundled = structuredClone({
        ...original,
        unsigned: { 'm.relations': { 'm.replace': stale } },
      });
      const sourceMessage = new MatrixEvent(structuredClone(original));
      const timeline = room.getLiveTimeline();
      const readCached = async (id: string) => {
        const raw = await loadCachedRoomEvent(next.sessionId, roomId, id);
        if (!raw) throw new Error(`Missing cached event ${id}`);
        return raw;
      };
      if (source !== 'saved sync') {
        await saveRoomEventsToCache(
          next.sessionId,
          roomId,
          source === 'insert' ? [original, stale] : [bundled]
        );
      }
      if (source === 'insert') {
        await insertCachedRoomTimeline({
          mx,
          room,
          events: [
            new MatrixEvent(await readCached(cite)),
            new MatrixEvent(await readCached(stale.event_id)),
          ],
        });
      } else if (source === 'prepend') {
        await prependCachedRoomTimeline({
          mx,
          room,
          events: [new MatrixEvent(await readCached(cite))],
          firstTimeline: timeline,
          beforeToken: undefined,
          showThreadRepliesInRoom: false,
        });
      } else if (source === 'overlay') {
        await room.addLiveEvents([sourceMessage], { addToState: false });
        expect(createPreferLiveEventMapper(room, mx.getEventMapper())(await readCached(cite))).toBe(
          sourceMessage
        );
        room.emit(RoomEvent.TimelineReset, room, timeline.getTimelineSet(), false);
      } else {
        await room.addLiveEvents([mx.getEventMapper()(bundled)], {
          fromCache: true,
          addToState: false,
        });
      }
      const held = room.findEventById(cite);
      expect(held?.replacingEvent()?.getId()).toBe(stale.event_id);
      const index = threadLinkIndex(mx);
      index.flush();
      if (source === 'saved sync') {
        expect(next.evidence(destination)).toMatchObject([{ kind: 'reference', there: cite }]);
      } else expect(next.evidence(destination)).toBeUndefined();

      const read = next.pointRead.getMockImplementation()!;
      next.pointRead.mockImplementation((...args) =>
        args[1] === cite ? Promise.reject(new Error('Offline')) : read(...args)
      );
      next.open();
      await vi.waitFor(() =>
        expect(next.pointRead).toHaveBeenCalledWith(roomId, cite, expect.anything())
      );
      if (source === 'saved sync') {
        expect(next.evidence(destination)).toMatchObject([{ kind: 'reference', there: cite }]);
      } else {
        expect(next.evidence(destination)).toBeUndefined();
        room.emit(RoomEvent.TimelineReset, room, timeline.getTimelineSet(), false);
        index.flush();
        expect(next.evidence(destination)).toBeUndefined();
      }
      expect(held?.replacingEvent()?.getId()).toBe(stale.event_id);

      if (source === 'insert') {
        next.pointRead.mockImplementation(read);
        next.open();
        await vi.waitFor(() => expect(index.event(roomId, cite)).not.toBe(held));
        expect(next.evidence(destination)).toBeUndefined();

        // A later server bundle can still apply to the same SDK model.
        const fresh = { ...stale, event_id: '$fresh', origin_server_ts: 2 };
        const updated = mx.getEventMapper()({
          ...original,
          unsigned: { 'm.relations': { 'm.replace': fresh } },
        });
        expect(updated).toBe(held);
        mx.emit(ClientEvent.Event, updated);
        index.flush();
        expect(next.evidence(destination)).toMatchObject([{ kind: 'reference', there: cite }]);
        expect(index.displayRevision(roomId, updated)?.shown?.getId()).toBe(fresh.event_id);
      }
    }
  );

  it.each(['cleartext', 'late key'] as const)(
    'withdraws an unverified saved-sync citation when Compact hydrates its visible edit (%s)',
    async (encoding) => {
      const original = text(cite, citationBody);
      const next = cold({ citations: [original], edits: [edit] });
      const { mx, room, sessionId, controller } = next;
      mx.reEmitter.reEmit(room, [RoomEvent.Timeline]);
      const saved = mx.getEventMapper()(structuredClone(original));
      await room.addLiveEvents([saved], { fromCache: true, addToState: false });
      expect(room.findEventById(cite)).toBe(saved);
      await vi.waitFor(async () => {
        expect(next.evidence(destination)).toMatchObject([incomingReference]);
        expect(JSON.stringify(await readMetadata(sessionId))).toContain(cite);
      });

      let locked: MatrixEvent | undefined;
      if (encoding === 'late key') {
        vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation((event) => {
          locked = event;
          return decrypt(event);
        });
      }
      const cachedEdit = encoding === 'late key' ? encrypt(edit) : edit;
      await saveRoomEventsToCache(sessionId, roomId, [
        { ...original, unsigned: { 'm.relations': { 'm.replace': cachedEdit } } },
      ]);
      await loadRoomStandaloneRoots({ room, sessionId, signal: controller.signal });
      expect(room.findEventById(cite)).toBe(saved);
      if (encoding === 'late key') {
        expect(locked).toBe(getAppliedEdit(saved));
        expect(locked?.isDecryptionFailure()).toBe(true);
        await decrypt(locked!, edit);
      }
      const shownEdit = getEditedEvent(cite, saved, room.getUnfilteredTimelineSet());
      expect(getLatestMessageContent(saved, shownEdit).body).toBe('Citation removed');
      threadLinkIndex(mx).flush();
      expect(next.evidence(destination)).toBeUndefined();

      next.pointRead.mockRejectedValue(new Error('Offline'));
      next.open();
      await vi.waitFor(() =>
        expect(next.pointRead).toHaveBeenCalledWith(roomId, cite, expect.anything())
      );
      expect(next.evidence(destination)).toBeUndefined();
    }
  );

  it('retries a missing hinted source after Compact hydrates its cached anchor offline', async () => {
    const original = text(cite, citationBody);
    const next = cold({ citations: [original] });
    const { mx, room, sessionId, controller } = next;
    await rememberCitationPointers(sessionId);
    const fetchOnline = next.pointRead.getMockImplementation()!;
    next.pointRead.mockRejectedValue(new Error('Offline'));
    next.open();
    await vi.waitFor(() =>
      expect(next.pointRead).toHaveBeenCalledWith(roomId, cite, expect.anything())
    );

    await saveRoomEventsToCache(sessionId, roomId, [original]);
    await loadRoomStandaloneRoots({ room, sessionId, signal: controller.signal });
    const index = threadLinkIndex(mx);
    index.flush();
    expect(index.root({ roomId, threadId: cite })).toBe(room.getKnownEvent(cite));
    expect(index.root({ roomId, threadId: cite })).toBeDefined();
    expect(next.evidence(destination)).toBeUndefined();

    next.pointRead.mockClear().mockImplementation(fetchOnline);
    next.open();
    await vi.waitFor(() => expect(next.evidence(destination)).toMatchObject([incomingReference]));
    expect(next.pointRead.mock.calls.map(([, id]) => id)).toEqual([cite, destination]);
  });

  it.each([false, true])(
    'keeps the verified body when Compact registers a cached root (citation: %s)',
    async (confirmed) => {
      const original = text(
        cite,
        confirmed ? `See https://matrix.to/#/${roomId}/${target}` : 'No citation'
      );
      const next = cold({ citations: [original] });
      const { mx, room, sessionId, controller } = next;
      await rememberCitationPointers(sessionId);
      next.open();
      const index = threadLinkIndex(mx);
      await vi.waitFor(() => {
        expect(index.event(roomId, cite)?.getOriginalContent().body).toBe(original.content.body);
      });
      expect(room.getKnownEvent(cite)).toBeUndefined();
      const verified = index.event(roomId, cite);
      const expectVerifiedEvidence = () => {
        if (confirmed) expect(next.evidence(destination)).toMatchObject([incomingReference]);
        else expect(next.evidence(destination)).toBeUndefined();
      };
      expectVerifiedEvidence();

      await saveRoomEventsToCache(sessionId, roomId, [
        {
          ...original,
          unsigned: {
            'm.relations': {
              'm.replace': {
                ...edit,
                content: {
                  ...edit.content,
                  'm.new_content': { ...original.content, body: citation.content.body },
                },
              },
            },
          },
        },
      ]);
      await loadRoomStandaloneRoots({ room, sessionId, signal: controller.signal });

      expect(room.getKnownEvent(cite)?.replacingEvent()?.getId()).toBe(edit.event_id);
      index.flush();
      expect(index.event(roomId, cite)).toBe(verified);
      expectVerifiedEvidence();

      // The matching SDK body can outlive the checked detached copy.
      for (const raw of [b, reply]) publishSdkHistory(next, new MatrixEvent(raw));
      for (let i = 0; i < 1024; i += 1) next.sync(text(`$detached${i}`, 'Detached history'));
      const owned = room.getKnownEvent(cite)!;
      mx.emit(ClientEvent.Event, owned);
      expect(index.event(roomId, cite)).toBe(owned);
      index.flush();
      expectVerifiedEvidence();
    }
  );

  it('keeps a published SDK citation through a failed check and stale cache pagination', async () => {
    const session = await observeWarm();
    const c = text('$otherDestination', 'C');
    await saveThreadEventsToCache(session, roomId, origin, [
      {
        ...edit,
        event_id: '$staleRedirect',
        origin_server_ts: 2,
        content: {
          ...edit.content,
          'm.new_content': {
            msgtype: 'm.text',
            body: `https://matrix.to/#/${roomId}/${c.event_id}`,
          },
        },
      },
    ]);
    const next = cold({ edits: [edit] });
    publishSdkHistory(next, new MatrixEvent(citation));
    next.sync(a, c, halfA, halfB);
    await vi.waitFor(() => expect(next.evidence(destination)).toMatchObject(expected));

    const fallback = next.pointRead.getMockImplementation()!;
    next.pointRead.mockImplementation((room, id, options) =>
      id === cite ? Promise.reject(new Error('Offline')) : fallback(room, id, options)
    );
    next.open();
    await vi.waitFor(() =>
      expect(next.pointRead).toHaveBeenCalledWith(roomId, cite, expect.anything())
    );
    expect(next.evidence(destination)).toMatchObject(expected);
    expect(next.evidence(origin)).toMatchObject([
      { kind: 'manual' },
      { kind: 'reference', here: cite, there: target, outgoing: true },
    ]);

    const cached = await readCachedEdits(next);
    expect(cached.events.map((event) => event.getId())).toEqual(['$staleRedirect']);
    const index = threadLinkIndex(next.mx);
    cached.events.forEach(index.record);
    index.flush();
    expect(next.evidence(destination)).toMatchObject(expected);
    expect(next.evidence(c.event_id)).toBeUndefined();

    // A server bundle for the held reply is a real edit even if its key arrives later.
    const bundle = {
      ...edit,
      event_id: '$serverBundle',
      origin_server_ts: 3,
      content: {
        ...edit.content,
        'm.new_content': { msgtype: 'm.text', body: `https://matrix.to/#/${roomId}/${c.event_id}` },
      },
    };
    const sdkCopy = next.mx.getEventMapper({ decrypt: false })({
      ...citation,
      unsigned: { 'm.relations': { 'm.replace': encrypt(bundle) } },
    });
    next.mx.emit(ClientEvent.Event, sdkCopy);
    index.flush();
    expect(next.evidence(destination)).toMatchObject(expected);
    await decrypt(sdkCopy.replacingEvent()!, bundle);
    index.flush();
    expect(next.evidence(c.event_id)).toMatchObject([{ kind: 'reference', there: cite }]);

    next.pointRead.mockImplementation(fallback);
    next.open();
    await vi.waitFor(() => {
      expect(next.evidence(destination)).toMatchObject([{ kind: 'manual' }]);
      expect(next.evidence(origin)).toMatchObject([{ kind: 'manual' }]);
    });
  });

  it('accepts a fresh sync edit after an aborted replay without reviving unchecked cache edits', async () => {
    await observeWarm();
    const original = text(cite, 'No citation', origin);
    const stale = {
      ...edit,
      origin_server_ts: 3,
      content: {
        ...edit.content,
        'm.new_content': {
          ...citation.content,
          body: `https://matrix.to/#/${roomId}/${b.event_id}`,
        },
      },
    };
    const next = cold({ citations: [original] });
    const index = threadLinkIndex(next.mx);
    next.sync(a, halfA, halfB);
    // Chat history provides a readable anchor, not a citation that could predate a redaction.
    index.record(new MatrixEvent(markUncheckedLinkEvent(structuredClone(original))));
    const cachedEdit = () => new MatrixEvent(markUncheckedLinkEvent(structuredClone(stale)));
    index.record(cachedEdit());
    index.flush();
    expect(next.evidence(destination)).toMatchObject([{ kind: 'manual' }]);

    const fallback = next.pointRead.getMockImplementation()!;
    next.pointRead.mockImplementation((room, id, options) =>
      id === cite
        ? new Promise((_resolve, reject) => {
            options?.abortSignal?.addEventListener('abort', () => reject(new Error('Aborted')), {
              once: true,
            });
          })
        : fallback(room, id, options)
    );
    next.open();
    await vi.waitFor(() => {
      expect(next.pointRead).toHaveBeenCalledWith(roomId, cite, expect.anything());
      expect(next.evidence(destination)).toMatchObject([{ kind: 'manual' }]);
    });
    next.controller.abort();
    index.record(cachedEdit());
    index.flush();
    expect(next.evidence(destination)).toMatchObject([{ kind: 'manual' }]);

    next.sync({
      ...edit,
      event_id: '$liveCitation',
      origin_server_ts: 2,
      content: { ...edit.content, 'm.new_content': citation.content },
    });
    index.flush();
    expect(next.evidence(destination)).toMatchObject(expected);
  });

  it('skips counterpart relation reads on a hinted visit with no local manual half', async () => {
    await observeWarm();
    const next = cold({ targetMarkers: [] });
    next.open();
    await vi.waitFor(() => expect(next.evidence(destination)).toMatchObject([incomingReference]));
    expect(
      next.relations.mock.calls.filter(([, , rel]) => rel === 'm.reference').map(([, id]) => id)
    ).toEqual([destination]);
    expect(next.pointRead.mock.calls.map(([, id]) => id).sort()).toEqual(
      [origin, destination, cite, target].sort()
    );
  });

  it.each([
    ['edit and unlink', { edits: [edit], sourceMarkers: [tombstone, halfA] }, undefined],
    ['edit only', { edits: [edit] }, [{ kind: 'manual' }]],
    [
      'redacted citation',
      { citations: [{ ...citation, content: {}, unsigned: { redacted_because: redaction } }] },
      [{ kind: 'manual' }],
    ],
    ['unlink only', { sourceMarkers: [tombstone, halfA] }, [incomingReference]],
  ] as const)(
    'does not briefly republish superseded evidence (%s)',
    async (_reason, changes, surviving) => {
      await observeWarm();
      const next = cold(changes);
      const seen: Array<ReturnType<typeof next.evidence>> = [];
      cleanups.push(
        threadLinkIndex(next.mx).subscribe(() => seen.push(next.evidence(destination)))
      );
      next.open();
      await vi.waitFor(() => {
        expect(next.relations).toHaveBeenCalledWith(
          roomId,
          origin,
          'm.reference',
          expect.anything(),
          expect.anything()
        );
        if ('edits' in changes) {
          expect(next.relations).toHaveBeenCalledWith(
            roomId,
            cite,
            'm.replace',
            expect.anything(),
            expect.anything()
          );
          expect(threadLinkIndex(next.mx).event(roomId, cite)?.getId()).toBe(cite);
        }
        if (surviving) expect(next.evidence(destination)).toMatchObject(surviving);
        else expect(next.evidence(destination)).toBeUndefined();
      });
      const kinds = [...new Set(seen.flatMap((entries) => entries?.map(({ kind }) => kind) ?? []))];
      expect(kinds).toEqual(surviving?.map((item) => item?.kind) ?? []);
    }
  );

  it.each([false, true])(
    'waits for a citation-removing encrypted edit without hiding manual evidence (indexed: %s)',
    async (indexed) => {
      const session = await observeWarm();
      const before = (await readMetadata(session)).find((row) => row.threadLinkPointers);
      expect(before?.threadLinkPointers).toEqual({
        events: expect.arrayContaining([origin, destination, cite, target]),
        manualRoots: expect.arrayContaining([origin, destination]),
      });
      const next = cold({ edits: [encrypt(edit)] });
      if (indexed) next.sync(citation);
      enableEncryption(next.room);
      let locked: MatrixEvent | undefined;
      vi.spyOn(next.mx, 'decryptEventIfNeeded').mockImplementation((event) => {
        locked = event;
        return decrypt(event);
      });
      next.open();
      await vi.waitFor(() => {
        expect(locked?.isDecryptionFailure()).toBe(true);
        expect(next.evidence(destination)).toMatchObject([{ kind: 'manual' }]);
      });
      await decrypt(locked!, edit);
      const index = threadLinkIndex(next.mx);
      await vi.waitFor(() =>
        expect(index.currentContent(roomId, index.event(roomId, cite)!).body).toBe(
          'Citation removed'
        )
      );
      expect(next.evidence(destination)?.map(({ kind }) => kind)).toEqual(['manual']);
      expect((await readMetadata(session)).find((row) => row.threadLinkPointers)).toEqual(before);
    }
  );

  it.each(['abort', 'leave', 'clear'] as const)(
    'discards in-flight historical reads on %s',
    async (cause) => {
      const session = await observeWarm();
      const next = cold();
      const { promise: pending, resolve: deliver } = deferred<IEvent>();
      const fallback = next.pointRead.getMockImplementation()!;
      next.pointRead.mockImplementation((room, id, opts) =>
        id === origin ? pending : fallback(room, id, opts)
      );
      next.open();
      await vi.waitFor(() =>
        expect(next.pointRead).toHaveBeenCalledWith(roomId, origin, expect.anything())
      );
      if (cause === 'abort') next.controller.abort();
      if (cause === 'clear') await clearRoomCachedContent(session, roomId);
      if (cause !== 'leave') {
        const read = next.pointRead.mock.calls.find(([, id]) => id === origin);
        expect(read?.[2]?.abortSignal?.aborted).toBe(true);
      }
      if (cause === 'leave') {
        next.room.updateMyMembership('leave');
        next.mx.emit(RoomEvent.MyMembership, next.room, 'leave', 'join');
        next.room.updateMyMembership('join');
        next.mx.emit(RoomEvent.MyMembership, next.room, 'join', 'leave');
        await vi.waitFor(async () =>
          expect(JSON.stringify(await readMetadata(session))).not.toContain(cite)
        );
      }
      deliver(a);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(next.evidence(destination)).toBeUndefined();
      if (cause !== 'abort') {
        next.stop();
        const resumed = cold();
        resumed.open();
        await readMetadata(session);
        expect(resumed.relations).toHaveBeenCalledTimes(1);
        expect(resumed.pointRead).not.toHaveBeenCalled();
      }
    }
  );

  it('recovers a complete manual pair despite a failed unrelated hinted root', async () => {
    const warm = start();
    const extra = (id: string, root: string) => {
      const half = marker(id, root);
      return { ...half, content: { ...half.content, id: 'b'.repeat(64) } };
    };
    warm.sync(
      a,
      b,
      halfA,
      halfB,
      text('$c', 'C'),
      text('$d', 'D'),
      extra('$mc', '$c'),
      extra('$md', '$d')
    );
    await vi.waitFor(async () => {
      expect(
        (await readMetadata(warm.sessionId)).find((row) => row.threadLinkPointers)
          ?.threadLinkPointers?.manualRoots
      ).toHaveLength(4);
    });
    warm.stop();

    const next = cold();
    const fallback = next.relations.getMockImplementation()!;
    next.relations.mockImplementation((room, id, ...args) =>
      id === '$c' ? Promise.reject(new Error('Not found')) : fallback(room, id, ...args)
    );
    next.open();
    await vi.waitFor(() => expect(next.evidence(destination)).toMatchObject([{ kind: 'manual' }]));
  });

  it('only publishes a local manual half after a complete page', async () => {
    const next = cold();
    next.sync(a, halfA);
    const other = next.relations.getMockImplementation()!;
    const localPage = deferred<Awaited<ReturnType<typeof next.mx.fetchRelations>>>();
    next.relations.mockImplementation((room, id, rel, ...options) =>
      id === destination && rel === 'm.reference'
        ? localPage.promise
        : other(room, id, rel, ...options)
    );
    next.open();
    localPage.resolve({ chunk: [halfB], next_batch: 'possibly-an-unlink' });
    await readMetadata(next.sessionId);
    expect(next.evidence(destination)).toBeUndefined();

    next.relations.mockImplementation(other);
    next.open();
    await vi.waitFor(() => expect(next.evidence(destination)).toMatchObject([{ kind: 'manual' }]));
  });

  it.each([true, false])(
    'waits for late keys before publishing local link evidence (key reveals unlink: %s)',
    async (isUnlink) => {
      const unlink = marker('$late', destination, 'unlink');
      const later = isUnlink
        ? unlink
        : { ...unlink, content: { ...unlink.content, id: 'b'.repeat(64) } };
      const next = cold({ targetMarkers: [encrypt(halfB), encrypt(later)] });
      vi.spyOn(next.room, 'hasEncryptionStateEvent').mockReturnValue(true);
      next.sync(a, halfA);
      let locked: MatrixEvent | undefined;
      vi.spyOn(next.mx, 'decryptEventIfNeeded').mockImplementation((event) => {
        if (event.getId() === halfB.event_id) return decrypt(event, halfB);
        locked = event;
        return decrypt(event);
      });
      primeThreadLinks(next.mx, next.room, destination, next.controller.signal);
      await vi.waitFor(() => expect(locked?.isDecryptionFailure()).toBe(true));
      expect(next.evidence(destination)).toBeUndefined();
      await decrypt(locked!, later);
      threadLinkIndex(next.mx).flush();
      if (isUnlink) expect(next.evidence(destination)).toBeUndefined();
      else expect(next.evidence(destination)).toMatchObject([{ kind: 'manual' }]);
    }
  );

  it('makes only the normal local relation read on repeated unrelated opens with full hints', async () => {
    const warm = start();
    const c = text('$c', 'C');
    const d = text('$d', 'D');
    const pair2 = (id: string, root: string) => {
      const item = marker(id, root);
      return { ...item, content: { ...item.content, id: 'b'.repeat(64) } };
    };
    warm.sync(
      a,
      b,
      c,
      d,
      halfA,
      halfB,
      pair2('$halfC', '$c'),
      pair2('$halfD', '$d'),
      ...Array.from({ length: 24 }, (_unused, i) =>
        text(`$reference${i}`, `https://matrix.to/#/${roomId}/${destination}`, origin)
      )
    );
    await vi.waitFor(async () => {
      const pointers = (await readMetadata(warm.sessionId)).find(
        (row) => row.threadLinkPointers
      )?.threadLinkPointers;
      expect(pointers?.events).toHaveLength(16);
      expect(pointers?.manualRoots).toHaveLength(4);
    });
    warm.stop();
    const next = cold();
    for (const id of ['$unrelatedOne', '$unrelatedTwo', '$unrelatedOne']) {
      next.open(id);
      // Drain an IndexedDB transaction behind this visit's metadata read before measuring.
      // eslint-disable-next-line no-await-in-loop
      await readMetadata(warm.sessionId);
    }
    expect(next.pointRead).not.toHaveBeenCalled();
    expect(next.relations.mock.calls.map(([, id, rel]) => [id, rel])).toEqual([
      ['$unrelatedOne', 'm.reference'],
      ['$unrelatedTwo', 'm.reference'],
      ['$unrelatedOne', 'm.reference'],
    ]);
  });

  it('does not hunt for a counterpart when the old session only ever saw the local half', async () => {
    const warm = start();
    warm.sync(a, b, halfB);
    expect(warm.evidence(destination)).toBeUndefined();
    await readMetadata(warm.sessionId);
    warm.stop();
    const next = cold();
    next.open();
    await readMetadata(warm.sessionId);
    expect(next.relations).toHaveBeenCalledTimes(1);
    expect(next.pointRead).not.toHaveBeenCalled();
    expect(next.evidence(destination)).toBeUndefined();
  });
});
