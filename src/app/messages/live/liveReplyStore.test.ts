import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LiveDocs, LiveFrame, LivePendingMidTurnState } from '../../matrix/protocol/liveFrame';
import { LIVE_DOCUMENT_CAP, LIVE_REPLY_FRESHNESS_MS, LiveReplyStore } from './liveReplyStore';

const ROOM = '!room:example';
const REPLY = '$reply';
const AGENT = '@agent:example';
const SID = '1761858000123-0a1b2c3d';
const NEWER_SID = '1761858000999-0a1b2c3d';
const WAITING = '$waiting';

const docs = (md: string): LiveDocs => ({
  md,
  reasoning: '',
  tools: [],
  status: 'streaming',
  activity: '',

  segments: [],
});
const snapshot = (seq: number, md: string, sid = SID): LiveFrame => ({
  reply: REPLY,
  sid,
  seq,
  snapshot: docs(md),
});
const append = (seq: number, before: string, ins: string): LiveFrame => ({
  reply: REPLY,
  sid: SID,
  seq,
  delta: { md: { at: before.length, del: 0, ins, len: before.length + ins.length } },
});

describe('LiveReplyStore', () => {
  let store: LiveReplyStore;

  beforeEach(() => {
    vi.useFakeTimers();
    store = new LiveReplyStore();
  });

  afterEach(() => {
    store.clear();
    vi.useRealTimers();
  });

  const md = () => store.get(ROOM, REPLY)?.docs.md;
  const pending = (state: LivePendingMidTurnState, reply = REPLY): LiveFrame => ({
    reply,
    sid: SID,
    seq: 0,
    snapshot: { ...docs('Hello'), pending_mid_turn: [{ event_id: WAITING, state }] },
  });

  it('updates only the waiting message in this room, not on streamed text or repeated state', () => {
    const changed = vi.fn();
    const unrelated = vi.fn();
    store.subscribePendingMidTurn(ROOM, WAITING, changed);
    store.subscribePendingMidTurn(ROOM, '$other', unrelated);
    store.subscribePendingMidTurn('!other:example', WAITING, unrelated);
    const status = () => store.getPendingMidTurn(ROOM, WAITING);
    store.ingest(ROOM, AGENT, pending('queued'), 1000);
    expect(status()).toBe('queued');
    store.ingest(ROOM, AGENT, append(1, 'Hello', '!'), 1100);
    store.ingest(ROOM, AGENT, { ...pending('queued'), seq: 2 }, 1200);
    expect(changed).toHaveBeenCalledTimes(1);

    store.ingest(ROOM, AGENT, { ...pending('steering'), seq: 3 }, 1300);
    expect(status()).toBe('steering');
    expect(changed).toHaveBeenCalledTimes(2);
    store.ingest(
      ROOM,
      AGENT,
      { reply: REPLY, sid: SID, seq: 4, delta: { pending_mid_turn: [] } },
      1400
    );
    expect(status()).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(3);
    expect(unrelated).not.toHaveBeenCalled();
  });

  it('prefers steering across replies and falls back to queued after a drop', () => {
    store.ingest(ROOM, AGENT, pending('queued'), 1000);
    const changed = vi.fn();
    store.subscribePendingMidTurn(ROOM, WAITING, changed);
    store.ingest(ROOM, AGENT, pending('queued', '$same-status'), 1050);
    store.drop(ROOM, REPLY);
    expect(changed).not.toHaveBeenCalled();
    store.ingest(ROOM, AGENT, pending('steering', '$other-reply'), 1100);
    expect(store.getPendingMidTurn(ROOM, WAITING)).toBe('steering');
    store.drop(ROOM, '$other-reply');
    expect(store.getPendingMidTurn(ROOM, WAITING)).toBe('queued');
  });

  it.each(['drop', 'expiry', 'clear'])('removes the waiting status on %s', (cause) => {
    store.ingest(ROOM, AGENT, pending('queued'), Date.now());
    const changed = vi.fn();
    store.subscribePendingMidTurn(ROOM, WAITING, changed);
    if (cause === 'drop') store.drop(ROOM, REPLY);
    else if (cause === 'expiry') vi.advanceTimersByTime(LIVE_REPLY_FRESHNESS_MS);
    else store.clear();
    expect(store.getPendingMidTurn(ROOM, WAITING)).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('creates an entry from a snapshot', () => {
    store.ingest(ROOM, AGENT, snapshot(0, 'Hello'), 1000);

    expect(store.get(ROOM, REPLY)).toEqual({
      sender: AGENT,
      sid: SID,
      seq: 0,
      docs: docs('Hello'),
      lastFrameAt: 1000,
      stale: false,
    });
  });

  it('ignores a delta for a reply it has no snapshot of', () => {
    store.ingest(ROOM, AGENT, append(1, 'Hello', '!'), 1000);

    expect(store.get(ROOM, REPLY)).toBeUndefined();
  });

  it('applies deltas in order', () => {
    store.ingest(ROOM, AGENT, snapshot(0, 'Hello'), 1000);
    store.ingest(ROOM, AGENT, append(1, 'Hello', ','), 1100);
    store.ingest(ROOM, AGENT, append(2, 'Hello,', ' world'), 1200);

    expect(store.get(ROOM, REPLY)).toMatchObject({
      seq: 2,
      docs: docs('Hello, world'),
      lastFrameAt: 1200,
      stale: false,
    });
  });

  it('marks the entry stale after a gap and keeps its last documents', () => {
    store.ingest(ROOM, AGENT, snapshot(0, 'Hello'), 1000);
    store.ingest(ROOM, AGENT, append(2, 'Hello,', ' world'), 1100);

    expect(store.get(ROOM, REPLY)).toMatchObject({ seq: 0, docs: docs('Hello'), stale: true });
  });

  it('marks the entry stale when a splice does not fit its document', () => {
    store.ingest(ROOM, AGENT, snapshot(0, 'Hello'), 1000);
    store.ingest(ROOM, AGENT, append(1, 'Hello there', '!'), 1100);

    expect(store.get(ROOM, REPLY)).toMatchObject({ docs: docs('Hello'), stale: true });
  });

  it('ignores deltas while stale until a newer snapshot', () => {
    store.ingest(ROOM, AGENT, snapshot(0, 'Hello'), 1000);
    store.ingest(ROOM, AGENT, append(2, 'Hello,', ' world'), 1100);
    store.ingest(ROOM, AGENT, append(1, 'Hello', ','), 1200);
    expect(store.get(ROOM, REPLY)).toMatchObject({ docs: docs('Hello'), stale: true });

    store.ingest(ROOM, AGENT, snapshot(3, 'Hello, world!'), 1300);
    store.ingest(ROOM, AGENT, append(4, 'Hello, world!', '?'), 1400);

    expect(store.get(ROOM, REPLY)).toMatchObject({
      seq: 4,
      docs: docs('Hello, world!?'),
      stale: false,
    });
  });

  it('ignores older and duplicate frames', () => {
    store.ingest(ROOM, AGENT, snapshot(3, 'Newest'), 1000);
    store.ingest(ROOM, AGENT, snapshot(3, 'Duplicate'), 1100);
    store.ingest(ROOM, AGENT, snapshot(2, 'Older'), 1200);
    store.ingest(ROOM, AGENT, append(3, 'Newest', '!'), 1300);

    expect(store.get(ROOM, REPLY)).toMatchObject({
      seq: 3,
      docs: docs('Newest'),
      lastFrameAt: 1000,
    });
  });

  it('lets a newer publisher generation replace the entry with its first snapshot', () => {
    store.ingest(ROOM, AGENT, snapshot(9, 'First run'), 1000);
    store.ingest(ROOM, AGENT, snapshot(0, 'Restarted', NEWER_SID), 1100);
    store.ingest(ROOM, AGENT, snapshot(10, 'Old publisher'), 1200);

    expect(store.get(ROOM, REPLY)).toMatchObject({ sid: NEWER_SID, seq: 0 });
    expect(md()).toBe('Restarted');
  });

  it('ignores frames from a sender other than the entry sender', () => {
    store.ingest(ROOM, AGENT, snapshot(0, 'Hello'), 1000);
    store.ingest(ROOM, '@mallory:example', snapshot(5, 'Forged'), 1100);

    expect(store.get(ROOM, REPLY)).toMatchObject({ sender: AGENT, docs: docs('Hello') });
  });

  it('marks the entry stale when a document grows past the cap', () => {
    store.ingest(ROOM, AGENT, snapshot(0, 'Hello'), 1000);
    store.ingest(ROOM, AGENT, append(1, 'Hello', 'x'.repeat(LIVE_DOCUMENT_CAP)), 1100);

    expect(store.get(ROOM, REPLY)).toMatchObject({ docs: docs('Hello'), stale: true });
  });

  it('ignores a first snapshot past the cap', () => {
    store.ingest(ROOM, AGENT, snapshot(0, 'x'.repeat(LIVE_DOCUMENT_CAP + 1)), 1000);

    expect(store.get(ROOM, REPLY)).toBeUndefined();
  });

  it('counts the frames that apply in each room', () => {
    store.ingest(ROOM, AGENT, snapshot(0, 'Hello'), 1000);
    store.ingest(ROOM, AGENT, append(1, 'Hello', '!'), 1100);
    store.ingest(ROOM, AGENT, append(1, 'Hello', '!'), 1200);
    store.ingest(ROOM, AGENT, append(3, 'Hello!', '?'), 1300);
    store.ingest('!other:example', AGENT, snapshot(0, 'Other'), 1000);

    expect(store.frameCountFor(ROOM)).toBe(2);
    expect(store.frameCountFor('!other:example')).toBe(1);
    expect(store.frameCountFor('!quiet:example')).toBe(0);
  });

  it('reports only applied frames for replies drawn by the surface', () => {
    const matchesReply = (id: string) => id === REPLY;
    store.ingest(ROOM, AGENT, snapshot(0, 'Placeholder'), 1000);
    store.ingest(ROOM, AGENT, { ...snapshot(0, 'Neighbor'), reply: '$neighbor' }, 1000);
    store.ingest('!other:example', AGENT, snapshot(0, 'Other room'), 1000);
    store.ingest(ROOM, AGENT, snapshot(0, 'Duplicate'), 1100);
    expect(store.frameCountFor(ROOM)).toBe(2);
    expect(store.frameCountFor(ROOM, matchesReply)).toBe(1);
    store.ingest(ROOM, AGENT, snapshot(1, 'New frame'), 1200);
    expect(store.frameCountFor(ROOM, matchesReply)).toBe(3);
    store.drop(ROOM, REPLY);
    expect(store.get(ROOM, REPLY)).toBeUndefined();
    expect(store.frameCountFor(ROOM, matchesReply)).toBe(3);
    vi.advanceTimersByTime(LIVE_REPLY_FRESHNESS_MS);
    expect(store.frameCountFor(ROOM, matchesReply)).toBe(0);
  });

  it('short-circuits hasFrameSince in O(1) and only checks replies newer than since', () => {
    const matchesReply = vi.fn((id: string) => id === REPLY);
    // Unrelated stream finishes and drops, leaving its retained watermark in replyFrames.
    store.ingest(ROOM, AGENT, { ...snapshot(0, 'Unrelated'), reply: '$other' }, 1000);
    store.drop(ROOM, '$other');
    // Another room receives a frame later.
    store.ingest(
      '!other:example',
      AGENT,
      { ...snapshot(0, 'Other room'), reply: '$foreign' },
      1050
    );

    const since = store.frameCountFor(ROOM);
    expect(since).toBe(1);

    // O(1) room-counter short-circuit: no newer frame in ROOM -> 0 predicate calls.
    expect(store.hasFrameSince(ROOM, since, matchesReply)).toBe(false);
    expect(matchesReply).not.toHaveBeenCalled();

    // Unrelated reply gets a newer frame: skips frame <= since and only inspects the newer reply.
    store.ingest(ROOM, AGENT, { ...snapshot(0, 'Unrelated 2'), reply: '$other-2' }, 1100);
    expect(store.hasFrameSince(ROOM, since, matchesReply)).toBe(false);
    expect(matchesReply.mock.calls).toEqual([['$other-2']]);

    // Matching reply gets a newer frame: returns true and still skips retained frame <= since.
    matchesReply.mockClear();
    store.ingest(ROOM, AGENT, snapshot(0, 'Matching'), 1200);
    expect(store.hasFrameSince(ROOM, since, matchesReply)).toBe(true);
    expect(matchesReply).not.toHaveBeenCalledWith('$other');
    expect(matchesReply).toHaveBeenCalledWith(REPLY);

    // Unfiltered check uses the room counter directly.
    expect(store.hasFrameSince(ROOM, since)).toBe(true);
    expect(store.hasFrameSince(ROOM, store.frameCountFor(ROOM))).toBe(false);
  });

  it('expires an entry after its last frame and tells subscribers', () => {
    const listener = vi.fn();
    store.subscribe(ROOM, REPLY, listener);
    store.ingest(ROOM, AGENT, snapshot(0, 'Hello'), Date.now());
    vi.advanceTimersByTime(LIVE_REPLY_FRESHNESS_MS - 1000);
    store.ingest(ROOM, AGENT, append(1, 'Hello', '!'), Date.now());
    listener.mockClear();

    vi.advanceTimersByTime(LIVE_REPLY_FRESHNESS_MS - 1);
    expect(store.get(ROOM, REPLY)).toBeDefined();
    expect(listener).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(store.get(ROOM, REPLY)).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('tells only the subscribers of the changed reply', () => {
    const listener = vi.fn();
    const other = vi.fn();
    const unsubscribe = store.subscribe(ROOM, REPLY, listener);
    store.subscribe(ROOM, '$other', other);

    store.ingest(ROOM, AGENT, snapshot(0, 'Hello'), 1000);
    unsubscribe();
    store.ingest(ROOM, AGENT, append(1, 'Hello', '!'), 1100);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });

  it('drops one entry', () => {
    const listener = vi.fn();
    store.ingest(ROOM, AGENT, snapshot(0, 'Hello'), 1000);
    store.subscribe(ROOM, REPLY, listener);

    store.drop(ROOM, REPLY);

    expect(store.get(ROOM, REPLY)).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(LIVE_REPLY_FRESHNESS_MS);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('clears every entry', () => {
    store.ingest(ROOM, AGENT, snapshot(0, 'Hello'), 1000);
    store.ingest('!other:example', AGENT, snapshot(0, 'Other'), 1000);

    store.clear();

    expect(store.get(ROOM, REPLY)).toBeUndefined();
    expect(store.get('!other:example', REPLY)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
});
