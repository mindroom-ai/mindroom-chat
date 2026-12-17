import type { MatrixClient, Room } from 'matrix-js-sdk';
import {
  getBundledThreadPreviews,
  type ThreadBundleEvidence,
} from '../../event-store/threads/threadBundledPreviews';
import { resolveThreadRevision } from '../../event-store/threads/threadRevision';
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
  const unopened = projection && threadId ? room.getThread?.(threadId) : undefined;
  // On a bundle-only Activity click, recover the first page unless sync already has an answer.
  if (
    unopened &&
    !unopened.initialEventsFetched &&
    !room.findEventById?.(eventId) &&
    !readRoomQuestionAnswer(room, question, viewerId)
  ) {
    await unopened.initialize();
    if (
      !unopened.initialEventsFetched ||
      mx.getRoom(room.roomId) !== room ||
      room.getThread(unopened.id) !== unopened
    )
      return 'stale';
  }
  const { bundle } = projection ?? {};
  const thread = threadId ? room.getThread?.(threadId) : undefined;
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
  await toggleReaction(mx, { room, threadId, targetEventId: eventId, key });
  return 'sent';
};
