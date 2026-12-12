import type { ReactionRelations } from '../../matrix/protocol/reactionAnnotations';
import { EventType, RelationType, type MatrixClient, type Room } from 'matrix-js-sdk';
import { discardFailedLocalEcho } from '../../matrix/protocol/pendingLocalEcho';

type ReactionToggle = {
  room: Room;
  /** The thread the message is in, for a reaction to a thread reply. */
  threadId?: string;
  targetEventId: string;
  key: string;
  /** The shortcode of a custom emoji, which other clients show as its name. */
  shortcode?: string;
  /** The reactions the message has, to find the user's own. */
  relations?: ReactionRelations;
  /** Sends the reaction again after taking back the user's own, as a Stop for a later run does. */
  resend?: boolean;
};

/** Active IDs for this user and key. A submission can carry the same reaction on several events. */
const ownReactionIds = (
  relations: ReactionRelations | undefined,
  key: string,
  userId: string | null
) => {
  const reactions = relations
    ?.getSortedAnnotationsByKey()
    ?.find(([annotationKey]) => annotationKey === key)?.[1];
  const ids = new Set<string>();
  for (const event of reactions ?? []) {
    const id = event.getId();
    if (id && event.getSender() === userId && !event.isRedacted()) ids.add(id);
  }
  return [...ids];
};

/**
 * Adds the user's reaction `key` to a message, or takes it back when they already reacted with
 * it. The client shows either change before the server confirms it, so when the server refuses,
 * the local echo is dropped (no reaction that only this user sees, no redaction stuck as unsent)
 * and the promise rejects for the caller to tell the user.
 */
export const toggleReaction = async (
  mx: MatrixClient,
  { room, threadId, targetEventId, key, shortcode, relations, resend }: ReactionToggle
): Promise<void> => {
  const ownIds = ownReactionIds(relations, key, mx.getUserId());
  const send = async (request: (txnId: string) => Promise<unknown>) => {
    const txnId = mx.makeTxnId();
    try {
      await request(txnId);
    } catch (error) {
      discardFailedLocalEcho(mx, room.getEventForTxnId(txnId) ?? undefined);
      throw error;
    }
  };
  if (ownIds.length) {
    await Promise.all(ownIds.map((id) => send((txnId) => mx.redactEvent(room.roomId, id, txnId))));
    if (!resend) return;
  }
  const content = {
    'm.relates_to': { rel_type: RelationType.Annotation, event_id: targetEventId, key },
    ...(shortcode ? { shortcode } : {}),
  };
  await send((txnId) =>
    mx.sendEvent(room.roomId, threadId ?? null, EventType.Reaction, content as never, txnId)
  );
};
