import type { MatrixEvent } from 'matrix-js-sdk';
export { getFinishingEdit } from '../../matrix/threadFinishingEdit';

/** Include the parent so detached edits can prove their thread ownership. */
export const collectThreadReceiptEvents = (
  replies: Iterable<{ event: MatrixEvent; edit?: MatrixEvent; finish?: MatrixEvent }>
): Map<string, MatrixEvent> => {
  const edits = new Map<string, MatrixEvent>();
  for (const { event, edit, finish } of replies) {
    for (const target of [event, edit, finish]) {
      const id = target?.getId();
      if (target && id) edits.set(id, target);
    }
  }
  return edits;
};

/** Ordinary edits revise the preview without making their replies newer than other rows. */
export const getThreadReplyActivityTs = (reply: MatrixEvent, finish?: MatrixEvent): number =>
  Math.max(reply.getTs(), finish?.getTs() ?? -Infinity);
