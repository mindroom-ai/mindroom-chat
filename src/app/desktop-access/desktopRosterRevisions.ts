import { atom, type PrimitiveAtom } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';

// Shared by incoming relay approval and any open roster. Scope invalidation to a session and agent.
const revisionsByClient = new WeakMap<MatrixClient, PrimitiveAtom<ReadonlyMap<string, number>>>();

export const desktopRosterRevisionsFor = (mx: MatrixClient) => {
  let revisions = revisionsByClient.get(mx);
  if (!revisions) {
    revisions = atom<ReadonlyMap<string, number>>(new Map());
    revisionsByClient.set(mx, revisions);
  }
  return revisions;
};
