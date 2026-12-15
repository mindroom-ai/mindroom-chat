import 'fake-indexeddb/auto';
import { ClientEvent, MatrixEvent, Room, createClient, type IEvent } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deleteCacheStoreDb, openCacheStore, META_STORE } from '../cache/db';
import { createSyncEngine } from '../engine/syncEngine';
import { primeThreadLinks, recordThreadLinkHistory } from './threadLinkHistory';
import { threadLinkIndex } from './threadLinkIndex';

const roomId = '!room:example.org';
const userId = '@alice:example.org';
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
const marker = (id: string, root: string, op: 'link' | 'unlink' = 'link') =>
  raw(id, markerType, {
    v: 1,
    op,
    id: pair,
    'm.relates_to': { rel_type: 'm.reference', event_id: root },
  });
const a = text(origin, 'A');
const b = text(destination, 'B');
const reply = text(target, 'Exact destination', destination);
const citation = text(cite, `Invented citation https://matrix.to/#/${roomId}/${target}`, origin);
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
  const index = threadLinkIndex(mx);
  const evidence = (threadId: string) => index.connections({ roomId, threadId })[0]?.evidence;
  const controller = new AbortController();
  cleanups.push(() => controller.abort());
  // Keep this test runnable on the initial tip (where prime ignores the cache session).
  const prime: (client: typeof mx, joinedRoom: Room, id: string, signal: AbortSignal, session: string) => void = primeThreadLinks;
  return { mx, room, sessionId, sync, evidence, stop, controller, open: () => prime(mx, room, destination, controller.signal, sessionId) };
}

async function readMetadata(sessionId: string): Promise<string> {
  const db = (await openCacheStore(sessionId))!;
  return new Promise((resolve, reject) => {
    const request = db.transaction(META_STORE).objectStore(META_STORE).getAll();
    request.onsuccess = () => resolve(JSON.stringify(request.result));
    request.onerror = () => reject(request.error);
  });
}

function cold({ updated = false, candidate = [a, b, reply, citation, halfA, halfB] } = {}) {
  const next = start();
  // New SDK store: only the destination thread and its local relation page are naturally read.
  next.sync(b, reply, ordinary);
  const pointRead = vi.spyOn(next.mx, 'fetchRoomEvent').mockImplementation(async (room, id) => {
    const item = candidate.find((event) => event.event_id === id && event.room_id === room);
    if (!item) throw new Error('Not in test history');
    return item;
  });
  const relations = vi.spyOn(next.mx, 'fetchRelations').mockImplementation(async (room, id, rel) => {
    if (room !== roomId) throw new Error('Wrong room');
    if (rel === 'm.replace' && [cite, origin].includes(id)) {
      return { chunk: updated && id === cite ? [edit] : [] };
    }
    if (rel === 'm.reference' && id === origin) return { chunk: updated ? [tombstone, halfA] : [halfA] };
    if (rel === 'm.reference' && id === destination) return { chunk: [halfB] };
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

const expected = [
  { kind: 'manual' },
  { kind: 'reference', here: target, there: cite, outgoing: false },
];

describe('previously observed links on a cold destination', () => {
  it('rediscovers the same-room manual pair and the exact incoming citation outside the new SDK window', async () => {
    const session = await observeWarm();
    const next = cold();
    next.open();
    await vi.waitFor(() => expect(next.evidence(destination)).toMatchObject(expected));
    expect(next.pointRead.mock.calls.map(([, id]) => id)).not.toContain(ordinary.event_id);
    const stored = await readMetadata(session);
    expect(stored).not.toContain(pair);
    expect(stored).not.toContain('Invented citation');
    expect(stored).not.toContain(ordinary.event_id);
  });

  it('does not republish history superseded by an unseen citation edit or remote-side unlink', async () => {
    await observeWarm();
    const next = cold({ updated: true });
    const seen: unknown[] = [];
    cleanups.push(threadLinkIndex(next.mx).subscribe(() => seen.push(next.evidence(destination))));
    next.open();
    await vi.waitFor(() => {
      expect(next.relations).toHaveBeenCalledWith(roomId, origin, 'm.reference', expect.anything(), expect.anything());
      expect(next.relations).toHaveBeenCalledWith(roomId, cite, 'm.replace', expect.anything(), expect.anything());
      expect(threadLinkIndex(next.mx).event(roomId, cite)?.getId()).toBe(cite);
    });
    expect(seen.filter(Boolean)).toEqual([]);
    expect(next.evidence(destination)).toBeUndefined();
  });

  it('does not hunt for a counterpart when the old session only ever saw the local half', async () => {
    const warm = start();
    warm.sync(a, b, halfB);
    expect(warm.evidence(destination)).toBeUndefined();
    await readMetadata(warm.sessionId);
    warm.stop();
    const next = cold();
    next.open();
    await vi.waitFor(() => expect(next.relations).toHaveBeenCalledTimes(1));
    expect(next.pointRead).not.toHaveBeenCalled();
    expect(next.evidence(destination)).toBeUndefined();
  });
});
