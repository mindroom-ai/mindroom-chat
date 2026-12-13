import { createContext, useEffect, useMemo } from 'react';
import {
  EventStatus,
  EventType,
  MatrixEventEvent,
  MsgType,
  RelationType,
  type MatrixClient,
  type MatrixEvent,
} from 'matrix-js-sdk';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { matchesEnum } from '../../lib/matchesEnum';
import {
  RUN_ERROR_ACTION_KEY,
  readRunErrorAction,
  type AiRunErrorAction,
} from '../../matrix/protocol/aiRun';

const EMPTY_RECEIPTS: ReadonlySet<string> = new Set();
export const RunErrorReceiptsContext = createContext(EMPTY_RECEIPTS);

export const runErrorReceiptKey = (
  roomId: string,
  threadId: string | undefined,
  sourceEventId: string,
  action: AiRunErrorAction,
  runId?: string
): string => JSON.stringify([roomId, threadId, sourceEventId, action, runId]);

/** Index the loaded conversation once per timeline revision, not once per error card. */
export const useRunErrorReceipts = (
  mx: MatrixClient,
  roomId: string,
  events: readonly MatrixEvent[] | undefined,
  revision: unknown
): ReadonlySet<string> => {
  const viewerId = mx.getUserId();
  const hasEvents = events !== undefined;
  const [decrypted, repaint] = useForceUpdate();
  useEffect(() => {
    if (!viewerId || !hasEvents) return undefined;
    const onDecrypted = (event: MatrixEvent) => {
      if (
        event.getRoomId() === roomId &&
        event.getSender() === viewerId &&
        event.getOriginalContent()[RUN_ERROR_ACTION_KEY] !== undefined
      )
        repaint();
    };
    mx.on(MatrixEventEvent.Decrypted, onDecrypted);
    return () => {
      mx.removeListener(MatrixEventEvent.Decrypted, onDecrypted);
    };
  }, [hasEvents, mx, repaint, roomId, viewerId]);

  return useMemo(() => {
    void [revision, decrypted]; // SDK events can change status/content in place.
    if (!viewerId || !events?.length) return EMPTY_RECEIPTS;
    const receipts = new Set<string>();
    for (const event of events) {
      if (
        event.getSender() !== viewerId ||
        event.getRoomId() !== roomId ||
        !matchesEnum(event.getType(), EventType.RoomMessage) ||
        event.isState() ||
        event.isRedacted() ||
        (event.status !== null && event.status !== EventStatus.SENT)
      )
        continue;
      // An edit cannot mint provenance, and the original button send survives ordinary edits.
      const content = event.getOriginalContent();
      const receipt = readRunErrorAction(content[RUN_ERROR_ACTION_KEY]);
      if (!matchesEnum(content.msgtype, MsgType.Text) || !receipt) continue;
      const relation = event.getRelation();
      if (relation && (!matchesEnum(relation.rel_type, RelationType.Thread) || !relation.event_id))
        continue;
      receipts.add(
        runErrorReceiptKey(
          roomId,
          relation?.event_id,
          receipt.sourceEventId,
          receipt.action,
          receipt.runId
        )
      );
    }
    return receipts.size ? receipts : EMPTY_RECEIPTS;
  }, [decrypted, events, revision, roomId, viewerId]);
};
