import { describe, expect, it, vi } from 'vitest';
import { MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import type { Room } from 'matrix-js-sdk';
import { buildThreadTagSnapshotMap, getRoomThreadTagSnapshotMap } from './threadTagSnapshots';
import { MINDROOM_THREAD_TAGS_EVENT } from '../../event-store/threads/threadTags';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';

const { viewer } = vi.hoisted(() => ({ viewer: '@alice:example.org' }));
vi.mock('../../matrix/session/sessions', () => ({
  getActiveSession: () => ({ userId: viewer }),
}));

const ISO_1 = '2026-04-04T18:00:00.000Z';
const ISO_2 = '2026-04-04T18:05:00.000Z';

const resolved = { set_by: '@bob:example.org', set_at: ISO_1 };
const resolvedKey = '["$root","Resolved"]';
const originalTsKey = 'io.mindroom.original_ts';
const agent = '@mindroom_helper:example.org';

let nextEventNumber = 0;

// Each state change is a new event with its own id, as in the SDK.
const makeTagEvent = (
  stateKey: string,
  content: Record<string, unknown>,
  ts = 1,
  sender = typeof content.set_by === 'string' ? content.set_by : '@alice:example.org'
): MatrixEvent => {
  nextEventNumber += 1;
  return new MatrixEvent({
    content,
    event_id: `$tags-${nextEventNumber}`,
    origin_server_ts: ts,
    room_id: '!room:example.org',
    sender,
    state_key: stateKey,
    type: MINDROOM_THREAD_TAGS_EVENT,
  });
};

const makeRedaction = (redacts: MatrixEvent) =>
  new MatrixEvent({
    content: {},
    event_id: `$redaction-${redacts.getId()}`,
    origin_server_ts: 2,
    redacts: redacts.getId(),
    room_id: '!room:example.org',
    sender: '@alice:example.org',
    type: 'm.room.redaction',
  });

// Like the SDK's RoomState, every read copies the current events into a new array.
const makeRoom = (initialEvents: MatrixEvent[]) => {
  let events = initialEvents;
  const roomState = { getStateEvents: () => [...events] };
  const room = {
    roomId: '!room:example.org',
    getLiveTimeline: () => ({ getState: () => roomState }),
  } as unknown as Room;
  return {
    room,
    setEvents: (next: MatrixEvent[]) => {
      events = next;
    },
  };
};

const blocked = (setAt = ISO_2) =>
  makeTagEvent(JSON.stringify(['$root', 'blocked']), { set_by: '@bob:example.org', set_at: setAt });
const urgent = () =>
  makeTagEvent('$other', { tags: { urgent: { set_by: '@alice:example.org', set_at: ISO_1 } } });

describe('buildThreadTagSnapshotMap', () => {
  const restrictions = 'com.mindroom.turn_restrictions';
  const draftReopen = { [restrictions]: { denied: [], no_tools: true } };

  it('drops the resolution clock on a draft reopen, even with legacy tags', () => {
    const reopen = makeTagEvent(resolvedKey, draftReopen, 3000);
    const tags = { resolved, blocked: { set_by: resolved.set_by, set_at: ISO_2 } };
    const legacy = makeTagEvent('$root', { tags }, 1000, resolved.set_by);

    expect(buildThreadTagSnapshotMap([reopen]).get('$root')).toBeUndefined();
    expect(buildThreadTagSnapshotMap([legacy, reopen]).get('$root')).toStrictEqual({
      isResolved: false,
      displayTags: ['blocked'],
      content: { tags: { blocked: tags.blocked } },
    });
  });

  it.each([
    { [restrictions]: { denied: [], no_tools: 1 } },
    { [restrictions]: { denied: [], no_tools: 'true' } },
    { [restrictions]: { denied: [], no_tools: false } },
    { [restrictions]: { no_tools: true } },
    { [restrictions]: { denied: ['automation:write'], no_tools: true } },
    { [restrictions]: { denied: [], no_tools: true, extra: true } },
    { ...draftReopen, extra: true },
  ])('ignores canonical near-miss %j and keeps the legacy clock', (content) => {
    const canonical = makeTagEvent(resolvedKey, content, 3000);
    const legacy = makeTagEvent('$root', { tags: { resolved } }, 1000, resolved.set_by);

    expect(buildThreadTagSnapshotMap([canonical]).get('$root')).toBeUndefined();
    expect(buildThreadTagSnapshotMap([legacy, canonical]).get('$root')).toMatchObject({
      isResolved: true,
      resolvedTs: 1000,
    });
  });

  it('keeps the canonical clock on an active resolution with draft provenance', () => {
    const canonical = makeTagEvent(resolvedKey, { ...resolved, ...draftReopen }, 3000);
    expect(buildThreadTagSnapshotMap([canonical]).get('$root')).toMatchObject({
      isResolved: true,
      resolvedTs: 3000,
    });
  });

  it('projects aggregated tag state into display/resolved snapshots', () => {
    const snapshots = buildThreadTagSnapshotMap([
      makeTagEvent('$root', {
        tags: {
          resolved: { set_by: '@alice:example.org', set_at: ISO_1 },
          urgent: { set_by: '@alice:example.org', set_at: ISO_1 },
        },
      }),
      makeTagEvent(JSON.stringify(['$root', 'blocked']), {
        set_by: '@bob:example.org',
        set_at: ISO_2,
      }),
    ]);

    expect(snapshots.get('$root')).toMatchObject({
      isResolved: true,
      displayTags: ['blocked', 'urgent'],
      content: {
        tags: {
          blocked: { set_by: '@bob:example.org', set_at: ISO_2 },
          resolved: { set_by: '@alice:example.org', set_at: ISO_1 },
          urgent: { set_by: '@alice:example.org', set_at: ISO_1 },
        },
      },
    });
  });

  it('dates a resolved thread by the server time of the event that holds its resolved tag', () => {
    const tag = { set_by: '@alice:example.org', set_at: ISO_1 };
    const snapshots = buildThreadTagSnapshotMap([
      // A legacy event holds every tag; a thread's own resolved event wins over it.
      makeTagEvent('$legacy', { tags: { resolved: tag } }, 100),
      makeTagEvent('$both', { tags: { resolved: tag } }, 100),
      makeTagEvent(JSON.stringify(['$both', 'resolved']), tag, 300),
      makeTagEvent(JSON.stringify(['$both', 'urgent']), tag, 400),
      makeTagEvent(JSON.stringify(['$open', 'urgent']), tag, 500),
    ]);

    expect(snapshots.get('$legacy')?.resolvedTs).toBe(100);
    expect(snapshots.get('$both')?.resolvedTs).toBe(300);
    expect(snapshots.get('$open')).not.toHaveProperty('resolvedTs');
  });
});

describe('getRoomThreadTagSnapshotMap', () => {
  it('keeps news after resolution visible when a trusted agent republishes the tag', () => {
    const publisher = '@helper:example.org';
    const legacy = makeTagEvent('$root', { tags: { resolved } }, 1000, resolved.set_by);
    const { room, setEvents } = makeRoom([legacy]);
    const before = getRoomThreadTagSnapshotMap(room).get('$root');
    expect(before?.resolvedTs).toBe(1000);
    expect(before?.resolvedTs).toBeLessThan(2000); // News between resolution and republication.

    setKnownMindroomAgents(viewer, new Set([publisher]));
    try {
      setEvents([
        makeTagEvent(resolvedKey, { ...resolved, [originalTsKey]: 1000 }, 3000, publisher),
      ]);
      const after = getRoomThreadTagSnapshotMap(room);
      expect(after.get('$root')).toEqual(before);
      expect(getRoomThreadTagSnapshotMap(room)).toBe(after);
    } finally {
      setKnownMindroomAgents(viewer, new Set());
    }
    expect(getRoomThreadTagSnapshotMap(room).get('$root')?.resolvedTs).toBe(3000);
  });

  it.each([
    [undefined, 3000],
    ['1000', 3000],
    [1000.5, 3000],
    [-1, 3000],
    [3001, 3000],
    [Number.MAX_SAFE_INTEGER + 1, 3000],
    [0, 0],
  ])('reads original_ts %s from a trusted publisher as %i', (originalTs, expected) => {
    const provenance = originalTs === undefined ? {} : { [originalTsKey]: originalTs };
    const event = makeTagEvent(resolvedKey, { ...resolved, ...provenance }, 3000, agent);
    expect(getRoomThreadTagSnapshotMap(makeRoom([event]).room).get('$root')?.resolvedTs).toBe(
      expected
    );
  });

  it('does not trust a forged timestamp even when set_by names a trusted agent', () => {
    const event = makeTagEvent(
      resolvedKey,
      { ...resolved, set_by: agent, [originalTsKey]: 1000 },
      3000,
      '@mindroom_helper:foreign.example'
    );
    expect(getRoomThreadTagSnapshotMap(makeRoom([event]).room).get('$root')?.resolvedTs).toBe(3000);
  });

  it('keeps the surviving legacy resolution clock when canonical content is malformed', () => {
    const legacy = makeTagEvent('$root', { tags: { resolved } }, 1000);
    const malformed = makeTagEvent(
      resolvedKey,
      { ...resolved, set_at: 'bad', [originalTsKey]: 500 },
      3000,
      agent
    );
    const { room } = makeRoom([legacy, malformed]);
    expect(getRoomThreadTagSnapshotMap(room).get('$root')?.resolvedTs).toBe(1000);
  });

  it('reuses the snapshot map while the room tag state is unchanged', () => {
    const { room } = makeRoom([blocked(), urgent()]);
    const first = getRoomThreadTagSnapshotMap(room);

    expect(getRoomThreadTagSnapshotMap(room)).toBe(first);
    expect(first.get('$root')?.displayTags).toEqual(['blocked']);
  });

  it('keeps a separate slot for every room', () => {
    // The command palette and cross-room flushes read every room in turn.
    const rooms = Array.from({ length: 12 }, () => makeRoom([blocked()]).room);
    const first = rooms.map(getRoomThreadTagSnapshotMap);

    rooms.forEach((room, index) => expect(getRoomThreadTagSnapshotMap(room)).toBe(first[index]));
  });

  it('rebuilds when an event is replaced, added, removed or reordered', () => {
    const tagEvents = [blocked(), urgent()];
    const { room, setEvents } = makeRoom(tagEvents);
    const first = getRoomThreadTagSnapshotMap(room);

    setEvents([blocked(ISO_1), tagEvents[1]!]);
    const replaced = getRoomThreadTagSnapshotMap(room);
    expect(replaced).not.toBe(first);
    expect(replaced.get('$root')?.content.tags.blocked?.set_at).toBe(ISO_1);

    setEvents([tagEvents[0]!]);
    expect(getRoomThreadTagSnapshotMap(room).has('$other')).toBe(false);

    setEvents([tagEvents[1]!, tagEvents[0]!]);
    const reordered = getRoomThreadTagSnapshotMap(room);
    expect(reordered).toEqual(first);
    expect(reordered).not.toBe(first);
  });

  it('rebuilds after an event is redacted in place', () => {
    const tagEvents = [blocked(), urgent()];
    const { room } = makeRoom(tagEvents);
    const first = getRoomThreadTagSnapshotMap(room);

    // The SDK keeps the event and its content object, stripping the keys.
    tagEvents[0]!.makeRedacted(makeRedaction(tagEvents[0]!), room);
    const redacted = getRoomThreadTagSnapshotMap(room);

    expect(redacted).not.toBe(first);
    expect(redacted.has('$root')).toBe(false);
    expect(getRoomThreadTagSnapshotMap(room)).toBe(redacted);
  });

  it('follows a pending local redaction and its reversal', () => {
    const tagEvents = [blocked(), urgent()];
    const { room } = makeRoom(tagEvents);
    const first = getRoomThreadTagSnapshotMap(room);

    tagEvents[0]!.markLocallyRedacted(makeRedaction(tagEvents[0]!));
    const redacted = getRoomThreadTagSnapshotMap(room);
    // A pending local redaction reads a fresh `{}` each time, yet still reuses the map.
    expect(redacted).not.toBe(first);
    expect(redacted.has('$root')).toBe(false);
    expect(getRoomThreadTagSnapshotMap(room)).toBe(redacted);

    tagEvents[0]!.unmarkLocallyRedacted();
    const restored = getRoomThreadTagSnapshotMap(room);
    expect(restored).not.toBe(redacted);
    expect(restored.get('$root')?.displayTags).toEqual(['blocked']);
  });

  it('shares one empty map for rooms without tag state', () => {
    const empty = getRoomThreadTagSnapshotMap(makeRoom([]).room);

    expect(getRoomThreadTagSnapshotMap(makeRoom([]).room)).toBe(empty);
    expect(empty.size).toBe(0);
  });
});
