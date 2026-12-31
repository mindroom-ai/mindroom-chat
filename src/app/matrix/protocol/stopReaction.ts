import type { MatrixEvent } from 'matrix-js-sdk';
import type { Relations } from 'matrix-js-sdk/lib/models/relations';
import { isAiRunStreaming, readReplyPhase } from './aiRun';
import { type AnnotationEntry, getActiveAnnotationsByKey } from './reactionAnnotations';
import {
  getCurrentReplyPhase,
  getEditedEvent,
  getLatestMessageContent,
  getReadableContent,
} from '../room';
import { isUnreadableYet } from '../decryptionWaits';
import { getSyncedReplyRoom } from '../client/syncedEdits';
import { isKnownRedactedEventId } from '../editEvent';
import { canReadAgentWireMetadata, getEventTrustRoomId } from './untrustedContent';

/**
 * Stop-button reaction keys the MindRoom backend attaches to streaming
 * responses: 🛑 today, ⏹️/⏹ historically (the backend's own stale-stream
 * cleanup recognizes both families).
 */
export const STOP_REACTION_KEYS: ReadonlySet<string> = new Set(['🛑', '⏹️', '⏹']);

const readStopReplyPhase = (event: MatrixEvent) => {
  const phase = getCurrentReplyPhase(event);
  if (phase) return phase;
  const content = getReadableContent(event);
  return (
    (event.isEncrypted() ? undefined : readReplyPhase(content)) ??
    (!isUnreadableYet(event) && isAiRunStreaming(content) ? 'live' : undefined)
  );
};

// Only the Stop action needs legacy status-less display metadata, not lifecycle or chip expiry.
const showsLegacyRun = (event: MatrixEvent): boolean => {
  if (isUnreadableYet(event) || event.isRedacted()) return false;
  const id = event.getId();
  if (!id || !canReadAgentWireMetadata(event.getSender(), getEventTrustRoomId(event))) return false;
  const room = getSyncedReplyRoom(event);
  const shown = getEditedEvent(id, event, room?.getUnfilteredTimelineSet?.());
  if (!shown || isKnownRedactedEventId(room, shown.getId() ?? '')) return false;
  const displayed = getLatestMessageContent(event, shown);
  return !readReplyPhase(displayed) && isAiRunStreaming(displayed);
};

/**
 * The stop button is ephemeral streaming UI carried as a durable reaction.
 * The backend redacts it after the final edit, but a client that was closed
 * at stream completion can miss that redaction forever (gappy sync does not
 * redeliver it, and the pruned reaction drops out of later /relations
 * responses entirely). The message's own edit-converged content is the
 * authoritative stream state, so a stop chip on a terminally-finished
 * message is always stale — hide it instead of trusting reaction
 * convergence.
 */
export const isStaleStopReactionKey = (
  key: string,
  targetEvent: MatrixEvent | undefined
): boolean => {
  if (!targetEvent || !STOP_REACTION_KEYS.has(key)) return false;
  const phase = readStopReplyPhase(targetEvent);
  return isUnreadableYet(targetEvent) ? phase !== 'live' : phase === 'ended';
};

export const getRenderableAnnotationsByKey = (
  relations: Relations | undefined,
  targetEvent: MatrixEvent | undefined
): AnnotationEntry[] =>
  getActiveAnnotationsByKey(relations).filter(([key]) => !isStaleStopReactionKey(key, targetEvent));

/** A 🛑 on a live reply sends Stop, even when it was not picked from the Stop chip. */
export const isStopReactionCommand = (key: string, targetEvent: MatrixEvent): boolean => {
  if (key !== '🛑') return false;
  const phase = readStopReplyPhase(targetEvent);
  return phase === 'live' || (!phase && showsLegacyRun(targetEvent));
};

/**
 * The stop button itself: the agent's 🛑 reaction on its reply while
 * that reply streams. Clicking it adds the viewer's stop reaction, which
 * stops the reply.
 */
export const isAgentStopButton = (
  key: string,
  events: readonly MatrixEvent[],
  targetEvent: MatrixEvent | undefined
): boolean =>
  !!targetEvent &&
  isStopReactionCommand(key, targetEvent) &&
  events.some((event) => event.getSender() === targetEvent.getSender());
