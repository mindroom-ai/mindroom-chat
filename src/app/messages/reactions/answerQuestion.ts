import { RelationType, type MatrixClient, type Room } from 'matrix-js-sdk';
import { hasLoadedFirstThreadPage } from '../../event-store/sdk/threadBootstrapSdk';
import {
  getBundledThreadPreviews,
  type ThreadBundleEvidence,
} from '../../event-store/threads/threadBundledPreviews';
import { resolveThreadRevision } from '../../event-store/threads/threadRevision';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import {
  readLiveQuestion,
  readRoomQuestionAnswer,
  type LiveQuestion,
} from '../../matrix/protocol/interactiveQuestion';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { toggleReaction } from './reactionToggle';

export type AnswerQuestionResult = 'sent' | 'answered' | 'stale';

/** React only to the displayed question, unless someone has already answered it. */
export const answerQuestion = async (
  mx: MatrixClient,
  room: Room,
  threadId: string | undefined,
  question: LiveQuestion,
  key: string,
  /** Activity resolves from current room evidence instead of falling back to its old row copy. */
  projection?: { bundle?: ThreadBundleEvidence }
): Promise<AnswerQuestionResult> => {
  const { eventId, senderId, revisionId, event } = question.revision;
  const viewerId = mx.getUserId() ?? undefined;
  const thread = threadId ? room.getThread?.(threadId) : undefined;
  if (projection && thread && !readRoomQuestionAnswer(room, question, viewerId)) {
    const stillCurrent = () =>
      mx.getRoom(room.roomId) === room && room.getThread(thread.id) === thread;
    // A cached reply is not evidence that the SDK has reconciled this thread's first page.
    const pageLoaded = hasLoadedFirstThreadPage(thread);
    if (!pageLoaded) {
      await thread.initialize();
      if (!stillCurrent() || !hasLoadedFirstThreadPage(thread)) return 'stale';
    }
    if (pageLoaded || !readRoomQuestionAnswer(room, question, viewerId)) {
      // Pending ciphertext has not entered the SDK's typed relation collection yet.
      const pending = thread.events.flatMap((child) => {
        if (
          !child.isEncrypted() ||
          child.getSender() !== senderId ||
          child.getRoomId() !== room.roomId ||
          !child.isRelation(RelationType.Reference) ||
          child.relationEventId !== eventId
        )
          return [];
        const attempt = child.getDecryptionPromise();
        return attempt ? [attempt] : [];
      });
      if (pending.length) {
        await Promise.allSettled(pending);
        if (!stillCurrent()) return 'stale';
      }
    }
  }
  const { bundle } = projection ?? {};
  const root = thread?.rootEvent ?? (threadId ? room.findEventById?.(threadId) : undefined);
  const bundled = root && getBundledThreadPreviews(room, root).reply;
  const projected = bundle && root && getBundledThreadPreviews(room, root, bundle).reply;
  const revision = resolveThreadRevision(
    room,
    eventId,
    [
      room.findEventById?.(eventId),
      projection ? undefined : event,
      thread?.replyToEvent,
      bundled,
      bundle?.sdkReply,
      projected,
    ],
    undefined,
    thread?.timelineSet ?? room.getUnfilteredTimelineSet()
  );
  if (!revision?.event || !revision.content) return 'stale';
  const current = readLiveQuestion({
    event: revision.event,
    edit: revision.shown,
    content: revision.content,
  });
  if (
    !current ||
    current.revision.senderId !== senderId ||
    !isTrustedMindroomAgent(senderId, viewerId, room)
  )
    return 'stale';
  // A winner's numbered choice belongs to the current options, not the ones on the clicked row.
  if (readRoomQuestionAnswer(room, current, viewerId)) return 'answered';
  const { prompt } = current;
  if (
    current.revision.revisionId !== revisionId ||
    !prompt.options.some((option) => option.key === key) ||
    prompt.text !== question.prompt.text ||
    prompt.options.length !== question.prompt.options.length ||
    prompt.options.some(({ key: currentKey, label, value, selectionKey }, index) => {
      const option = question.prompt.options[index];
      return (
        option?.key !== currentKey ||
        option.label !== label ||
        option.value !== value ||
        option.selectionKey !== selectionKey
      );
    })
  )
    return 'stale';
  if (isClientDeactivated(mx)) return 'stale';
  await toggleReaction(mx, { room, threadId, targetEventId: eventId, key });
  return 'sent';
};
