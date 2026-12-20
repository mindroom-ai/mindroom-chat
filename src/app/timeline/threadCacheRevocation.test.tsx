import 'fake-indexeddb/auto';
import { useLayoutEffect, useMemo, useRef } from 'react';
import { act, create } from 'react-test-renderer';
import {
  ClientEvent,
  EventStatus,
  EventType,
  MatrixEvent,
  RoomEvent,
  SyncState,
} from 'matrix-js-sdk';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  deleteCacheStoreDb,
  loadLatestCachedThreadEvents,
  saveThreadEventsToCache,
} from '../event-store/cache/db';
import * as repository from '../event-store/cache/eventRepository';
import { getThreadOpenSeedSnapshot } from '../event-store/cache/threadOpenSeedCache';
import { createSyncEngine, scheduleReconcile } from '../event-store/engine';
import { deferred } from '../threads/open/test-utils/deferred';
import type { ThreadOpenRuntime } from '../threads/open/threadSessionTypes';
import { useThreadGapRecovery } from '../threads/open/useThreadGapRecovery';
import { useThreadSession } from '../threads/open/useThreadSession';
import { useRoomLiveRenderController } from './roomLiveRenderController';
import { old1, reply, roomId, setup } from './test-utils/matrixSdkContextTimelineFixture';
import { useThreadTimelineState } from './useThreadTimelineState';

const threadId = '$old1';
const eventId = '$cache-0';
const alice = '@alice:example.org';
const stranger = '@stranger:elsewhere.org';
const redaction = (id: string, target: string, sender = alice, modern = false) =>
  new MatrixEvent({
    room_id: roomId,
    event_id: id,
    sender,
    type: EventType.RoomRedaction,
    ...(modern ? {} : { redacts: target }),
    content: { redacts: target },
    origin_server_ts: 100,
  });

const prepare = async () => {
  const { mx, room, sync } = await setup([old1()]);
  const restore = [
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true),
    vi.spyOn(mx.http, 'authedRequest').mockRejectedValue(new Error('offline fixture')),
  ];
  const engine = createSyncEngine({
    mx,
    connection: {
      getSnapshot: () => ({ connected: false, unmetered: false }),
      subscribe: () => () => {},
    },
    getPrefetchConfig: () => ({ scope: 'current-room-only' }),
  });
  const { sessionId } = engine;
  onTestFinished(async () => {
    restore.forEach((mock) => mock.mockRestore());
    engine.stop();
    await deleteCacheStoreDb(sessionId);
  });
  const history = Array.from({ length: 16 }, (_, i) => reply(`$cache-${i}`, i + 2));
  await saveThreadEventsToCache(
    sessionId,
    roomId,
    threadId,
    history.map((e) => e.event)
  );
  room.currentState.setStateEvents([
    new MatrixEvent({
      room_id: roomId,
      type: EventType.RoomMember,
      state_key: stranger,
      sender: stranger,
      content: { membership: 'join' },
    }),
    new MatrixEvent({
      room_id: roomId,
      type: EventType.RoomPowerLevels,
      state_key: '',
      sender: alice,
      content: { redact: 50, users_default: 0 },
    }),
  ]);
  engine.start();
  mx.emit(ClientEvent.Sync, SyncState.Syncing, null, {});

  const mount = async () => {
    let current!: ReturnType<typeof useThreadTimelineState>;
    let detached: MatrixEvent | undefined;
    const View = () => {
      const session = useThreadSession({ roomId, threadId, eventId });
      detached = session.snapshot.open.detachedTarget;
      current = useThreadTimelineState({
        room,
        engine,
        threadId,
        threadInitialCacheHydrated: session.snapshot.open.initialCacheHydrated,
        threadInitialSdkLoaded: session.snapshot.open.sdkReady,
        timelineRevision: session.snapshot.timelineRevision,
        detachedTarget: detached,
      });
      const currentRef = useRef(current);
      currentRef.current = current;
      const runtime = useMemo<ThreadOpenRuntime>(
        () => ({
          mx,
          room,
          sessionId,
          beginCacheWrite: () => engine.persist.forRoom(room).persistThreadEventCache,
          reconcile: (args) =>
            scheduleReconcile({ ...args, mx, sessionId, scheduler: engine.scheduler }),
          render: {
            append: (...args) => currentRef.current.setSupplementalThreadEvents(...args),
            reset: (id) => currentRef.current.resetThreadRenderState(id),
            getEvents: (id) => currentRef.current.getThreadRenderEvents(id),
          },
        }),
        []
      );
      useLayoutEffect(() => session.commands.startOpen(runtime), [session.commands, runtime]);
      useThreadGapRecovery({ engine, room, threadId, append: runtime.render.append });
      useRoomLiveRenderController({
        mx,
        room,
        threadId,
        atBottomRef: { current: false },
        atLiveEndRef: { current: false },
        hideActivity: true,
        hideMembershipEvents: false,
        hideNickAvatarEvents: false,
        ignoredUsersSet: new Set(),
        markLiveExpansionCandidate: () => {},
        onStoreThreadSummary: () => {},
        scrollRef: { current: null },
        scrollToBottomRef: { current: { count: 0, smooth: false } },
        setTimeline: () => {},
        setSupplementalThreadEvents: runtime.render.append,
        notifyThreadEventsChanged: session.commands.notifyEventsChanged,
        threadEventIndexMapRef: current.ownThreadEventIndexMapRef,
        showHiddenEvents: false,
        timelineAtLiveEnd: false,
      });
      return (
        <>
          {current.threadEvents.map((event) => (
            <span key={event.getId()}>{event.getContent<{ body?: string }>().body}</span>
          ))}
        </>
      );
    };
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<View />);
    });
    onTestFinished(async () => {
      await act(async () => renderer.unmount());
    });
    return {
      bodies: () => renderer.root.findAllByType('span').map((node) => node.children.join('')),
      detached: () => detached,
      append: (event: MatrixEvent) => current.setSupplementalThreadEvents(threadId, [event]),
    };
  };
  return { engine, mount, mx, room, sync };
};

it('revokes mounted cache rows only for the cleared room, keeping the SDK root and echo', async () => {
  const { engine, mount, room, sync } = await prepare();
  const view = await mount();
  await vi.waitFor(() => expect(view.bodies()).toContain(eventId));
  expect(view.bodies()).toHaveLength(17);
  expect(view.detached()).toBeUndefined();
  expect(room.findEventById(eventId)).toBeUndefined();
  const echo = reply('~pending', 20);
  echo.status = EventStatus.SENDING;
  act(() => {
    room.emit(RoomEvent.LocalEchoUpdated, echo, room, undefined, undefined);
  });
  await act(() => engine.offline.clear('!other:example.org'));
  expect(view.bodies()).toContain(eventId);

  act(() => view.append(reply('$network', 18)));
  await act(() => engine.offline.clear(roomId));
  expect(
    (await loadLatestCachedThreadEvents(engine.sessionId, roomId, threadId, 20)).events
  ).toEqual([]);
  expect(getThreadOpenSeedSnapshot(room, threadId)).toEqual([]);
  expect(view.bodies()).toEqual([threadId, '$network', '~pending']);

  await act(() => sync([reply('$fresh', 21)]));
  expect(view.bodies()).toContain('$fresh');
});

it('does not republish an opening cache read released after clear', async () => {
  const { engine, mount, room } = await prepare();
  const read = repository.loadThreadCachedSnapshot;
  const snapshotRead = deferred<void>();
  const release = deferred<void>();
  const delayed = vi
    .spyOn(repository, 'loadThreadCachedSnapshot')
    .mockImplementationOnce(async (options) => {
      const snapshot = await read(options);
      if (snapshot?.events.some((e) => e.getId() === eventId)) snapshotRead.resolve();
      await release.promise;
      return snapshot;
    });
  onTestFinished(() => {
    release.resolve();
    delayed.mockRestore();
  });
  const view = await mount();
  await snapshotRead.promise;
  await act(() => engine.offline.clear(roomId));
  await act(async () => {
    release.resolve();
    await delayed.mock.results[0]?.value;
  });
  expect(getThreadOpenSeedSnapshot(room, threadId)).toEqual([]);
  expect(view.bodies()).not.toContain(eventId);
});

it.each([false, true])(
  'handles remote redactions without hiding unauthorized targets or reviving stale copies (modern: %s)',
  async (modern) => {
    const { engine, mount, mx, room, sync } = await prepare();
    const view = await mount();
    await vi.waitFor(() => expect(view.bodies()).toContain(eventId));
    const received = vi.fn<(event: MatrixEvent) => void>();
    const placed = vi.fn();
    mx.on(ClientEvent.Event, received);
    room.on(RoomEvent.Timeline, placed);
    room.on(RoomEvent.Redaction, placed);
    await act(() =>
      sync([
        redaction('$denied', '$cache-1', stranger, modern),
        redaction('$allowed', eventId, alice, modern),
      ])
    );
    expect(received.mock.calls.map(([event]) => event.getId())).toEqual(['$denied', '$allowed']);
    if (!modern) expect(placed).not.toHaveBeenCalled();
    expect(room.findEventById(eventId)).toBeUndefined();
    expect(view.bodies()).toContain('$cache-1');
    expect(view.bodies()).not.toContain(eventId);
    act(() => view.append(reply(eventId, 2)));
    expect(view.bodies()).not.toContain(eventId);
    expect(view.bodies().filter(Boolean)).toHaveLength(16);
    await act(() => engine.offline.clear(roomId));
    act(() => view.append(reply(eventId, 2)));
    expect(view.bodies()).not.toContain(eventId);
  }
);
