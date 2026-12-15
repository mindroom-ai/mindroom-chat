import {
  endpointKey,
  type LinkEvidence,
  type ThreadEndpoint,
} from '../../event-store/thread-links/threadLinkEvidence';

export type ThreadLinkJump = { other: ThreadEndpoint; item: LinkEvidence };

/** One touch target per counterpart, kind and destination; keep all its directions. */
export function distinctThreadLinkJumps(jumps: readonly ThreadLinkJump[]) {
  const groups = new Map<string, Set<string>>();
  const distinct = new Map<
    string,
    ThreadLinkJump & {
      directions: Set<boolean>;
      destinations: Set<string>;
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
    const destinations = groups.get(reason) ?? new Set<string>();
    destinations.add(item.there);
    groups.set(reason, destinations);
    distinct.set(key, {
      ...jump,
      directions: new Set([item.outgoing]),
      destinations,
      ordinal: destinations.size,
    });
  }
  return [...distinct].map(([key, { destinations, ordinal, directions, ...jump }]) => ({
    ...jump,
    key,
    directions: [true, false].filter((direction) => directions.has(direction)),
    ordinal: destinations.size > 1 ? ordinal : undefined,
  }));
}
