import 'fake-indexeddb/auto';
import { memo, useLayoutEffect, useMemo, useRef } from 'react';
import { act, create } from 'react-test-renderer';
import {
  ClientEvent,
  EventStatus,
  EventType,
  type IEvent,
  MatrixError,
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
import { getEditedEvent, getLatestMessageContent } from '../matrix/room';
import { getReplyTiming } from '../messages/replyTiming';
import { deferred } from '../threads/open/test-utils/deferred';
import type { ThreadOpenRuntime } from '../threads/open/threadSessionTypes';
import { useThreadGapRecovery } from '../threads/open/useThreadGapRecovery';
import { useThreadSession } from '../threads/open/useThreadSession';
import { getSendStateEvent } from './pluginMessageGroups';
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

  const mount = async (
    target: string | null = eventId,
    deferWork = false,
    initialId = threadId
  ) => {
    const commits: string[][] = [];
    let reconciliation: ReturnType<typeof scheduleReconcile> | undefined;
    let current!: ReturnType<typeof useThreadTimelineState>;
    let detached: MatrixEvent | undefined;
    const Row = memo(({ event }: { event: MatrixEvent }) => (
      <span>{event.getContent<{ body?: string }>().body}</span>
    ));
    const View = ({ threadId }: { threadId: string }) => {
      const session = useThreadSession({ roomId, threadId, eventId: target ?? undefined });
      detached = session.snapshot.open.detachedTarget;
      current = useThreadTimelineState({
        room,
        engine,
        threadId,
        threadInitialCacheHydrated: session.snapshot.open.initialCacheHydrated,
        threadInitialSdkLoaded: session.snapshot.open.sdkReady,
        threadFirstPaintHeld: session.snapshot.open.firstPaintHeld,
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
      useLayoutEffect(
        () => session.commands.startOpen(runtime, deferWork),
        [session.commands, runtime, threadId]
      );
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
      renderer = create(<View threadId={initialId} />);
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
      switchTo: (id: string) => act(async () => renderer.update(<View threadId={id} />)),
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
      readRow: (id: string) => {
        const row = current.threadEvents.find((event) => event.getId() === id)!;
        const set = current.threadTimelineSet ?? room.getUnfilteredTimelineSet();
        const edited = getEditedEvent(id, row, set);
        return {
          content: getLatestMessageContent(row, edited),
          send: getSendStateEvent(row, edited),
        };
      },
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

it.each(['cache', 'SDK', 'SDK with a same-ID seed copy'] as const)(
  'borrows metadata from an older seeded edit while the latest edit comes from %s',
  async (source) => {
    const { engine, mount, room } = await prepare();
    const id = '$reply';
    const target = reply(id, 20);
    const latest = edit('$latest', id, 'latest revision', 23);
    const older = edit('$older', id, 'earlier revision', 21);
    const streamStatus = 'io.mindroom.stream_status';
    const streamStatusTs = 'io.mindroom.stream_status_ts';
    const toolTrace = 'io.mindroom.tool_trace';
    const trace = { version: 2, events: [{ tool_name: 'read' }] };
    Object.assign(older.getContent(), { [streamStatus]: 'complete', [toolTrace]: trace });
    const thread = room.createThread(threadId, room.findEventById(threadId), [], false, true);
    const set = thread.getUnfilteredTimelineSet();
    set.addEventsToTimeline([target], true, false, set.getLiveTimeline(), null);
    const sdkLatest = source !== 'cache';
    if (sdkLatest) {
      set.relations.aggregateChildEvent(latest, set);
      target.makeReplaced(latest);
    }
    const originalReplacement = target.replacingEvent();
    const originalLatest = structuredClone(latest.getContent());
    const originalOlder = structuredClone(older.getContent());
    // The seed deliberately keeps an older edit that can still lend its metadata.
    const seed = [target, older];
    if (source === 'cache') seed.push(latest);
    if (source === 'SDK with a same-ID seed copy')
      seed.push(new MatrixEvent(structuredClone(latest.event)));
    saveThreadOpenSeedSnapshot(room, threadId, seed);
    expect(getThreadOpenSeedSnapshot(room, threadId)).toEqual(seed);

    const view = await mount(null);
    const relations = () =>
      set.relations
        .getChildEventsForEvent(id, RelationType.Replace, EventType.RoomMessage)
        ?.getRelations() ?? [];
    expect(view.readRow(id).content).toMatchObject({
      body: 'latest revision',
      [streamStatus]: 'complete',
      [streamStatusTs]: older.getTs(),
      [toolTrace]: trace,
    });
    expect(relations()).toEqual(sdkLatest ? [latest] : []);
    expect(room.findEventById('$latest')).toBeUndefined();
    expect(target.replacingEvent()).toBe(originalReplacement);
    expect(latest.getContent()).toEqual(originalLatest);
    expect(older.getContent()).toEqual(originalOlder);

    await act(() => engine.offline.clear(roomId));
    expect.soft(relations()).toEqual(sdkLatest ? [latest] : []);
    expect(view.getEvents().find((event) => event.getId() === id)).toBe(target);
    expect(view.readRow(id).content).toEqual({
      msgtype: 'm.text',
      body: sdkLatest ? 'latest revision' : id,
      ...(source === 'cache' && { 'm.relates_to': target.getRelation() }),
    });
    expect(target.replacingEvent()).toBe(originalReplacement);
    expect(latest.getContent()).toEqual(originalLatest);
    expect(older.getContent()).toEqual(originalOlder);
  }
);

it('cleans up the cached reaction it actually added, not an independent same-ID reaction', async () => {
  const { engine, mount, room } = await prepare();
  const set = room.getUnfilteredTimelineSet();
  const reaction = (id: string) =>
    new MatrixEvent({
      ...reply(id, 20).event,
      type: EventType.Reaction,
      content: {
        'm.relates_to': { rel_type: RelationType.Annotation, event_id: threadId, key: '👍' },
      },
    });
  const independent = reaction('$independent');
  const cached = reaction('$cached');
  set.relations.aggregateChildEvent(independent, set);
  const view = await mount(null);
  act(() => view.appendCached([cached, reaction('$independent')]));
  act(() => view.appendCached([reaction('$cached')]));
  const relations = () =>
    set.relations
      .getChildEventsForEvent(threadId, RelationType.Annotation, EventType.Reaction)
      ?.getRelations() ?? [];
  expect(relations()).toEqual([independent, cached]);
  await act(() => engine.offline.clear(roomId));
  expect(relations()).toEqual([independent]);
});

it('keeps seeded metadata when a later SDK edit takes over the row', async () => {
  const { engine, mount, room, sync } = await prepare();
  const target = reply('$edited', 20);
  const older = edit('$checkpoint', '$edited', 'checkpoint', 21);
  const latest = edit('$later', '$edited', 'final text', 22);
  const streamStatus = 'io.mindroom.stream_status';
  older.getContent()[streamStatus] = 'completed';
  const thread = room.createThread(threadId, room.findEventById(threadId), [], false, true);
  const set = thread.getUnfilteredTimelineSet();
  set.addEventsToTimeline([target], true, false, set.getLiveTimeline(), null);
  saveThreadOpenSeedSnapshot(room, threadId, [target, older]);
  const view = await mount(null);
  expect(view.readRow('$edited').content).toMatchObject({
    body: 'checkpoint',
    [streamStatus]: 'completed',
  });

  await act(() => sync([latest]));
  expect(target.replacingEvent()?.getId()).toBe('$later');
  expect(view.readRow('$edited').content).toMatchObject({
    body: 'final text',
    [streamStatus]: 'completed',
  });
  expect(target.getContent()).toEqual({ body: 'final text', msgtype: 'm.text' });

  await act(() => engine.offline.clear(roomId));
  expect(view.readRow('$edited').content).toEqual({ body: 'final text', msgtype: 'm.text' });
});

it('keeps the SDK action event for a pending or failed edit on a projected row', async () => {
  const { engine, mount, room } = await prepare();
  const id = '$reply';
  const target = reply(id, 20);
  const cached = edit('$checkpoint', id, 'from cache', 21);
  const local = edit('~local-edit', id, 'local text', 22);
  const statusKey = 'io.mindroom.stream_status';
  cached.getContent()[statusKey] = 'completed';
  const thread = room.createThread(threadId, room.findEventById(threadId), [], false, true);
  const set = thread.getUnfilteredTimelineSet();
  set.addEventsToTimeline([target], true, false, set.getLiveTimeline(), null);
  saveThreadOpenSeedSnapshot(room, threadId, [target, cached]);
  const view = await mount(null);
  const original = structuredClone(local.getContent());
  local.setStatus(EventStatus.SENDING);
  local.setTxnId('edit-transaction');
  await act(async () => room.addPendingEvent(local, 'edit-transaction'));
  expect(target.replacingEvent()).toBe(local);
  expect.soft(view.readRow(id).send).toBe(local);

  local.error = new MatrixError({ errcode: 'M_FORBIDDEN', error: 'Send failed' });
  await act(async () => room.updatePendingEvent(local, EventStatus.NOT_SENT));
  const { send, content } = view.readRow(id);
  expect.soft(send).toBe(local);
  expect.soft(send.getTxnId()).toBe('edit-transaction');
  expect.soft(send.error).toBe(local.error);
  expect(content).toMatchObject({ body: 'local text', [statusKey]: 'completed' });
  expect(getReplyTiming(target.getTs(), content, send)?.endTs).toBe(cached.getTs());
  expect(local.getContent()).toEqual(original);

  await act(() => engine.offline.clear(roomId));
  const cleared = view.readRow(id);
  expect(cleared.send).toBe(local);
  expect(cleared.content).toEqual({ msgtype: 'm.text', body: 'local text' });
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

it('adjudicates only the current thread seed before the deferred click-open paints it', async () => {
  const { mount, room, sync } = await prepare();
  const otherId = '$other';
  const otherReply = new MatrixEvent({
    ...reply('$other-reply', 2).event,
    content: { 'm.relates_to': { rel_type: RelationType.Thread, event_id: otherId } },
  });
  saveThreadOpenSeedSnapshot(room, otherId, [otherReply]);
  const captured = reply(eventId, 2);
  saveThreadOpenSeedSnapshot(room, threadId, [captured, reply('$cache-1', 3)]);
  const held = deferred<undefined>();
  const read = vi.spyOn(repository, 'loadThreadCachedSnapshot').mockReturnValue(held.promise);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) =>
    setTimeout(() => frame(16), 16)
  );
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  onTestFinished(() => {
    held.resolve(undefined);
    read.mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const view = await mount(null, true, otherId);
  await view.switchTo(threadId);
  expect(read).not.toHaveBeenCalled();
  expect(view.bodies()).not.toContain(eventId);
  const denied = redaction('$denied', '$cache-1', stranger, true);
  const allowed = redaction('$allowed', eventId, alice, true);
  const inactive = redaction('$inactive', '$other-reply', alice, true);
  await act(() => sync([inactive, denied, allowed]));

  expect(inactive.getAssociatedId()).toBeUndefined();
  expect(denied.getAssociatedId()).toBeUndefined();
  expect.soft(denied.getWireContent().redacts).toBeUndefined();
  expect(room.findEventById(eventId)).toBeUndefined();
  expect.soft(allowed.getAssociatedId()).toBe(eventId);
  expect.soft(getThreadOpenSeedSnapshot(room, threadId)[0]?.isRedacted()).toBe(true);
  expect(captured.isRedacted()).toBe(false);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(16);
  });
  expect(read).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(read).toHaveBeenCalled();
  expect(view.bodies()).toContain('$cache-1');
  expect(view.commits.flat()).not.toContain(eventId);
});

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
