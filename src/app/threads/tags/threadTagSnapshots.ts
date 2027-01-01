import { EventTimeline, type Room, type RoomState } from 'matrix-js-sdk';
import type { MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import {
  getAgentTrustVersion,
  isTrustedMindroomAgent,
} from '../../matrix/protocol/agentTrustStore';
import { getActiveSession } from '../../matrix/session/sessions';
import {
  aggregateThreadTagEvents,
  getDisplayTags,
  isThreadResolved,
  MINDROOM_THREAD_TAGS_EVENT,
  parsePerTagContent,
  parsePerTagStateKey,
  RESOLVED_TAG,
  type ThreadTagsContent,
} from '../../event-store/threads/threadTags';

export type ThreadTagSnapshot = {
  content: ThreadTagsContent;
  isResolved: boolean;
  /** While resolved: the server time of the resolution, not of a trusted republication. */
  resolvedTs?: number;
  displayTags: string[];
};

export const buildThreadTagSnapshot = (
  content: ThreadTagsContent,
  resolvedTs?: number
): ThreadTagSnapshot => {
  const isResolved = isThreadResolved(content);
  return {
    content,
    isResolved,
    ...(isResolved && resolvedTs !== undefined ? { resolvedTs } : {}),
    displayTags: getDisplayTags(content),
  };
};

/**
 * Use the valid per-tag record's clock, including trusted provenance, or the legacy event's time.
 */
const getResolvedTagTimes = (events: MatrixEvent[]): Map<string, number> => {
  const legacy = new Map<string, number>();
  const perTag = new Map<string, number>();
  const viewerId = getActiveSession()?.userId;
  events.forEach((event) => {
    const stateKey = event.getStateKey();
    const ts: unknown = event.getTs();
    if (typeof stateKey !== 'string' || typeof ts !== 'number') return;
    const parsed = parsePerTagStateKey(stateKey);
    if (!parsed) {
      legacy.set(stateKey, ts);
      return;
    }
    if (parsed.tagName !== RESOLVED_TAG) return;

    const sender = event.getSender();
    const content = event.getContent();
    // Ignored per-tag records must not supply the clock for a surviving legacy resolution.
    if (!sender || !parsePerTagContent(content)) return;

    const originalTs: unknown = content['io.mindroom.original_ts'];
    const resolvedTs =
      typeof originalTs === 'number' &&
      Number.isSafeInteger(originalTs) &&
      originalTs >= 0 &&
      originalTs <= ts &&
      isTrustedMindroomAgent(sender, viewerId, event.getRoomId?.())
        ? originalTs
        : ts;
    perTag.set(parsed.threadRootId, resolvedTs);
  });
  return new Map([...legacy, ...perTag]);
};

export const buildThreadTagSnapshotMap = (
  events: MatrixEvent[]
): Map<string, ThreadTagSnapshot> => {
  const snapshots = new Map<string, ThreadTagSnapshot>();
  const resolvedTimes = getResolvedTagTimes(events);

  aggregateThreadTagEvents(events).forEach((content, threadRootId) => {
    snapshots.set(threadRootId, buildThreadTagSnapshot(content, resolvedTimes.get(threadRootId)));
  });

  return snapshots;
};

// RoomState.getStateEvents() returns a new array per call, so the aggregation's
// array-identity cache never hits here. Each room state keeps its last snapshot
// map instead, reused while the same events and content objects come back. A
// redacted event always reads as empty content (a pending local redaction as a
// fresh `{}` per read), so it is compared by its redaction flag.
type RoomTagSnapshotSlot = {
  events: MatrixEvent[];
  contents: unknown[];
  trustVersion: number;
  snapshots: ReadonlyMap<string, ThreadTagSnapshot>;
};
const roomTagSnapshotSlots = new WeakMap<RoomState, RoomTagSnapshotSlot>();
const EMPTY_TAG_SNAPSHOTS: ReadonlyMap<string, ThreadTagSnapshot> = new Map();

const getTagEventContentKey = (event: MatrixEvent): unknown =>
  event.isRedacted() ? null : event.getContent();

const slotMatches = (slot: RoomTagSnapshotSlot, events: MatrixEvent[]): boolean =>
  slot.events.length === events.length &&
  events.every(
    (event, index) =>
      slot.events[index] === event && slot.contents[index] === getTagEventContentKey(event)
  );

const probeTagSnapshots = (
  roomState: RoomState | undefined,
  stateEvents: MatrixEvent[] | undefined,
  trustVersion: number
) => {
  if (!roomState || !stateEvents?.length) return EMPTY_TAG_SNAPSHOTS;
  const slot = roomTagSnapshotSlots.get(roomState);
  if (slot?.trustVersion === trustVersion && slotMatches(slot, stateEvents)) return slot.snapshots;
  return undefined;
};

/** Reuse the room's snapshots when the caller already has its tag events. */
export const getThreadTagSnapshotMapForState = (
  roomState: RoomState | undefined,
  stateEvents: MatrixEvent[] | undefined,
  trustVersion: number
): ReadonlyMap<string, ThreadTagSnapshot> => {
  const current = probeTagSnapshots(roomState, stateEvents, trustVersion);
  if (current || !roomState || !stateEvents) return current ?? EMPTY_TAG_SNAPSHOTS;

  // Bypass the aggregation's array cache when an event has changed in place.
  const snapshots = buildThreadTagSnapshotMap([...stateEvents]);
  roomTagSnapshotSlots.set(roomState, {
    events: stateEvents,
    contents: stateEvents.map(getTagEventContentKey),
    trustVersion,
    snapshots,
  });
  return snapshots;
};

const roomTagInputs = (room: Room) => {
  const state = room.getLiveTimeline().getState(EventTimeline.FORWARDS);
  return [
    state,
    state?.getStateEvents(MINDROOM_THREAD_TAGS_EVENT),
    getAgentTrustVersion(room.roomId),
  ] as const;
};

/** Shared across calls while the room's tag state is unchanged; callers must not mutate it. */
export const getRoomThreadTagSnapshotMap = (room: Room): ReadonlyMap<string, ThreadTagSnapshot> =>
  getThreadTagSnapshotMapForState(...roomTagInputs(room));

export const peekRoomThreadTagSnapshotMap = (room: Room) =>
  probeTagSnapshots(...roomTagInputs(room));
