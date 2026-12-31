import type { IEvent } from 'matrix-js-sdk';
import { getSameSenderBundledEdit } from '../../../matrix/rawEditEvent';
import { getReplacementRevision, stableSerialize } from '../../../matrix/rawEventRevision';

const plainEvidence = (raw: Partial<IEvent> | undefined) => {
  if (!raw || raw.type !== 'm.room.message' || raw.unsigned?.redacted_because) return undefined;
  return [raw.sender, raw.origin_server_ts, raw.content];
};

export const recallRawBaseEvidence = (raw: Partial<IEvent> | undefined) => {
  const base = plainEvidence(raw);
  return base ? stableSerialize(base) : undefined;
};

/** Transient proof of an input's committed revision. */
export const recallRawEvidence = (raw: Partial<IEvent> | undefined) => {
  const base = plainEvidence(raw);
  if (!raw || !base) return undefined;
  const bundled = raw.unsigned?.['m.relations']?.['m.replace'] as Partial<IEvent> | undefined;
  if (bundled && (bundled.type !== 'm.room.message' || bundled.unsigned?.redacted_because))
    return undefined;
  const edit = getSameSenderBundledEdit(raw);
  const replacement = getReplacementRevision(raw.sender, edit);
  return stableSerialize([base, replacement, edit?.content]);
};
