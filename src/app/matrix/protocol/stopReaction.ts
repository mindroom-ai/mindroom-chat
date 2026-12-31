import type { MatrixEvent } from 'matrix-js-sdk';
import type { Relations } from 'matrix-js-sdk/lib/models/relations';
import { isAiRunStreaming, readReplyPhase } from './aiRun';
import { type AnnotationEntry, getActiveAnnotationsByKey } from './reactionAnnotations';
import { getReadableContent } from '../room';
import { isUnreadableYet } from '../decryptionWaits';
import { getCurrentReplyPhase } from '../client/syncedEdits';

/**
 * Stop-button reaction keys the MindRoom backend attaches to streaming
 * responses: 🛑 today, ⏹️/⏹ historically (the backend's own stale-stream
 * cleanup recognizes both families).
 */
export const STOP_REACTION_KEYS: ReadonlySet<string> = new Set(['🛑', '⏹️', '⏹']);

type StopReplyDisplay = { content: Record<string, unknown>; edit?: MatrixEvent };

const readStopReplyPhase = (event: MatrixEvent, display?: StopReplyDisplay) => {
  const encrypted = event.isEncrypted();
  const shown = encrypted ? undefined : display;
  const phase = getCurrentReplyPhase(event, shown?.edit, shown?.content);
  if (phase) return phase;
  const content = shown?.content ?? getReadableContent(event);
  return (
    (encrypted ? undefined : readReplyPhase(content)) ??
    (!isUnreadableYet(event) && isAiRunStreaming(content) ? 'live' : undefined)
  );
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
  targetEvent: MatrixEvent | undefined,
  display?: StopReplyDisplay
): boolean => {
  if (!targetEvent || !STOP_REACTION_KEYS.has(key)) return false;
  const phase = readStopReplyPhase(targetEvent, display);
  return isUnreadableYet(targetEvent) ? phase !== 'live' : phase === 'ended';
};

export const getRenderableAnnotationsByKey = (
  relations: Relations | undefined,
  targetEvent: MatrixEvent | undefined,
  display?: StopReplyDisplay
): AnnotationEntry[] =>
  getActiveAnnotationsByKey(relations).filter(
    ([key]) => !isStaleStopReactionKey(key, targetEvent, display)
  );

/** A 🛑 on a live reply sends Stop, even when it was not picked from the Stop chip. */
export const isStopReactionCommand = (
  key: string,
  targetEvent: MatrixEvent,
  display?: StopReplyDisplay
): boolean => key === '🛑' && readStopReplyPhase(targetEvent, display) === 'live';

/**
 * The stop button itself: the agent's 🛑 reaction on its reply while
 * that reply streams. Clicking it adds the viewer's stop reaction, which
 * stops the reply.
 */
export const isAgentStopButton = (
  key: string,
  events: readonly MatrixEvent[],
  targetEvent: MatrixEvent | undefined,
  display?: StopReplyDisplay
): boolean =>
  !!targetEvent &&
  isStopReactionCommand(key, targetEvent, display) &&
  events.some((event) => event.getSender() === targetEvent.getSender());
