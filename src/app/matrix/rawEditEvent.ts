import type { IEvent } from 'matrix-js-sdk';
import { isRecord } from '../lib/isRecord';

/**
 * The edit a server bundled with a raw event (`unsigned['m.relations']['m.replace']`), when the
 * event's own sender made it: only a message's sender can edit it, as our SDK patch's
 * `getServerAggregatedRelation` rules for mapped events.
 */
export const getSameSenderBundledEdit = (event: {
  sender?: unknown;
  unsigned?: unknown;
}): Partial<IEvent> | undefined => {
  const relations = isRecord(event.unsigned) ? event.unsigned['m.relations'] : undefined;
  const edit = isRecord(relations) ? relations['m.replace'] : undefined;
  return isRecord(edit) && edit.sender === event.sender ? edit : undefined;
};

/** Wire activity, including a bundled edit by the message's sender. */
export const getBundledEditActivityTs = (event: Partial<IEvent>): number => {
  const editTs = getSameSenderBundledEdit(event)?.origin_server_ts;
  const ts = event.origin_server_ts;
  return Math.max(
    ts && Number.isFinite(ts) ? ts : 0,
    editTs && Number.isFinite(editTs) ? editTs : 0
  );
};
