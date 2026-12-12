import type { Relations, RelationsEvent } from 'matrix-js-sdk/lib/models/relations';
import type { MatrixEvent } from 'matrix-js-sdk';

export type AnnotationEntry = [string, Set<MatrixEvent>];

export const getActiveAnnotationsByKey = (
  relations: Pick<ReactionRelations, 'getSortedAnnotationsByKey'> | undefined
): AnnotationEntry[] => {
  const groupedAnnotations = relations?.getSortedAnnotationsByKey() ?? [];

  return groupedAnnotations.reduce<AnnotationEntry[]>((entries, [key, events]) => {
    if (typeof key !== 'string') return entries;

    const activeEvents = Array.from(events).filter((event) => !event.isRedacted());
    if (activeEvents.length === 0) return entries;

    entries.push([key, new Set(activeEvents)]);
    return entries;
  }, []);
};

/** A displayed reaction counts people, even when they reacted to several parts of a message. */
export const getReactionSenders = (events: Iterable<MatrixEvent>): Set<string> => {
  const senders = new Set<string>();
  for (const event of events) {
    const sender = event.getSender();
    if (sender) senders.add(sender);
  }
  return senders;
};

/** A custom reaction may have a shortcode in either of the client formats we receive. */
export const reactionShortcode = (events: Iterable<MatrixEvent>): string | undefined => {
  for (const event of events) {
    const content = event.getContent?.<Record<string, unknown>>();
    const shortcode = content?.shortcode ?? content?.['com.beeper.reaction.shortcode'];
    if (typeof shortcode === 'string' && shortcode.trim()) return shortcode;
  }
  return undefined;
};

/** A readable, subscribable annotation view. A native submission can combine several. */
export type ReactionRelations = {
  getSortedAnnotationsByKey: Relations['getSortedAnnotationsByKey'];
  on: (event: ReactionRelationEvent, listener: () => void) => unknown;
  removeListener: (event: ReactionRelationEvent, listener: () => void) => unknown;
};
type ReactionRelationEvent = RelationsEvent.Add | RelationsEvent.Remove | RelationsEvent.Redaction;
