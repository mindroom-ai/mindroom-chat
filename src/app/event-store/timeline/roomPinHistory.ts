import { RelationType, type EventTimeline, type MatrixEvent } from 'matrix-js-sdk';
import { isEventId } from '../../lib/matrixIds';
import { isRecord } from '../../lib/isRecord';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../../matrix/protocol/toolApproval';
import { POLL_START_EVENT_TYPES } from '../polls/pollProtocol';
import { reactionOrEditEvent } from '../../matrix/room';
import type { HistoricalPin } from '../../matrix/protocol/importHistory';
import { isThreadReplyEvent } from '../threads/threadUtils';
import type { TimelineEventEntry } from './roomTimelineEvents';

export const isPinnedState = (event: MatrixEvent): boolean =>
  event.getType() === 'm.room.pinned_events' && event.getStateKey() === '';

export const hasPinPredecessor = (event: MatrixEvent): boolean => {
  const { prev_content, replaces_state, prev_sender } = event.getUnsigned();
  return prev_content !== undefined || replaces_state !== undefined || prev_sender !== undefined;
};

/** The additions, or the snapshot to show without attribution if no predecessor is evident. */
export const pinUpdateTargets = (event: MatrixEvent): string[] => {
  if (!isPinnedState(event) || event.isRedacted()) return [];
  const pinned: unknown = event.getContent().pinned;
  if (!Array.isArray(pinned)) return [];
  const ids = [...new Set(pinned.filter(isEventId))];
  const prev = event.getUnsigned().prev_content;
  // A known predecessor with missing content cannot tell us what this write added.
  if (prev === undefined) return hasPinPredecessor(event) ? [] : ids;
  if (!isRecord(prev)) return [];
  const before = prev.pinned;
  if (!Array.isArray(before)) return [];
  const had = new Set(before.filter(isEventId));
  return ids.filter((id) => !had.has(id));
};

const PIN_TYPES = new Set([
  'm.room.message',
  'm.room.encrypted',
  'm.sticker',
  ...POLL_START_EVENT_TYPES,
  MINDROOM_TOOL_APPROVAL_EVENT,
]);

export const isPinMessage = (event: MatrixEvent): boolean =>
  event.getStateKey() === undefined &&
  !reactionOrEditEvent(event) &&
  PIN_TYPES.has(event.getType());

/** Insert loaded hidden anchors for pin placement only, never into the timeline rows. */
export const includeHiddenPinAnchors = (
  linkedTimelines: readonly EventTimeline[],
  rows: readonly TimelineEventEntry[],
  anchors: ReadonlySet<string>,
  classic: boolean,
  include: (event: MatrixEvent) => boolean
): MatrixEvent[] => {
  const present = new Set(rows.map(({ event }) => event.getId()));
  const merged = [...rows];
  let position = 0;
  let absoluteIndex = 0;
  for (const timeline of linkedTimelines) {
    for (const event of timeline.getEvents()) {
      const index = absoluteIndex;
      absoluteIndex += 1;
      const id = event.getId();
      if (!id || !anchors.has(id) || present.has(id) || !include(event)) continue;
      present.add(id);
      while (position < merged.length && merged[position]!.absoluteIndex < index) position += 1;
      // Classic replies in this gap were merged around visible roots, not this hidden root.
      if (classic) {
        while (position > 0) {
          const above = merged[position - 1]!.event;
          if (
            !isThreadReplyEvent(above.getId() ?? '', above.threadRootId) ||
            above.getTs() <= event.getTs()
          )
            break;
          position -= 1;
        }
      }
      merged.splice(position, 0, { event, absoluteIndex: index });
      position += 1;
    }
  }
  return merged.map(({ event }) => event);
};

/** Attach to real rows (or the leading tile), without giving a notice a receipt target. */
export const historicalPinsByRow = (
  roomId: string,
  events: readonly MatrixEvent[],
  pins: readonly HistoricalPin[],
  classic: boolean,
  isSkipped: (event: MatrixEvent) => boolean,
  canUseHiddenAnchor: (event: MatrixEvent) => boolean = () => false
): Map<string | undefined, HistoricalPin[]> => {
  const byAnchor = new Map<string, HistoricalPin[]>();
  for (const pin of pins) {
    const notes = byAnchor.get(pin.after);
    if (notes) notes.push(pin);
    else byAnchor.set(pin.after, [pin]);
  }
  const result = new Map<string | undefined, HistoricalPin[]>();
  if (!byAnchor.size) return result;
  let previousRow: string | undefined;
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    const id = event.getId();
    if (!id) continue;
    const skipped = isSkipped(event);
    if (!skipped) previousRow = id;
    const pinsHere = byAnchor.get(id);
    if (
      !pinsHere ||
      event.getRoomId() !== roomId ||
      !isPinMessage(event) ||
      event.getRelation()?.rel_type === RelationType.Thread ||
      isThreadReplyEvent(id, event.threadRootId) ||
      (skipped && !canUseHiddenAnchor(event))
    )
      continue;
    byAnchor.delete(id);
    pinsHere.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    let next = i + 1;
    let owner = previousRow;
    for (const pin of pinsHere) {
      // A Classic reply can sit between the imported root and the notice. Do not move any real
      // rows or let a notice escape the anchor's run of replies onto an unrelated page.
      if (classic) {
        while (next < events.length) {
          const reply = events[next]!;
          if (isSkipped(reply)) {
            next += 1;
            continue;
          }
          const replyId = reply.getId();
          if (
            !replyId ||
            reply.getRoomId() !== roomId ||
            !isThreadReplyEvent(replyId, reply.threadRootId) ||
            reply.getTs() > pin.at
          )
            break;
          if (isPinMessage(reply) && !reply.isRedacted()) owner = replyId;
          next += 1;
        }
      }
      const notes = result.get(owner);
      if (notes) notes.push(pin);
      else result.set(owner, [pin]);
    }
  }
  return result;
};
