import {
  createClient,
  Direction,
  EventStatus,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { LIVE_TIMELINE_CHAIN_CHANGED } from 'matrix-js-sdk/lib/models/event-timeline-set';
import { describe, expect, it, vi } from 'vitest';
import { markClientClosed } from '../../matrix/client/closeClient';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../../matrix/protocol/silentScheduleRun';
import { paginateRoomHistory } from '../sdk/roomHistoryPageSdk';
import {
  getLoadedThreadSilentRuns,
  registerThreadSilentRunsLoader,
  subscribeLoadedThreadSilentRuns,
} from './loadedThreadSilentRuns';

const ROOM = '!sample:example.org';
const USER = '@viewer:example.org';
const ROOT = '$sample';
const OTHER = '$other';
const reference = (root: string) => ({ rel_type: 'm.reference', event_id: root });
const run = (id: string, ts: number, wireRoot?: string, metadataRoot?: string) =>
  new MatrixEvent({
    room_id: ROOM,
    event_id: id,
    sender: '@sample-sender:example.org',
    origin_server_ts: ts,
    type: SILENT_SCHEDULE_RUN_EVENT_TYPE,
    content: {
      ...(wireRoot !== undefined && { 'm.relates_to': reference(wireRoot) }),
      'io.mindroom.scheduled_run': {
        version: 1,
        task_id: 'sample-task',
        agent_name: 'sample',
        trigger_event_id: '$trigger',
        outcome: 'no_report',
        started_at_ms: 0,
        ended_at_ms: ts,
        thread_id: metadataRoot,
      },
    },
  });
const client = () =>
  createClient({ baseUrl: 'https://example.org', userId: USER, timelineSupport: true });
const fixture = (mx = client(), roomId = ROOM) =>
  new Room(roomId, mx, USER, { timelineSupport: true });
const append = (room: Room, event: MatrixEvent) =>
  room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
const snapshot = (room: Room, root = ROOT) => getLoadedThreadSilentRuns(room, root);
const candidate = (id: string, wireRoot?: string, hinted = true) =>
  new MatrixEvent({
    room_id: ROOM,
    event_id: id,
    sender: '@sample-sender:example.org',
    type: 'm.room.encrypted',
    content: {
      ciphertext: 'fixture',
      ...(hinted && { 'io.mindroom.silent_scheduled': true }),
      ...(wireRoot !== undefined && { 'm.relates_to': reference(wireRoot) }),
    },
  });
const decrypt = async (room: Room, event: MatrixEvent, clear: MatrixEvent) => {
  await event.attemptDecryption({
    decryptEvent: async () => ({ clearEvent: clear.event }),
  } as never);
  room.client.emit(MatrixEventEvent.Decrypted, event);
};
const redaction = (id: string) =>
  new MatrixEvent({
    room_id: ROOM,
    event_id: '$redaction',
    type: 'm.room.redaction',
    sender: '@sample-sender:example.org',
    redacts: id,
    content: {},
  });
const message = (id: string) => ({
  room_id: ROOM,
  event_id: id,
  sender: USER,
  origin_server_ts: 20,
  type: 'm.room.message',
  content: { msgtype: 'm.text', body: 'fixture' },
});
const roomSignals = [RoomEvent.Timeline, RoomEvent.Redaction, RoomEvent.TimelineReset] as const;
const roomListenerCounts = (room: Room) => [
  ...roomSignals.map((signal) => room.listenerCount(signal)),
  room.getUnfilteredTimelineSet().listenerCount(LIVE_TIMELINE_CHAIN_CHANGED),
];
const redactionListeners = (event: MatrixEvent) =>
  event.listenerCount(MatrixEventEvent.BeforeRedaction);

describe('loaded thread silent runs', () => {
  it('passively reads linked timelines once across initial card reads, without a native thread', async () => {
    const room = fixture();
    const fetch = vi.spyOn(room.client, 'fetchRelations');
    const startDecryption = vi.spyOn(room.client, 'decryptEventIfNeeded');
    const roomCounts = roomListenerCounts(room);
    const decryptCount = room.client.listenerCount(MatrixEventEvent.Decrypted);
    const earlier = run('$earlier', 10, ROOT);
    const later = run('$later', 20, undefined, OTHER);
    const firstTimeline = room.getUnfilteredTimelineSet().addTimeline();
    firstTimeline.setNeighbouringTimeline(room.getLiveTimeline(), Direction.Forward);
    room.getLiveTimeline().setNeighbouringTimeline(firstTimeline, Direction.Backward);
    const unreadable = candidate('$unknown');
    const visit = vi.spyOn(unreadable, 'getRoomId');
    firstTimeline.getEvents().push(earlier, unreadable);
    append(room, later);
    expect(room.getThread(ROOT)).toBeNull();

    const initial = snapshot(room);
    expect(initial).toEqual({ events: [earlier], complete: false });
    expect(snapshot(room, OTHER).events).toEqual([later]);
    expect(snapshot(room)).toBe(initial);
    expect(visit).toHaveBeenCalledTimes(1);
    const newEvent = run('$new', 30, OTHER);
    append(room, newEvent);
    expect(snapshot(room, OTHER).events).toEqual([later, newEvent]);
    expect(visit).toHaveBeenCalledTimes(2);
    await Promise.resolve();
    expect(snapshot(room)).toBe(initial);
    expect(visit).toHaveBeenCalledTimes(3);

    expect(roomListenerCounts(room)).toEqual(roomCounts);
    expect(room.client.listenerCount(MatrixEventEvent.Decrypted)).toBe(decryptCount);
    expect(redactionListeners(earlier)).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(startDecryption).not.toHaveBeenCalled();
  });

  it('accepts reference-only, metadata-only and agreeing targets but rejects ambiguous and invalid runs', () => {
    const room = fixture();
    const referenceOnly = run('$reference', 1, ROOT);
    const metadataOnly = run('$metadata', 1, undefined, ROOT);
    const both = run('$both', 0, ROOT, ROOT);
    const pending = run('$pending', 2, ROOT);
    pending.setStatus(EventStatus.SENDING);
    const bad = [
      run('$conflict', 3, ROOT, OTHER),
      run('$empty', 3, '', ROOT),
      run('$local-root', 3, '~local'),
      run('$untargeted', 3),
      run('~local', 3, ROOT),
      run('', 3, ROOT),
      pending,
      new MatrixEvent({ ...both.event, event_id: '$state', state_key: '' }),
      new MatrixEvent({
        ...both.event,
        event_id: '$different-room',
        room_id: '!elsewhere:example.org',
      }),
    ];
    room
      .getLiveTimeline()
      .getEvents()
      .push(referenceOnly, both, metadataOnly, ...bad);
    expect(snapshot(room).events).toEqual([both, metadataOnly, referenceOnly]);
    expect(snapshot(room, OTHER).events).toEqual([]);
    const empty = snapshot(room, '');
    expect(empty).toEqual({ events: [], complete: false });
    expect(Object.isFrozen(empty)).toBe(true);
    expect(Object.isFrozen(empty.events)).toBe(true);
    expect(snapshot(room, '~local')).toBe(empty);
    expect(snapshot(room, null as never)).toBe(empty);
    const before = roomListenerCounts(room);
    subscribeLoadedThreadSilentRuns(room, '~local', vi.fn())();
    expect(roomListenerCounts(room)).toEqual(before);
  });

  it('rejects an empty wire reference even when decrypted metadata supplies a valid root', async () => {
    const room = fixture();
    const listener = vi.fn();
    const stop = subscribeLoadedThreadSilentRuns(room, ROOT, listener);
    const bad = candidate('$bad', '');
    append(room, bad);
    await decrypt(room, bad, run('$bad', 10, undefined, ROOT));
    expect(listener).not.toHaveBeenCalled();

    const good = candidate('$good', ROOT);
    append(room, good);
    await decrypt(room, good, run('$good', 20, undefined, ROOT));
    expect(listener).toHaveBeenCalledOnce();
    expect(snapshot(room).events).toEqual([good]);
    stop();
  });

  it('does not let a throwing subscriber interrupt a live batch or other subscribers', async () => {
    const room = fixture();
    const error = new Error('fixture listener failure');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stopThrowing = subscribeLoadedThreadSilentRuns(room, ROOT, () => {
      throw error;
    });
    const healthy = vi.fn();
    const stopHealthy = subscribeLoadedThreadSilentRuns(room, ROOT, healthy);
    const first = run('$first', 10, undefined, ROOT);
    const second = run('$second', 20, undefined, ROOT);
    try {
      await room.addLiveEvents([first, second], { addToState: false });
      expect(room.getLiveTimeline().getEvents()).toEqual([first, second]);
      expect(healthy).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('listener failed'), error);
    } finally {
      stopThrowing();
      stopHealthy();
      warn.mockRestore();
    }
  });

  it('notifies only affected roots on room timeline changes, decryption and authorized redaction', async () => {
    const room = fixture();
    const listener = vi.fn();
    const other = vi.fn();
    const stop = subscribeLoadedThreadSilentRuns(room, ROOT, listener);
    const stopOther = subscribeLoadedThreadSilentRuns(room, OTHER, other);
    const live = run('$later', 15, ROOT);
    const encrypted = candidate('$earlier');
    append(room, live);
    append(room, encrypted);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(redactionListeners(encrypted)).toBe(0);
    await decrypt(room, encrypted, run('$earlier', 10, ROOT));
    expect(listener).toHaveBeenCalledTimes(2);
    expect(snapshot(room).events).toEqual([encrypted, live]);
    const clone = candidate('$earlier');
    await decrypt(room, clone, run('$earlier', 10, OTHER));
    expect(snapshot(room).events).toEqual([encrypted, live]);
    expect(other).not.toHaveBeenCalled();

    // BeforeRedaction alone is not proof that the SDK has redacted the event.
    live.emit(MatrixEventEvent.BeforeRedaction, live, redaction('$later'));
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(snapshot(room).events).toEqual([encrypted, live]);
    live.makeRedacted(redaction('$later'), room);
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(3);
    expect(redactionListeners(live)).toBe(0);
    expect(snapshot(room).events).toEqual([encrypted]);
    await room.addLiveEvents([redaction('$earlier')], { addToState: false });
    expect(encrypted.isRedacted()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(4);
    expect(other).not.toHaveBeenCalled();
    expect(snapshot(room).events).toEqual([]);
    stop();
    stopOther();
  });

  it('deduplicates live and loader copies, preserves stable snapshots, and releases only the disposed token', () => {
    const room = fixture();
    const live = run('$live', 30, ROOT);
    const detached = run('$detached', 10, ROOT);
    const second = run('$second', 20, ROOT);
    append(room, live);
    const listener = vi.fn();
    const stop = subscribeLoadedThreadSilentRuns(room, ROOT, listener);
    const a = registerThreadSilentRunsLoader(room, ROOT);
    a.update([detached, new MatrixEvent(live.event)], true);
    const complete = snapshot(room);
    expect(complete.complete).toBe(true);
    expect(complete.events).toHaveLength(2);
    expect(complete.events[1]).toBe(live);
    a.update([new MatrixEvent(live.event), detached], true);
    expect(snapshot(room)).toBe(complete);
    expect(listener).toHaveBeenCalledTimes(1);

    const b = registerThreadSilentRunsLoader(room, ROOT);
    expect(snapshot(room).complete).toBe(false);
    b.update([second, run('$different', 40, OTHER)], true);
    expect(snapshot(room)).toEqual({ events: [detached, second, live], complete: true });
    a.dispose();
    const remaining = snapshot(room);
    expect(remaining).toEqual({ events: [second, live], complete: true });
    a.update([detached], false);
    a.dispose();
    expect(snapshot(room)).toBe(remaining);
    b.dispose();
    expect(snapshot(room)).toEqual({ events: [live], complete: false });
    expect(listener).toHaveBeenCalledTimes(5);
    stop();
  });

  it('rebuilds the subscribed index on a room timeline reset and removes stale event listeners', async () => {
    const room = fixture();
    const old = run('$old', 10, ROOT);
    append(room, old);
    const before = redactionListeners(old);
    const listener = vi.fn();
    const stop = subscribeLoadedThreadSilentRuns(room, ROOT, listener);
    room.resetLiveTimeline('gap', null);
    expect(snapshot(room).events).toEqual([]);
    expect(redactionListeners(old)).toBe(before);
    await Promise.resolve();
    expect(listener).toHaveBeenCalledOnce();
    stop();
  });

  it('notifies when a timeline refresh promotes a populated context to live', async () => {
    const room = fixture();
    const set = room.getUnfilteredTimelineSet();
    const context = set.addTimeline();
    const event = run('$context', 10, undefined, ROOT);
    set.addEventsToTimeline([event], true, false, context);
    const listener = vi.fn();
    const stop = subscribeLoadedThreadSilentRuns(room, ROOT, listener);
    set.setLiveTimeline(context);
    await Promise.resolve();
    expect(listener).toHaveBeenCalledOnce();
    expect(snapshot(room).events).toEqual([event]);
    stop();
  });

  it.each(['limited sync', 'an overlap-only back-page', 'a back-page with new events'] as const)(
    'notifies existing subscribers when %s links an older timeline',
    async (source) => {
      const room = fixture();
      const set = room.getUnfilteredTimelineSet();
      const earlier = run('$earlier', 10, undefined, ROOT);
      const overlap = message('$overlap');
      const next = message('$next');
      append(room, new MatrixEvent(message('$old-live')));
      const older = set.addTimeline();
      set.addEventsToTimeline([new MatrixEvent(overlap), earlier], true, false, older);
      const listener = vi.fn();
      const stop = subscribeLoadedThreadSilentRuns(room, ROOT, listener);
      expect(snapshot(room).events).toEqual([]);

      if (source === 'limited sync') {
        room.resetLiveTimeline('gap', 'old-forward');
        await room.addLiveEvents([new MatrixEvent(overlap), new MatrixEvent(next)], {
          addToState: false,
        });
      } else {
        const live = room.getLiveTimeline();
        live.setPaginationToken('older', Direction.Backward);
        const chunk = source === 'an overlap-only back-page' ? [overlap] : [next, overlap];
        vi.spyOn(room.client, 'createMessagesRequest').mockResolvedValue({
          chunk,
          start: 'older',
          end: 'next-page',
        });
        const timelineListener = vi.fn();
        room.on(RoomEvent.Timeline, timelineListener);
        await paginateRoomHistory(room.client, room, live, true, 20, false);
        expect(timelineListener).toHaveBeenCalledTimes(chunk.length - 1);
        room.off(RoomEvent.Timeline, timelineListener);
      }
      expect(room.getLiveTimeline().getNeighbouringTimeline(Direction.Backward)).toBe(older);
      // The signal must arrive even if nobody tries to read and repair the projection.
      await vi.waitFor(() => expect(listener).toHaveBeenCalledOnce());
      expect(snapshot(room).events).toEqual([earlier]);
      stop();
    }
  );

  it('vetoes exhausted reference history when an overlap links unreadable backfill', async () => {
    const room = fixture();
    const set = room.getUnfilteredTimelineSet();
    const overlap = message('$overlap');
    const context = set.addTimeline();
    const pending = candidate('$pending', ROOT);
    const nonRun = candidate('$non-run', ROOT);
    const removed = candidate('$removed', ROOT);
    const copy = run('$duplicate', 10, ROOT);
    set.addEventsToTimeline(
      [
        new MatrixEvent(overlap),
        pending,
        nonRun,
        removed,
        candidate('$duplicate', ROOT),
        candidate('$unmarked', ROOT, false),
      ],
      true,
      false,
      context
    );
    const loader = registerThreadSilentRunsLoader(room, ROOT);
    loader.update([copy], true);
    const listener = vi.fn(() => snapshot(room));
    const stop = subscribeLoadedThreadSilentRuns(room, ROOT, listener);
    expect(snapshot(room)).toEqual({ events: [copy], complete: true });

    const fetch = vi.spyOn(room.client, 'fetchRelations');
    const requestDecryption = vi.spyOn(room.client, 'decryptEventIfNeeded');
    const live = room.getLiveTimeline();
    live.setPaginationToken('older', Direction.Backward);
    vi.spyOn(room.client, 'createMessagesRequest').mockResolvedValue({
      chunk: [overlap],
      start: 'older',
      end: 'next-page',
    });
    await paginateRoomHistory(room.client, room, live, true, 20, false);
    expect(live.getNeighbouringTimeline(Direction.Backward)).toBe(context);
    expect(listener).toHaveReturnedWith({ events: [copy], complete: false });

    await decrypt(room, pending, run('$pending', 15, ROOT));
    expect(snapshot(room)).toEqual({ events: [copy, pending], complete: false });
    await decrypt(room, nonRun, new MatrixEvent(message('$non-run')));
    removed.makeRedacted(redaction('$removed'), room);
    await Promise.resolve();
    expect(listener).toHaveLastReturnedWith({ events: [copy, pending], complete: true });
    expect(fetch).not.toHaveBeenCalled();
    expect(requestDecryption).not.toHaveBeenCalled();
    stop();
    loader.dispose();
  });

  it('multiplexes 25 cards per room and one decrypt listener per client, with complete teardown', async () => {
    const a = fixture();
    const b = fixture(a.client, '!second:example.org');
    const c = fixture(); // Same room ID as a, but not the same account.
    const first = run('$first', 10, ROOT);
    append(a, first);
    const firstBase = redactionListeners(first);
    const baseRoom = [a, b, c].map(roomListenerCounts);
    const baseDecrypt = [a, c].map((room) => room.client.listenerCount(MatrixEventEvent.Decrypted));
    const seen = vi.fn();
    const stops = Array.from({ length: 25 }, (_, i) =>
      subscribeLoadedThreadSilentRuns(a, `$root-${i}`, seen)
    );
    const stopA = subscribeLoadedThreadSilentRuns(a, ROOT, seen);
    const stopB = subscribeLoadedThreadSilentRuns(b, ROOT, seen);
    const seenC = vi.fn();
    const stopC = subscribeLoadedThreadSilentRuns(c, ROOT, seenC);
    expect([a, b, c].map(roomListenerCounts)).toEqual(
      baseRoom.map((counts) => counts.map((n) => n + 1))
    );
    expect([a, c].map((room) => room.client.listenerCount(MatrixEventEvent.Decrypted))).toEqual(
      baseDecrypt.map((n) => n + 1)
    );
    expect(redactionListeners(first)).toBe(firstBase + 1);

    const cipher = candidate('$encrypted');
    append(a, cipher);
    const cipherBase = redactionListeners(cipher);
    append(c, candidate('$encrypted'));
    await decrypt(a, cipher, run('$encrypted', 20, ROOT));
    expect(seen).toHaveBeenCalledOnce();
    expect(seenC).not.toHaveBeenCalled();
    expect(snapshot(c).events).toEqual([]);

    stopB();
    expect(roomListenerCounts(b)).toEqual(baseRoom[1]);
    expect(a.client.listenerCount(MatrixEventEvent.Decrypted)).toBe(baseDecrypt[0]! + 1);
    const stopB2 = subscribeLoadedThreadSilentRuns(b, ROOT, seen);
    markClientClosed(a.client);
    await Promise.resolve();
    expect(seen).toHaveBeenCalledTimes(2);
    expect(snapshot(a)).toBe(snapshot(a, ''));
    expect(snapshot(a).events).toEqual([]);
    expect(roomListenerCounts(a)).toEqual(baseRoom[0]);
    expect(roomListenerCounts(b)).toEqual(baseRoom[1]);
    expect(redactionListeners(first)).toBe(firstBase);
    expect(redactionListeners(cipher)).toBe(cipherBase);
    expect(a.client.listenerCount(MatrixEventEvent.Decrypted)).toBe(baseDecrypt[0]);
    expect(c.client.listenerCount(MatrixEventEvent.Decrypted)).toBe(baseDecrypt[1]! + 1);
    subscribeLoadedThreadSilentRuns(a, ROOT, seen)();
    stopA();
    stopB2();
    stops.forEach((stop) => stop());
    expect(roomListenerCounts(a)).toEqual(baseRoom[0]);
    stopC();
    expect(roomListenerCounts(c)).toEqual(baseRoom[2]);
    expect(c.client.listenerCount(MatrixEventEvent.Decrypted)).toBe(baseDecrypt[1]);
  });
});
