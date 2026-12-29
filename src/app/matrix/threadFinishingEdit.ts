import { MatrixEvent } from 'matrix-js-sdk';
import type { Thread } from 'matrix-js-sdk/lib/models/thread';
import { hasOwnTerminalStreamMetadata, readOwnReplyPhase } from './protocol/aiRun';
import { getFinishingEdit as getSyncedFinish, getSyncedEdit } from './client/syncedEdits';
import { collectMessageEdits, getLatestEdit, isReadableEdit } from './room';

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
