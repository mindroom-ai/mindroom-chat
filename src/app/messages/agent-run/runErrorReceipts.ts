import { createContext, useMemo } from 'react';
import { EventStatus, type MatrixEvent, type Room } from 'matrix-js-sdk';
import {
  RUN_ERROR_ACTION_KEY,
  readRunErrorAction,
  type AiRunErrorAction,
} from '../../matrix/protocol/aiRun';

const EMPTY_RECEIPTS: ReadonlySet<string> = new Set();
export const RunErrorReceiptsContext = createContext(EMPTY_RECEIPTS);

// Opening a thread on a room message can give that same message its own ID as a thread root.
export const runErrorReceiptKey = (
  roomId: string,
  threadId: string | undefined,
  sourceEventId: string,
  action: AiRunErrorAction,
  runId?: string
): string =>
  JSON.stringify([
    roomId,
    threadId === sourceEventId ? undefined : threadId,
    sourceEventId,
    action,
    runId,
  ]);

/** Only placed conversation history supplies receipts; the SDK lookup can only veto stale copies. */
export const useRunErrorReceipts = (
  room: Room,
  viewerId: string | null,
  events: readonly MatrixEvent[],
  revision: unknown
): ReadonlySet<string> =>
  useMemo(() => {
    void revision; // The SDK mutates loaded events in place.
    if (!viewerId) return EMPTY_RECEIPTS;
    const { roomId } = room;
    const candidates = new Map<string, string>();
    for (const event of events) {
      if (event.getSender() !== viewerId || event.getType() !== 'm.room.message') continue;
      const content = event.getOriginalContent<Record<string, unknown>>();
      const receipt = readRunErrorAction(content[RUN_ERROR_ACTION_KEY]);
      if (!receipt || content.msgtype !== 'm.text' || event.getRoomId() !== roomId) continue;
      const id = event.getId();
      if (!id?.startsWith('$') || event.isState() || event.isRedacted()) continue;
      if (event.status !== null && event.status !== EventStatus.SENT) continue;
      const relation = event.getRelation();
      if (relation && (relation.rel_type !== 'm.thread' || !relation.event_id)) continue;
      if (room.findEventById(id)?.isRedacted()) continue;
      candidates.set(
        id,
        runErrorReceiptKey(
          roomId,
          relation?.event_id,
          receipt.sourceEventId,
          receipt.action,
          receipt.runId
        )
      );
    }
    if (!candidates.size) return EMPTY_RECEIPTS;
    for (const event of events) {
      const id = event.getId();
      // A redacted copy no longer has the marker. Classic history can also hold its redaction.
      if (id && candidates.has(id) && event.getRoomId() === roomId && event.isRedacted())
        candidates.delete(id);
      if (
        event.getType() === 'm.room.redaction' &&
        event.status === null &&
        event.getRoomId() === roomId
      ) {
        const target = event.getAssociatedId();
        if (target) candidates.delete(target);
      }
    }
    return candidates.size ? new Set(candidates.values()) : EMPTY_RECEIPTS;
  }, [events, revision, room, viewerId]);
