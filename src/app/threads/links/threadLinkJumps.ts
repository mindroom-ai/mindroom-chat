import {
  endpointKey,
  type LinkEvidence,
  type ThreadEndpoint,
} from '../../event-store/thread-links/threadLinkEvidence';

export type ThreadLinkJump = { other: ThreadEndpoint; item: LinkEvidence };

/** Keep separate reasons, but never repeat the same destination within a reason. */
export function distinctThreadLinkJumps(jumps: readonly ThreadLinkJump[]) {
  const groups = new Map<string, Set<string>>();
  const distinct = jumps.flatMap((jump) => {
    const { other, item } = jump;
    const reason = JSON.stringify([endpointKey(other), item.kind]);
    const destinations = groups.get(reason) ?? new Set<string>();
    if (destinations.has(item.there)) return [];
    destinations.add(item.there);
    groups.set(reason, destinations);
    return [
      {
        ...jump,
        key: JSON.stringify([reason, item.there]),
        destinations,
        ordinal: destinations.size,
      },
    ];
  });
  return distinct.map(({ destinations, ordinal, ...jump }) => ({
    ...jump,
    ordinal: destinations.size > 1 ? ordinal : undefined,
  }));
}
