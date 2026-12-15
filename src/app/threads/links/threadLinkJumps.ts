import {
  endpointKey,
  type LinkEvidence,
  type ThreadEndpoint,
} from '../../event-store/thread-links/threadLinkEvidence';

export type ThreadLinkJump = { other: ThreadEndpoint; item: LinkEvidence };

export const originReasonKey = (kind: 'started' | 'sent', outgoing: boolean) =>
  kind === 'started' ? (outgoing ? 'started' : 'startedFrom') : outgoing ? 'sent' : 'sentFrom';

/** One touch target per counterpart, kind and destination; keep all its directions. */
export function distinctThreadLinkJumps(jumps: readonly ThreadLinkJump[]) {
  const counts = new Map<string, number>();
  const distinct = new Map<
    string,
    ThreadLinkJump & {
      directions: Set<boolean>;
      reason: string;
      ordinal: number;
    }
  >();
  for (const jump of jumps) {
    const { other, item } = jump;
    const reason = JSON.stringify([endpointKey(other), item.kind]);
    const key = JSON.stringify([reason, item.there]);
    const existing = distinct.get(key);
    if (existing) {
      existing.directions.add(item.outgoing);
      continue;
    }
    const ordinal = (counts.get(reason) ?? 0) + 1;
    counts.set(reason, ordinal);
    distinct.set(key, {
      ...jump,
      directions: new Set([item.outgoing]),
      reason,
      ordinal,
    });
  }
  return [...distinct].map(([key, { reason, ordinal, directions, ...jump }]) => ({
    ...jump,
    key,
    directions: [true, false].filter((direction) => directions.has(direction)),
    ordinal: (counts.get(reason) ?? 0) > 1 ? ordinal : undefined,
  }));
}
