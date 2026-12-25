// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { webcrypto } from 'node:crypto';
import { ClientEvent, createClient, KnownMembership, MatrixEvent, Room } from 'matrix-js-sdk';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { captureRecallObservation } from '../event-store/cache/db/cacheStoreRecallAccess';
import { persistRoomChunkWithPreferLive } from '../event-store/cache/eventRepository';
import { readExactRecallEvidence } from '../event-store/cache/recallRepository';
import { createSyncEngine } from '../event-store/engine/syncEngine';
import { getSyncedEdit, keepSyncedEdits } from '../matrix/client/syncedEdits';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { RecallFeature, useRecallRuntime, type RecallRuntime } from './RecallFeature';
import { RecallIndex } from './recallIndex';
import { setRecallSettings } from './recallSettings';
import type { RecallWorkInput } from './recall.worker';

// jsdom does not run workers. Use the real keyword index in process.
vi.mock('./recallWorkerClient', () => ({
  createRecallWorker: () => {
    const index = new RecallIndex();
    return {
      stop: () => undefined,
      send: async (work: RecallWorkInput) => {
        if (work.action === 'search') return { ranks: index.search(work.query, work.titlesOnly) };
        if (work.action !== 'update') return undefined;
        work.removes.forEach((key) => index.remove(key));
        return {
          admitted: work.puts
            .filter(({ key, parts }) => index.put(key, parts))
            .map(({ key }) => key),
        };
      },
    };
  },
}));

it('does not revive an unopened reply’s redacted synced edit after Find anything is turned off and on', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  const userId = '@reader:example.test';
  const roomId = '!unopened:example.test';
  const mx = createClient({ baseUrl: 'https://gap.example.test', userId });
  const room = new Room(roomId, mx, userId);
  mx.store.storeRoom(room);
  room.updateMyMembership(KnownMembership.Join);
  room.currentState.setStateEvents([
    new MatrixEvent({
      event_id: '$join',
      room_id: roomId,
      origin_server_ts: 1,
      sender: userId,
      state_key: userId,
      type: 'm.room.member',
      content: { membership: 'join' },
    }),
  ]);
  const engine = createSyncEngine({
    mx,
    getPrefetchConfig: () => ({ scope: 'current-room-only' }),
  });
  const { sessionId } = engine;
  const stopSyncedEdits = keepSyncedEdits(mx);
  engine.start();
  const threadId = '$root';
  const message = (id: string, body: string, ts: number) => ({
    event_id: id,
    room_id: roomId,
    sender: '@writer:example.test',
    origin_server_ts: ts,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body },
  });
  const reply = (id: string, body: string) => ({
    ...message(id, body, 3),
    content: {
      msgtype: 'm.text',
      body,
      'm.relates_to': { rel_type: 'm.thread', event_id: threadId },
    },
  });
  const edit = (id: string, target: string, body: string) => ({
    ...message(id, `* ${body}`, 4),
    content: {
      'm.relates_to': { rel_type: 'm.replace', event_id: target },
      'm.new_content': { msgtype: 'm.text', body },
    },
  });
  const gone = edit('$gone', '$reply', 'Redacted narwhal');
  const kept = edit('$kept', '$other', 'Ordinary puffin edit');
  const persist = async (chunk: Parameters<typeof persistRoomChunkWithPreferLive>[0]['chunk']) => {
    const observed = await captureRecallObservation(sessionId, mx, room);
    return persistRoomChunkWithPreferLive({
      mx,
      sessionId,
      room,
      chunk,
      recallObservation: observed.forEvents(chunk),
    });
  };
  let runtime: RecallRuntime | undefined;
  function ObserveRuntime() {
    runtime = useRecallRuntime(mx).runtime;
    return null;
  }
  const view = createRoot(document.createElement('div'));
  const settle = async () =>
    act(async () => {
      await vi.waitFor(() => expect(runtime?.history.coverage().warming).toBe(false));
    });
  const hits = async (query: string) =>
    (await runtime?.history.worker.send({ action: 'search', query, titlesOnly: false }))?.ranks;
  try {
    await persist([
      message(threadId, 'A thread about birds', 2),
      reply('$reply', 'Surviving walrus revision'),
      reply('$other', 'Original gull revision'),
    ]);
    await act(async () => {
      setRecallSettings(sessionId, { mode: 'keywords' });
      view.render(
        <MatrixClientProvider value={mx}>
          <RecallFeature />
          <ObserveRuntime />
        </MatrixClientProvider>
      );
    });
    // Deliver the same two SDK notifications as fresh sync, without opening a thread or placing a reply.
    await act(async () => {
      mx.emit(ClientEvent.SyncTimeline, room, [gone, kept]);
      for (const wire of [gone, kept]) mx.emit(ClientEvent.Event, new MatrixEvent(wire));
      const { generation } = await captureRecallObservation(sessionId, mx, room);
      await vi.waitFor(async () => {
        const proof = await readExactRecallEvidence(
          sessionId,
          roomId,
          [gone.event_id],
          generation ?? undefined
        );
        expect(proof?.admitted).toEqual(new Set([gone.event_id]));
      });
    });
    await settle();
    expect(await hits('narwhal')).toHaveLength(1);
    expect(await hits('puffin')).toHaveLength(1);
    expect(room.getThread(threadId)).toBeNull();
    const before = runtime;

    // Gap recovery commits the redaction without sending it through the SDK’s live timeline.
    await act(async () => {
      await persist([
        {
          ...message('$redaction', '', 5),
          type: 'm.room.redaction',
          redacts: gone.event_id,
          content: { redacts: gone.event_id },
        },
      ]);
    });
    expect(getSyncedEdit('$reply', mx)?.getId()).toBe(gone.event_id);
    expect((await readExactRecallEvidence(sessionId, roomId, [gone.event_id]))?.redacted).toEqual(
      new Set([gone.event_id])
    );

    await act(async () => setRecallSettings(sessionId, { mode: 'off' }));
    expect(runtime).toBeUndefined();
    await act(async () => setRecallSettings(sessionId, { mode: 'keywords' }));
    await settle();
    expect(runtime).not.toBe(before);
    expect(await hits('narwhal')).toEqual([]);
    expect(await hits('walrus')).toHaveLength(1);
    expect(await hits('puffin')).toHaveLength(1);
  } finally {
    await act(async () => view.unmount());
    setRecallSettings(sessionId, { mode: 'off' });
    engine.stop();
    stopSyncedEdits();
    vi.unstubAllGlobals();
  }
});
