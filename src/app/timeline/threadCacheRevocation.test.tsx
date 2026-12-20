import 'fake-indexeddb/auto';
import { memo, useLayoutEffect, useMemo, useRef } from 'react';
import { act, create } from 'react-test-renderer';
import {
  ClientEvent,
  EventStatus,
  EventType,
  type IEvent,
  MatrixEvent,
  RelationType,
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
import { insertCachedRoomTimeline } from '../event-store/sdk/roomTimelineSdk';
import {
  getThreadOpenSeedSnapshot,
  saveThreadOpenSeedSnapshot,
} from '../event-store/cache/threadOpenSeedCache';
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
      event_id: '$create',
      type: EventType.RoomCreate,
      state_key: '',
      sender: alice,
      content: { creator: alice, room_version: '10' },
    }),
    new MatrixEvent({
      room_id: roomId,
      event_id: '$join',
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

  const mount = async (target: string | null = eventId) => {
    const commits: string[][] = [];
    let reconciliation: ReturnType<typeof scheduleReconcile> | undefined;
    let current!: ReturnType<typeof useThreadTimelineState>;
    let detached: MatrixEvent | undefined;
    const Row = memo(({ event }: { event: MatrixEvent }) => (
      <span>{event.getContent<{ body?: string }>().body}</span>
    ));
    const View = () => {
      const session = useThreadSession({ roomId, threadId, eventId: target ?? undefined });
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
            (reconciliation = scheduleReconcile({
              ...args,
              mx,
              sessionId,
              scheduler: engine.scheduler,
            })),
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
      const { threadEvents } = current;
      useLayoutEffect(() => {
        commits.push(threadEvents.map((event) => event.getContent<{ body?: string }>().body ?? ''));
      }, [threadEvents]);
      return (
        <>
          {current.threadEvents.map((event) => (
            <Row key={event.getId()} event={event} />
          ))}
        </>
      );
    };
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(<View />);
    });
    let mounted = true;
    const unmount = async () => {
      if (!mounted) return;
      mounted = false;
      await act(async () => renderer.unmount());
    };
    onTestFinished(unmount);
    return {
      commits,
      reconciliation: () => reconciliation,
      unmount,
      bodies: () => renderer.root.findAllByType('span').map((node) => node.children.join('')),
      detached: () => detached,
      append: (event: MatrixEvent) => current.setSupplementalThreadEvents(threadId, [event]),
      appendCached: (events: MatrixEvent[], liveSeedEvents?: MatrixEvent[]) =>
        current.setSupplementalThreadEvents(
          threadId,
          events,
          repository.captureCacheStoreWriteLease(sessionId, roomId),
          liveSeedEvents
        ),
      getEvents: () => current.getThreadRenderEvents(threadId),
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

const edit = (id: string, target: string, body: string, ts: number) =>
  new MatrixEvent({
    ...reply(id, ts).event,
    content: {
      msgtype: 'm.text',
      body: `* ${body}`,
      'm.new_content': { msgtype: 'm.text', body },
      'm.relates_to': { rel_type: RelationType.Replace, event_id: target },
    },
  });

const visibleRevisions = (bodies: string[]) =>
  bodies.filter((body) => body === 'live revision' || body === 'cached revision');

it('keeps the live identity from a leased batch with a richer same-ID cache variant', async () => {
  const { engine, mount } = await prepare();
  const view = await mount();
  await vi.waitFor(() => expect(view.bodies()).toContain(eventId));
  const live = reply('$shared', 20);
  const cached = reply('$shared', 20);
  live.makeReplaced(edit('$live-edit', '$shared', 'live revision', 21));
  cached.makeReplaced(edit('$cached-edit', '$shared', 'cached revision', 22));
  const shared = () => view.getEvents().filter((event) => event.getId() === '$shared');

  act(() => {
    view.appendCached([live, cached], [live]);
    expect(shared()).toHaveLength(1);
    expect(shared()[0]).toBe(cached);
  });
  expect(visibleRevisions(view.bodies())).toEqual(['cached revision']);

  await act(() => engine.offline.clear(roomId));
  expect(shared()).toHaveLength(1);
  expect(shared()[0]).toBe(live);
  expect(visibleRevisions(view.bodies())).toEqual(['live revision']);
});

it.each(['supplemental', 'SDK'] as const)(
  'revokes a standalone cached edit without changing its %s target',
  async (source) => {
    const { engine, mount, room } = await prepare();
    const view = await mount();
    await vi.waitFor(() => expect(view.bodies()).toContain(eventId));
    const live = reply('$live-only', 20);
    const liveEdit = edit('$live-edit', '$live-only', 'live revision', 21);
    const cachedEdit = edit('$cached-edit', '$live-only', 'cached revision', 22);
    live.makeReplaced(liveEdit);
    if (source === 'SDK') {
      const thread =
        room.getThread(threadId) ??
        room.createThread(threadId, room.findEventById(threadId), [], false, true);
      const set = thread.getUnfilteredTimelineSet();
      act(() => {
        set.addEventsToTimeline([live], true, false, set.getLiveTimeline(), null);
      });
    } else {
      act(() => view.append(live));
    }
    const targetRows = () => view.getEvents().filter((event) => event.getId() === '$live-only');
    expect(targetRows()).toHaveLength(1);
    expect(targetRows()[0]).toBe(live);

    act(() => {
      view.appendCached([cachedEdit]);
      expect(targetRows()).toHaveLength(1);
      expect(targetRows()[0]?.replacingEvent()).toBe(cachedEdit);
    });
    expect(visibleRevisions(view.bodies())).toEqual(['cached revision']);
    expect.soft(live.replacingEvent()?.getId()).toBe('$live-edit');

    const atRevocation = vi.fn(() => {
      expect(targetRows()).toHaveLength(1);
      expect(targetRows()[0]).toBe(live);
      expect(targetRows()[0]?.replacingEvent()).toBe(liveEdit);
    });
    const unsubscribe = repository.subscribeCacheStoreRevocation(engine.sessionId, atRevocation);
    try {
      await act(() => engine.offline.clear(roomId));
      expect(atRevocation).toHaveBeenCalledOnce();
      expect(visibleRevisions(view.bodies())).toEqual(['live revision']);
    } finally {
      unsubscribe();
    }
  }
);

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
    expect(placed.mock.calls.some(([event]) => (event as MatrixEvent).getId() === '$allowed')).toBe(
      false
    );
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

it.each([false, true])(
  'checks authority where a redaction occurs within the sync batch (modern: %s)',
  async (modern) => {
    const { mount, room, sync } = await prepare();
    const view = await mount();
    await vi.waitFor(() => expect(view.bodies()).toContain(eventId));
    const power = (id: string, level: number, previous: number) =>
      new MatrixEvent({
        room_id: roomId,
        event_id: id,
        type: EventType.RoomPowerLevels,
        state_key: '',
        sender: alice,
        content: { redact: 50, users: { [stranger]: level } },
        unsigned: { prev_content: { redact: 50, users: { [stranger]: previous } } },
      });
    const grant = power('$grant', 100, 0);
    const revoke = power('$revoke', 0, 100);
    await act(() =>
      sync(
        [
          redaction('$too-early', '$cache-1', stranger, modern),
          grant,
          redaction('$in-time', eventId, stranger, modern),
          revoke,
        ],
        { stateAfter: [revoke] }
      )
    );
    expect(view.bodies()).toContain('$cache-1');
    expect(view.bodies()).not.toContain(eventId);
    expect(room.findEventById(eventId)).toBeUndefined();
  }
);

it('does not adjudicate cached room replay against mounted thread rows', async () => {
  const { mount, mx, room, sync } = await prepare();
  const view = await mount();
  await vi.waitFor(() => expect(view.bodies()).toContain(eventId));
  const cached = redaction('$cached-redaction', eventId, alice, true);
  await act(async () => {
    await insertCachedRoomTimeline({ mx, room, events: [cached] });
  });
  expect(cached.getAssociatedId()).toBeUndefined();
  expect(cached.getWireContent().redacts).toBe(eventId);
  expect(view.bodies()).toContain(eventId);

  const live = redaction('$live-redaction', eventId, alice, true);
  await act(() => sync([live]));
  expect(live.getAssociatedId()).toBe(eventId);
  expect(view.bodies()).not.toContain(eventId);
});

it('does not replay an unadjudicated content-only redaction on opening cached history', async () => {
  const { mount, sync, engine } = await prepare();
  const unadjudicated = redaction('$unadjudicated', eventId, stranger, true);
  await sync([unadjudicated]);
  expect(unadjudicated.getWireContent().redacts).toBe(eventId);
  expect(unadjudicated.getAssociatedId()).toBeUndefined();
  engine.stop(); // Drain live writes before opening a cache view (no redaction target was mounted).
  const view = await mount();
  await vi.waitFor(() => expect(view.bodies()).toContain(eventId));
});

it('retains replies actually fetched by opening reconciliation without an SDK thread', async () => {
  const { engine, mount, mx, room } = await prepare();
  const getThread = vi.spyOn(room, 'getThread').mockReturnValue(null);
  onTestFinished(() => getThread.mockRestore());
  const response = deferred<{ chunk: IEvent[] }>();
  const fetch = vi
    .spyOn(mx, 'fetchRelations')
    .mockImplementation((_room, _event, relation) =>
      relation === null ? response.promise : Promise.reject(new Error('offline bootstrap'))
    );
  onTestFinished(() => fetch.mockRestore());
  const view = await mount();
  await vi.waitFor(() => expect(fetch.mock.calls.some((args) => args[2] === null)).toBe(true));
  await act(async () => {
    response.resolve({ chunk: [reply('$reconciled', 25).event as IEvent] });
  });
  await vi.waitFor(() => expect(view.bodies()).toContain('$reconciled'));
  expect(room.getThread(threadId)).toBeFalsy();
  await act(() => engine.offline.clear(roomId));
  expect(view.bodies()).toContain('$reconciled');
  expect(view.bodies()).not.toContain(eventId);
});

it.each([false, true])(
  'never commits plaintext from the memory seed on offline remount (rewrite: %s)',
  async (rewrite) => {
    const { mount, room, sync } = await prepare();
    const view = await mount();
    await vi.waitFor(() => expect(view.bodies()).toContain(eventId));
    const seed = getThreadOpenSeedSnapshot(room, threadId);
    expect(seed.find((event) => event.getId() === eventId)?.isRedacted()).toBe(false);
    await act(() => sync([redaction('$allowed', eventId, alice, true)]));
    expect(view.bodies()).not.toContain(eventId);
    await view.unmount();
    if (rewrite)
      saveThreadOpenSeedSnapshot(
        room,
        threadId,
        seed.map((event) => reply(event.getId()!, event.getTs()))
      );

    const held = deferred<undefined>();
    const read = vi.spyOn(repository, 'loadThreadCachedSnapshot').mockReturnValueOnce(held.promise);
    onTestFinished(() => {
      held.resolve(undefined);
      read.mockRestore();
    });
    const reopened = await mount(null);
    await vi.waitFor(() => expect(reopened.bodies()).toContain('$cache-1'));
    expect(read).toHaveBeenCalled();
    expect(reopened.commits.flat()).not.toContain(eventId);
    expect(reopened.bodies()).not.toContain(eventId);
  }
);

it('retains only fetched confirmations on a no-op reconcile without an SDK model', async () => {
  const { engine, mount, mx, room } = await prepare();
  const getThread = vi.spyOn(room, 'getThread').mockReturnValue(null);
  onTestFinished(() => getThread.mockRestore());
  const response = deferred<{ chunk: IEvent[] }>();
  const fetch = vi
    .spyOn(mx, 'fetchRelations')
    .mockImplementation((_room, _event, relation) =>
      relation === null ? response.promise : Promise.resolve({ chunk: [] })
    );
  onTestFinished(() => fetch.mockRestore());
  const view = await mount();
  await vi.waitFor(() => expect(view.bodies()).toContain(eventId));
  await vi.waitFor(() => expect(view.reconciliation()).toBeDefined());
  const previousRows = view.bodies();
  const previousCommits = view.commits.length;
  await act(async () => {
    response.resolve({ chunk: [reply(eventId, 2).event as IEvent] });
    expect(await view.reconciliation()).toMatchObject({ repaired: false, fetchedCount: 1 });
  });
  expect(view.bodies()).toEqual(previousRows);
  expect(view.commits).toHaveLength(previousCommits);
  expect(room.getThread(threadId)).toBeFalsy();
  await act(() => engine.offline.clear(roomId));
  expect(view.bodies()).toContain(eventId);
  expect(view.bodies()).not.toContain('$cache-1');
});
