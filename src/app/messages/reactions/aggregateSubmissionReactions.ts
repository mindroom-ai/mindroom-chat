import type { MatrixEvent } from 'matrix-js-sdk';
import type { ReactionRelations } from '../../matrix/protocol/reactionAnnotations';

export const aggregateSubmissionReactions = (
  collections: readonly (ReactionRelations | undefined)[],
  cached: readonly MatrixEvent[] = [],
  isKnownRedacted?: (id: string) => boolean
): ReactionRelations | undefined => {
  const sources = [...new Set(collections.filter((source) => source !== undefined))];
  if (!cached.length && (!sources.length || (sources.length === 1 && !isKnownRedacted)))
    return sources[0];
  return {
    on: (event, listener) => sources.forEach((source) => source.on(event, listener)),
    removeListener: (event, listener) =>
      sources.forEach((source) => source.removeListener(event, listener)),
    getSortedAnnotationsByKey: () => {
      const keys = new Map<string, Set<MatrixEvent>>();
      const ids = new Set<string>();
      const add = (key: string, reaction: MatrixEvent) => {
        const id = reaction.getId();
        if (!id || ids.has(id)) return;
        ids.add(id); // Even a redacted live copy supersedes a cached one.
        if (reaction.isRedacted() || isKnownRedacted?.(id)) return;
        const group = keys.get(key) ?? new Set<MatrixEvent>();
        group.add(reaction);
        keys.set(key, group);
      };
      for (const source of sources) {
        for (const [key, reactions] of source.getSortedAnnotationsByKey() ?? []) {
          for (const reaction of reactions) add(key, reaction);
        }
      }
      for (const reaction of cached) {
        const key = reaction.getRelation()?.key;
        if (typeof key === 'string') add(key, reaction);
      }
      return [...keys].sort((a, b) => b[1].size - a[1].size);
    },
  };
};
