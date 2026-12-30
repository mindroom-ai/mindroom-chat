import { MatrixEvent } from 'matrix-js-sdk';
import type { Thread } from 'matrix-js-sdk/lib/models/thread';
import { hasOwnTerminalStreamMetadata, readOwnReplyPhase } from '../../matrix/protocol/aiRun';
import {
  getFinishingEdit as getSyncedFinish,
  getSyncedEdit,
} from '../../matrix/client/syncedEdits';
import { collectMessageEdits, getLatestEdit, isReadableEdit } from '../../matrix/room';

/** The latest actual finish by the reply's sender, unless a newer revision resumed the run. */
export const getFinishingEdit = (
  reply: MatrixEvent,
  thread?: Partial<Pick<Thread, 'timelineSet'>>,
  opening?: { throughTs: number; held: MatrixEvent | undefined }
): MatrixEvent | undefined => {
  if (!(reply instanceof MatrixEvent)) return undefined;
  const replyId = reply.getId();
  if (!replyId) return undefined;
  const edits = collectMessageEdits(replyId, reply, thread?.timelineSet, getSyncedEdit(replyId));
  const syncedFinish = getSyncedFinish(reply);
  if (syncedFinish && !syncedFinish.isRedacted() && !edits.includes(syncedFinish)) {
    edits.push(syncedFinish);
  }
  if (opening?.held) edits.push(opening.held);
  const lifecycle = getLatestEdit(
    reply,
    edits.filter((edit) => {
      if (opening && (edit.status || edit.getTs() > opening.throughTs)) return false;
      if (!isReadableEdit(edit) || edit.isRedacted()) return false;
      const content = edit.getContent();
      const phase = readOwnReplyPhase(content);
      return phase === 'live' || phase === 'paused' || hasOwnTerminalStreamMetadata(content);
    })
  );
  return lifecycle && hasOwnTerminalStreamMetadata(lifecycle.getContent()) ? lifecycle : undefined;
};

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
