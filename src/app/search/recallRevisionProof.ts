import type { IEvent } from 'matrix-js-sdk';
import { recallRawEvidence } from '../event-store/cache/recallRepository';
import { sha256 } from '../lib/sha256';
import { getSameSenderBundledEdit } from '../matrix/editEvent';
import type { RecallDocument } from './recallSources';

export const recallStamp = async (value: unknown) => {
  const hash = await sha256(new TextEncoder().encode(JSON.stringify(value)));
  return btoa(String.fromCharCode(...hash));
};
export const recallRevisionProof = (
  doc: RecallDocument,
  get: (id: string) => Partial<IEvent> | undefined
) => {
  const proof = new Map<string, string>();
  for (const id of doc.sourceIds) {
    const raw = get(id);
    const evidence = recallRawEvidence(raw);
    if (evidence) proof.set(id, evidence);
    // The edit can be included in its owner's committed bundle rather than its own row.
    else if (
      raw ||
      id !== doc.revision ||
      !doc.sourceIds.some((owner) => {
        const parent = get(owner);
        return parent && getSameSenderBundledEdit(parent)?.event_id === id;
      })
    )
      return undefined;
  }
  return proof;
};
