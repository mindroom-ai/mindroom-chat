// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ClientEvent,
  EventType,
  KnownMembership,
  MatrixEvent,
  MatrixEventEvent,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { MatrixRTCSessionEvent } from 'matrix-js-sdk/lib/matrixrtc';
import { recordRecentLiveEvents } from '../matrix/client/recentLiveEvents';
import {
  chooseCallNotify,
  declineRing,
  declinedRingId,
  MAX_RING_JOINED_MEMBERS,
  readRing,
  watchRings,
  type IncomingRing,
} from './callRings';

const ME = '@me:example.org';
const NOW = 1_000_000;

const notification = (content: Record<string, unknown>, sender = '@caller:example.org', ts = NOW) =>
  new MatrixEvent({
    type: EventType.RTCNotification,
    room_id: '!direct:example.org',
    event_id: '$ring',
    sender,
    origin_server_ts: ts,
    content: {
      notification_type: 'ring',
      'm.mentions': { user_ids: [], room: true },
      sender_ts: ts,
      lifetime: 30_000,
      ...content,
    },
  });

describe('readRing', () => {
  it('rings for a live ring that mentions the room or this account', () => {
    expect(readRing(notification({}), ME, NOW + 1000)).toEqual({
      roomId: '!direct:example.org',
      eventId: '$ring',
      sender: '@caller:example.org',
      video: false,
      expiresAt: NOW + 30_000,
    });
    const mentioned = notification({ 'm.mentions': { user_ids: [ME] }, 'm.call.intent': 'video' });
    expect(readRing(mentioned, ME, NOW)?.video).toBe(true);
  });

  it('stays quiet for notifications, own rings, rings for others and expired rings', () => {
    expect(readRing(notification({ notification_type: 'notification' }), ME, NOW)).toBeUndefined();
    expect(readRing(notification({}, ME), ME, NOW)).toBeUndefined();
    expect(
      readRing(notification({ 'm.mentions': { user_ids: ['@other:example.org'] } }), ME, NOW)
    ).toBeUndefined();
    expect(readRing(notification({}), ME, NOW + 30_000)).toBeUndefined();
  });

  it('counts the lifetime from the earlier of the two clocks and caps it', () => {
    const late = notification({ sender_ts: NOW + 600_000 });
    expect(readRing(late, ME, NOW)?.expiresAt).toBe(NOW + 30_000);
    const endless = notification({ lifetime: 86_400_000 });
    expect(readRing(endless, ME, NOW)?.expiresAt).toBe(NOW + 120_000);
  });
});

describe('declineRing', () => {
  it('sends an MSC4310 decline that references the ring', async () => {
    const sendEvent = vi.fn(async () => ({ event_id: '$decline' }));
    const mx = { sendEvent } as unknown as MatrixClient;
    await declineRing(mx, {
      roomId: '!direct:example.org',
      eventId: '$ring',
      sender: '@caller:example.org',
      video: false,
      expiresAt: NOW,
    });
    expect(sendEvent).toHaveBeenCalledWith(
      '!direct:example.org',
      'org.matrix.msc4310.rtc.decline',
      {
        'm.relates_to': { rel_type: 'm.reference', event_id: '$ring' },
      }
    );
  });
});

describe('declinedRingId', () => {
  const decline = (sender: string, relation: Record<string, unknown>) =>
    new MatrixEvent({
      type: EventType.RTCDecline,
      room_id: '!direct:example.org',
      event_id: '$decline',
      sender,
      content: { 'm.relates_to': relation },
    });

  it('names the ring this account declined on another device', () => {
    expect(declinedRingId(decline(ME, { rel_type: 'm.reference', event_id: '$ring' }), ME)).toBe(
      '$ring'
    );
  });

  it("ignores other people's declines and other events", () => {
    const relation = { rel_type: 'm.reference', event_id: '$ring' };
    expect(declinedRingId(decline('@caller:example.org', relation), ME)).toBeUndefined();
    expect(declinedRingId(decline(ME, { event_id: '$ring' }), ME)).toBeUndefined();
    expect(declinedRingId(notification({}, ME), ME)).toBeUndefined();
  });
});

describe('watchRings', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  /**
   * A started client that delivers events live from sync, before the watcher starts too (its
   * recorder keeps them), in rooms the user is in except `left`; decryption has already run on them.
   */
  const syncingClient = (left: string[] = [], userId = ME) => {
    const rooms = new Map<string, KnownMembership | null>();
    const memberships: { userId: string; createdTs: () => number; isExpired: () => boolean }[] = [];
    const state: MatrixEvent[] = [];
    const timeline: MatrixEvent[] = [];
    const getRoom = (roomId: string) =>
      rooms.get(roomId) === null
        ? null
        : {
            roomId,
            getMyMembership: () => rooms.get(roomId) ?? KnownMembership.Join,
            getLiveTimeline: () => ({
              getState: () => ({ getStateEvents: () => state }),
              getEvents: () => timeline.filter((event) => event.getRoomId() === roomId),
            }),
            findEventById: (id: string) => timeline.find((event) => event.getId() === id),
          };
    const session = Object.assign(new EventEmitter(), {
      memberships,
      ensureRecalculateSessionMembers: () => Promise.resolve(),
    });
    const mx = Object.assign(new EventEmitter(), {
      getSafeUserId: () => userId,
      decryptEventIfNeeded: vi.fn(async () => undefined),
      getRoom,
      matrixRTC: {
        getRoomSession: () => session,
      },
    }) as unknown as MatrixClient & EventEmitter;
    left.forEach((id) => rooms.set(id, KnownMembership.Leave));
    recordRecentLiveEvents(mx);
    const deliver = async (event: MatrixEvent) => {
      timeline.push(event);
      mx.emit(RoomEvent.Timeline, event, undefined, false, false, { liveEvent: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const storeRoom = (roomId: string, membership: KnownMembership) => {
      rooms.set(roomId, membership);
      mx.emit(ClientEvent.Room, getRoom(roomId));
    };
    return { mx, deliver, rooms, memberships, session, state, storeRoom };
  };

  /** An encrypted event the SDK could not decrypt yet, until its room key arrives. */
  const undecrypted = (clearEvent: MatrixEvent) => {
    let clear = false;
    const event = Object.assign(new EventEmitter(), {
      getType: () => (clear ? clearEvent.getType() : EventType.RoomMessageEncrypted),
      getContent: () => (clear ? clearEvent.getContent() : {}),
      getSender: () => clearEvent.getSender(),
      getRoomId: () => clearEvent.getRoomId(),
      getId: () => clearEvent.getId(),
      getTs: () => clearEvent.getTs(),
      isEncrypted: () => true,
      isDecryptionFailure: () => !clear,
      // Each attempt has ended when the test asks.
      isBeingDecrypted: () => false,
      shouldAttemptDecryption: () => false,
    });
    return {
      event: event as unknown as MatrixEvent & EventEmitter,
      failAgain: () => event.emit(MatrixEventEvent.Decrypted, event),
      keyArrives: () => {
        clear = true;
        event.emit(MatrixEventEvent.Decrypted, event);
      },
    };
  };

  /** A ring from the caller in `roomId`, sent at `ts`. */
  const ringIn = (roomId: string, eventId: string, ts: number) =>
    new MatrixEvent({
      ...notification({}, '@caller:example.org', ts).event,
      room_id: roomId,
      event_id: eventId,
    });

  /** This account's decline, in `roomId` at `ts`, of the ring with event ID `ringEventId`. */
  const declineIn = (roomId: string, ringEventId: string, ts: number) =>
    new MatrixEvent({
      type: EventType.RTCDecline,
      room_id: roomId,
      event_id: '$decline',
      sender: ME,
      origin_server_ts: ts,
      content: { 'm.relates_to': { rel_type: 'm.reference', event_id: ringEventId } },
    });

  /** Watches `mx` for rings, writing down what it hears in order. */
  const watchHeard = (mx: MatrixClient) => {
    const heard: string[] = [];
    const { stop } = watchRings(mx, {
      onRing: (ring) => heard.push(`ring ${ring.eventId}`),
      onCleared: (ringEventId) => heard.push(`cleared ${ringEventId}`),
    });
    return { heard, stop };
  };

  it('rings for an encrypted ring once its late room key arrives', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW + 1000);
    const { mx, deliver } = syncingClient();
    const onRing = vi.fn<(ring: IncomingRing) => void>();
    const { stop } = watchRings(mx, { onRing });
    const ring = undecrypted(notification({}));

    await deliver(ring.event);
    expect(onRing).not.toHaveBeenCalled();
    // A key request that fails once more keeps the wait going.
    ring.failAgain();
    expect(onRing).not.toHaveBeenCalled();
    ring.keyArrives();
    await vi.waitFor(() =>
      expect(onRing).toHaveBeenCalledWith(expect.objectContaining({ eventId: '$ring' }))
    );
    expect(ring.event.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
    stop();
  });

  it('stops ringing for a decline from another device whose key came late', async () => {
    const { mx, deliver } = syncingClient();
    const onCleared = vi.fn();
    const { stop } = watchRings(mx, { onRing: vi.fn(), onCleared });
    await deliver(notification({}, '@caller:example.org', Date.now()));
    const decline = undecrypted(declineIn('!direct:example.org', '$ring', Date.now()));

    await deliver(decline.event);
    decline.keyArrives();

    expect(onCleared).toHaveBeenCalledWith('$ring');
    stop();
  });

  it('gives up waiting once no ring sent then could still ring, and when stopped', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(NOW);
    const { mx } = syncingClient();
    const { stop } = watchRings(mx, { onRing: vi.fn() });
    const late = undecrypted(notification({}));

    mx.emit(RoomEvent.Timeline, late.event, undefined, false, false, { liveEvent: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(late.event.listenerCount(MatrixEventEvent.Decrypted)).toBe(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(late.event.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);

    const fresh = undecrypted(notification({}, '@caller:example.org', NOW + 120_000));
    mx.emit(RoomEvent.Timeline, fresh.event, undefined, false, false, { liveEvent: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(fresh.event.listenerCount(MatrixEventEvent.Decrypted)).toBe(1);
    stop();
    expect(fresh.event.listenerCount(MatrixEventEvent.Decrypted)).toBe(0);
    expect(mx.listenerCount(RoomEvent.Timeline)).toBe(0);
  });

  it('rings at once for a ring that arrives readable, and ignores history', async () => {
    const { mx, deliver } = syncingClient();
    const onRing = vi.fn<(ring: IncomingRing) => void>();
    const { stop } = watchRings(mx, { onRing });
    const ring = notification({}, '@caller:example.org', Date.now());

    mx.emit(RoomEvent.Timeline, ring, undefined, true, false, { liveEvent: false });
    await deliver(
      notification({ notification_type: 'notification' }, '@caller:example.org', Date.now())
    );
    expect(onRing).not.toHaveBeenCalled();
    await deliver(ring);

    expect(onRing).toHaveBeenCalledTimes(1);
    stop();
  });

  it('rings for what sync delivered before it started: in order, in rooms the user is still in, over its last two minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW + 10_000);
    const decline = declineIn('!a:example.org', '$declined', NOW + 1000);
    // Older than any ring could last: not even decrypted.
    const history = ringIn('!a:example.org', '$history', NOW - 110_001);
    const { mx, deliver } = syncingClient(['!c:example.org']);
    for (const event of [
      history,
      ringIn('!b:example.org', '$over', NOW - 30_000),
      ringIn('!a:example.org', '$declined', NOW),
      decline,
      ringIn('!b:example.org', '$older', NOW + 2000),
      ringIn('!a:example.org', '$newest', NOW + 5000),
      ringIn('!c:example.org', '$left', NOW + 6000),
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await deliver(event);
    }
    const { heard, stop } = watchHeard(mx);
    await new Promise((resolve) => setTimeout(resolve, 0));

    // A decline caught up in the same batch takes effect before the ring can be announced.
    expect(heard).toEqual(['ring $older', 'ring $newest']);
    expect(mx.decryptEventIfNeeded).not.toHaveBeenCalledWith(history);
    expect(mx.decryptEventIfNeeded).toHaveBeenCalledTimes(5);
    stop();
  });

  /** What `decryptEventIfNeeded` resolves only once the test calls the function it returns. */
  const decryptingUntil = (mx: MatrixClient, slow: MatrixEvent[]) => {
    const done = new Map<MatrixEvent, () => void>();
    vi.mocked(mx.decryptEventIfNeeded).mockImplementation((event) =>
      slow.includes(event)
        ? new Promise<void>((resolve) => {
            done.set(event, resolve);
          })
        : Promise.resolve()
    );
    return async (event: MatrixEvent) => {
      done.get(event)?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
  };

  it('rings for rings sync delivered before it started once their decryption ends or their late room key arrives', async () => {
    const decrypting = ringIn('!a:example.org', '$decrypting', Date.now());
    const late = undecrypted(ringIn('!b:example.org', '$late', Date.now()));
    const { mx, deliver } = syncingClient();
    const decrypted = decryptingUntil(mx, [decrypting]);
    await deliver(decrypting);
    await deliver(late.event);
    const { heard, stop } = watchHeard(mx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(heard).toEqual([]);
    await decrypted(decrypting);
    late.keyArrives();
    await vi.waitFor(() => expect(heard).toEqual(['ring $decrypting', 'ring $late']));
    stop();
  });

  it('drops a ring the catch-up reads after a newer ring has rung, and never rings a declined one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW + 10_000);
    // The SDK is still decrypting the oldest ring; two others wait for their room keys.
    const older = ringIn('!a:example.org', '$older', NOW);
    const newer = ringIn('!b:example.org', '$newer', NOW + 2000);
    const newestKeyLate = undecrypted(ringIn('!c:example.org', '$newestKeyLate', NOW + 2500));
    const declinedKeyLate = undecrypted(ringIn('!d:example.org', '$declinedKeyLate', NOW + 3000));
    const decline = declineIn('!d:example.org', '$declinedKeyLate', NOW + 4000);
    const { mx, deliver } = syncingClient();
    const decrypted = decryptingUntil(mx, [older]);
    for (const event of [older, newer, newestKeyLate.event, declinedKeyLate.event, decline]) {
      // eslint-disable-next-line no-await-in-loop
      await deliver(event);
    }
    const { heard, stop } = watchHeard(mx);
    await new Promise((resolve) => setTimeout(resolve, 0));

    declinedKeyLate.keyArrives();
    // Delivered before the caught-up ring that rang: it would replace that newer ring.
    await decrypted(older);
    await deliver(ringIn('!e:example.org', '$live', NOW + 10_000));
    // Newer than every caught-up ring, but read after a ring sync delivered live.
    newestKeyLate.keyArrives();

    expect(heard).toEqual(['ring $newer', 'ring $live']);
    stop();
  });

  it('rings for a ring sync delivers live whose decryption ends after a newer ring, unless declined meanwhile', async () => {
    const older = ringIn('!a:example.org', '$older', Date.now());
    const declined = ringIn('!b:example.org', '$declined', Date.now());
    const { mx, deliver } = syncingClient();
    const decrypted = decryptingUntil(mx, [older, declined]);
    const { heard, stop } = watchHeard(mx);

    await deliver(older);
    await deliver(declined);
    await deliver(ringIn('!c:example.org', '$newer', Date.now()));
    await deliver(declineIn('!b:example.org', '$declined', Date.now()));
    await decrypted(older);
    await decrypted(declined);

    expect(heard).toEqual(['ring $newer', 'ring $older']);
    stop();
  });

  it('rechecks a room stored after catch-up, but never rings for an invite or an expired ring', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const { mx, deliver, rooms, storeRoom } = syncingClient();
    const joined = '!joined:example.org';
    const invited = '!invited:example.org';
    const tooLate = '!late:example.org';
    rooms.set(joined, null);
    rooms.set(invited, null);
    rooms.set(tooLate, null);
    await deliver(ringIn(joined, '$will-join', NOW));
    await deliver(ringIn(invited, '$invite', NOW));
    const { heard, stop } = watchHeard(mx);
    await deliver(ringIn(tooLate, '$will-expire', NOW));
    expect(heard).toEqual([]);

    storeRoom(invited, KnownMembership.Invite);
    await new Promise((resolve) => setTimeout(resolve, 0));
    storeRoom(invited, KnownMembership.Join);
    storeRoom(joined, KnownMembership.Join);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(heard).toEqual(['ring $will-join']);
    vi.setSystemTime(NOW + 30_000);
    storeRoom(tooLate, KnownMembership.Join);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(heard).toEqual(['ring $will-join']);
    stop();
  });

  it('does not replace a newer ring when an older live ring finally finds its room', async () => {
    const { mx, deliver, rooms, storeRoom } = syncingClient();
    const late = '!late:example.org';
    rooms.set(late, null);
    const { heard, stop } = watchHeard(mx);
    await deliver(ringIn(late, '$older', Date.now()));
    await deliver(notification({}, '@caller:example.org', Date.now()));
    storeRoom(late, KnownMembership.Join);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(heard).toEqual(['ring $ring']);
    stop();
  });

  it('keeps a handled event quiet on the next load for only its account, and prunes it at expiry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const roomId = '!direct:example.org';
    const ignored = ringIn(roomId, '$ignored', NOW);
    const first = syncingClient();
    const onRing = vi.fn<(ring: IncomingRing) => void>();
    const firstWatch = watchRings(first.mx, { onRing });
    await first.deliver(ignored);
    firstWatch.handle(onRing.mock.calls[0]![0]);
    firstWatch.stop();

    const next = syncingClient();
    await next.deliver(ignored);
    const reload = watchHeard(next.mx);
    await next.deliver(ringIn(roomId, '$fresh', NOW));
    expect(reload.heard).toEqual(['ring $fresh']);

    const other = syncingClient([], '@other:example.org');
    const otherWatch = watchHeard(other.mx);
    await other.deliver(ignored);
    expect(otherWatch.heard).toEqual(['ring $ignored']);
    otherWatch.stop();

    vi.setSystemTime(NOW + 30_000);
    await next.deliver(ringIn(roomId, '$after-expiry', Date.now()));
    expect(reload.heard).toEqual(['ring $fresh', 'ring $after-expiry']);
    expect(sessionStorage.length).toBe(0);
    reload.stop();
  });

  it('remembers a same-room connection before clearing, but not empty memberships or plain expiry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { mx, memberships, session } = syncingClient();
    const roomId = '!direct:example.org';
    const key = `mindroom.call.handledRings:${ME}`;
    const onRing = vi.fn();
    const onCleared = vi.fn((id: string) => {
      if (id === '$answered')
        expect(sessionStorage.getItem(key)).toBe(`{"$answered":${NOW + 30_000}}`);
      else expect(sessionStorage.getItem(key)).not.toContain('$fresh');
    });
    const watcher = watchRings(mx, { onRing, onCleared });
    const live = (id: string) => {
      mx.emit(RoomEvent.Timeline, ringIn(roomId, id, Date.now()), undefined, false, false, {
        liveEvent: true,
      });
      return vi.advanceTimersByTimeAsync(0);
    };
    try {
      await live('$answered');
      expect(onRing).toHaveBeenCalledOnce();
      expect(memberships).toHaveLength(0);
      watcher.setConnectedRoom('!another:example.org');
      expect(onCleared).not.toHaveBeenCalled();
      expect(sessionStorage.length).toBe(0);
      watcher.setConnectedRoom(roomId);
      expect(onCleared.mock.calls).toEqual([['$answered']]);
      watcher.setConnectedRoom(undefined);
      await live('$fresh');
      expect(onRing).toHaveBeenCalledTimes(2);
      expect(session.listenerCount(MatrixRTCSessionEvent.MembershipsChanged)).toBe(1);
      session.emit(MatrixRTCSessionEvent.MembershipsChanged, [], []);
      expect(onCleared.mock.calls).toEqual([['$answered']]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(onCleared.mock.calls).toEqual([['$answered'], ['$fresh']]);
      expect(session.listenerCount(MatrixRTCSessionEvent.MembershipsChanged)).toBe(0);
    } finally {
      watcher.stop();
    }
  });

  it('still rings when the browser blocks access to session storage', async () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new DOMException('Storage blocked', 'SecurityError');
      },
      setItem: () => {
        throw new DOMException('Storage blocked', 'SecurityError');
      },
    });
    const { mx, deliver } = syncingClient();
    const onRing = vi.fn<(ring: IncomingRing) => void>();
    const watcher = watchRings(mx, { onRing });
    await deliver(notification({}, '@caller:example.org', Date.now()));
    expect(onRing).toHaveBeenCalledOnce();
    watcher.handle(onRing.mock.calls[0]![0]);
    watcher.stop();
  });

  it('keeps the displayed group ring until the observed call empties, even after the caller leaves', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW + 1000);
    const alice = '@alice:example.org';
    const bob = '@bob:example.org';
    const carol = '@carol:example.org';
    const { mx, deliver, memberships, session, state } = syncingClient([], carol);
    const member = (userId: string) => ({ userId, createdTs: () => NOW, isExpired: () => false });
    const ring = notification(
      { 'm.relates_to': { rel_type: 'm.reference', event_id: '$alice-membership' } },
      alice
    );
    const settle = (users: string[]) => {
      const previous = [...memberships];
      memberships.splice(0, memberships.length, ...users.map(member));
      session.emit(MatrixRTCSessionEvent.MembershipsChanged, previous, memberships);
    };
    const { heard, stop } = watchHeard(mx);
    try {
      settle([alice]);
      await deliver(ring);
      expect(heard).toEqual(['ring $ring']);
      settle([alice, bob]);
      const withdrawal = new MatrixEvent({
        type: EventType.GroupCallMemberPrefix,
        room_id: ring.getRoomId(),
        event_id: '$alice-withdrawal',
        state_key: `_${alice}_DEVICE_m.call`,
        sender: alice,
        origin_server_ts: NOW + 1000,
        content: {},
        unsigned: { replaces_state: '$alice-membership' },
      });
      state.push(withdrawal);
      mx.emit(RoomStateEvent.Events, withdrawal);
      expect(heard).toEqual(['ring $ring']);
      settle([bob]);
      expect(heard).toEqual(['ring $ring']);
      expect(sessionStorage.length).toBe(0);
      settle([]);
      expect(heard).toEqual(['ring $ring', 'cleared $ring']);
    } finally {
      stop();
    }

    // Replay only the ring, without the withdrawal, on a new watcher for Carol.
    const replay = syncingClient([], carol);
    await replay.deliver(ring);
    const reload = watchHeard(replay.mx);
    try {
      await replay.deliver(ringIn('!direct:example.org', '$fresh', Date.now()));
      expect(reload.heard).toEqual(['ring $fresh']);
    } finally {
      reload.stop();
    }
  });

  it('does not announce an answered ring or a ring with a confirmed caller withdrawal', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW + 1000);
    const roomId = '!direct:example.org';
    const { mx, deliver, memberships, state } = syncingClient();
    const { heard, stop } = watchHeard(mx);
    memberships.push({ userId: ME, createdTs: () => NOW, isExpired: () => false });
    await deliver(ringIn(roomId, '$answered', NOW));
    memberships.length = 0;
    state.push(
      new MatrixEvent({
        type: EventType.GroupCallMemberPrefix,
        room_id: roomId,
        event_id: '$withdrawn',
        state_key: '_@caller:example.org_DEVICE_m.call',
        sender: '@caller:example.org',
        origin_server_ts: NOW + 500,
        content: {},
        unsigned: { replaces_state: '$caller-membership' },
      })
    );
    const ended = ringIn(roomId, '$ended', NOW);
    await deliver(
      new MatrixEvent({
        ...ended.event,
        content: {
          ...ended.getContent(),
          'm.relates_to': { rel_type: 'm.reference', event_id: '$caller-membership' },
        },
      })
    );
    await deliver(ringIn(roomId, '$fresh', NOW + 1000));

    expect(heard).toEqual(['ring $fresh']);
    stop();
  });

  it.each([false, true])('keeps an ended ring quiet (retried=%s)', async (retried) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const redialAt = retried ? NOW + 1001 : NOW + 1000;
    vi.setSystemTime(redialAt);
    const { mx, deliver, memberships, state } = syncingClient();
    const sender = '@caller:example.org';
    const callMember = (id: string, ts: number, previous?: string) =>
      new MatrixEvent({
        type: EventType.GroupCallMemberPrefix,
        room_id: '!direct:example.org',
        event_id: id,
        state_key: `_${sender}_DEVICE_m.call`,
        sender,
        origin_server_ts: ts,
        content: id === '$withdrawn' ? {} : { device_id: 'DEVICE' },
        unsigned: { replaces_state: previous },
      });
    const ring = (parent: string, ts: number, sentAt = ts) =>
      notification(
        { 'm.relates_to': { rel_type: 'm.reference', event_id: parent }, sender_ts: sentAt },
        sender,
        ts
      );

    await deliver(callMember('$first', NOW));
    if (!retried) await deliver(ring('$first', NOW));
    await deliver(callMember('$withdrawn', NOW + 1000, '$first'));
    if (retried) await deliver(ring('$first', redialAt, NOW));
    const redial = callMember('$redial', redialAt, '$withdrawn');
    await deliver(redial);
    state.push(redial);
    memberships.push({ userId: sender, createdTs: () => redial.getTs(), isExpired: () => false });

    const { heard, stop } = watchHeard(mx);
    try {
      // The withdrawal shares the fresh ring's state key, but not its parent.
      const fresh = new MatrixEvent({ ...ring('$redial', redialAt).event, event_id: '$fresh' });
      await deliver(fresh);
      expect(heard).toEqual(['ring $fresh']);
    } finally {
      stop();
    }
  });

  it.each([
    { evidence: 'current state only', bobPresent: true, handled: false, rings: true },
    { evidence: 'loaded timeline only', bobPresent: true, handled: false, rings: true },
    { evidence: 'current state only', bobPresent: false, handled: false, rings: false },
    { evidence: 'current state only', bobPresent: true, handled: true, rings: false },
  ])(
    'catches up to a group ring ($evidence, Bob=$bobPresent, handled=$handled)',
    async ({ evidence, bobPresent, handled, rings }) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(NOW + 1000);
      const alice = '@alice:example.org';
      const bob = '@bob:example.org';
      const carol = '@carol:example.org';
      const { mx, deliver, memberships, state } = syncingClient([], carol);
      const ring = notification(
        { 'm.relates_to': { rel_type: 'm.reference', event_id: '$alice-membership' } },
        alice
      );
      const withdrawal = new MatrixEvent({
        type: EventType.GroupCallMemberPrefix,
        room_id: ring.getRoomId(),
        event_id: '$alice-withdrawal',
        state_key: `_${alice}_DEVICE_m.call`,
        sender: alice,
        origin_server_ts: NOW + 1000,
        content: {},
        unsigned: { replaces_state: '$alice-membership' },
      });
      await deliver(ring);
      if (evidence === 'loaded timeline only') await deliver(withdrawal);
      else state.push(withdrawal);
      if (bobPresent)
        memberships.push({ userId: bob, createdTs: () => NOW, isExpired: () => false });
      if (handled)
        sessionStorage.setItem(`mindroom.call.handledRings:${carol}`, `{"$ring":${NOW + 30_000}}`);

      const { heard, stop } = watchHeard(mx);
      try {
        await deliver(ringIn('!direct:example.org', '$fresh', Date.now()));
        expect(heard).toEqual(rings ? ['ring $ring', 'ring $fresh'] : ['ring $fresh']);
      } finally {
        stop();
      }
    }
  );

  it('reads each event once, whether sync delivered it before or after it started', async () => {
    const { mx, deliver } = syncingClient();
    await deliver(ringIn('!a:example.org', '$before', Date.now()));
    const { heard, stop } = watchHeard(mx);
    await deliver(ringIn('!b:example.org', '$after', Date.now()));

    expect(heard).toEqual(['ring $before', 'ring $after']);
    stop();
  });
});

describe('chooseCallNotify', () => {
  it('rings direct rooms and rooms with two or three joined members, and notifies larger ones', () => {
    expect(MAX_RING_JOINED_MEMBERS).toBe(3);
    expect(chooseCallNotify({ peopleInCall: 0, direct: true, joinedMembers: 2 })).toBe('ring');
    expect(chooseCallNotify({ peopleInCall: 0, direct: true, joinedMembers: 5 })).toBe('ring');
    expect(chooseCallNotify({ peopleInCall: 0, direct: false, joinedMembers: 2 })).toBe('ring');
    expect(chooseCallNotify({ peopleInCall: 0, direct: false, joinedMembers: 3 })).toBe('ring');
    expect(chooseCallNotify({ peopleInCall: 0, direct: false, joinedMembers: 4 })).toBe(
      'notification'
    );
    expect(chooseCallNotify({ peopleInCall: 0, direct: false, joinedMembers: 1 })).toBe(
      'notification'
    );
    expect(chooseCallNotify({ peopleInCall: 1, direct: true, joinedMembers: 2 })).toBeUndefined();
  });
});
