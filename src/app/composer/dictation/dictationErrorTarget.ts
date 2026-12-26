import type { createStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import {
  getThreadPrimarySummaryText,
  resolveThreadPrimaryPresentation,
} from '../../event-store/threads/threadPresentation';
import type { ThreadForkRef } from '../../event-store/threads/threadFork';
import { replaceMatrixUserIdsWithDisplayNames } from '../../event-store/threads/threadMessagePreview';
import { getThreadSummaryStateSnapshot } from '../../event-store/threads/threadSummaryState';
import i18n from '../../i18n/i18n';
import { createSessionId } from '../../matrix/session/sessions';
import { revealDirectionControls } from '../../ui/directional';
import {
  ALL_THREADS_SCOPE_KEY,
  detachedDictationErrorAtom,
  queuedModelSendErrorsAtom,
  type ModelSendProblem,
  type DetachedDictationError,
  parseSpaceThreadsDraftKey,
  type DetachedDictationErrorTarget,
} from '../roomInputDrafts';

const resolveThreadTitle = (
  mx: MatrixClient,
  roomId: string,
  threadId: string
): string | undefined => {
  const baseUrl = mx.getHomeserverUrl?.();
  const userId = mx.getUserId?.();
  const sessionId = baseUrl && userId ? createSessionId(baseUrl, userId) : undefined;
  const preferredSummaryInfo = getThreadSummaryStateSnapshot(sessionId, roomId).get(threadId);
  const room = mx.getRoom?.(roomId);
  if (!room || typeof room.getThread !== 'function') {
    const summary = preferredSummaryInfo?.summaryText?.trim();
    if (!summary) return undefined;
    const title = revealDirectionControls(summary);
    return typeof room?.getMember === 'function'
      ? replaceMatrixUserIdsWithDisplayNames(room, title)
      : title;
  }
  const thread = room.getThread(threadId);
  const presentation = resolveThreadPrimaryPresentation({
    room,
    thread,
    rootEvent: thread?.rootEvent ?? room.findEventById?.(threadId),
    threadRootId: threadId,
    preferredSummaryInfo,
  });
  const summaryText = presentation.summaryText?.trim() || undefined;
  const title = getThreadPrimarySummaryText({ ...presentation, summaryText }, i18n.t)?.trim();
  if (!title) return undefined;
  return typeof room.getMember === 'function'
    ? replaceMatrixUserIdsWithDisplayNames(room, title)
    : title;
};

export const resolveErrorTarget = ({
  mx,
  ownerKey,
  roomId,
  threadId,
  forkFrom,
  isHomeAsk,
}: {
  mx: MatrixClient;
  ownerKey: string;
  roomId: string;
  threadId?: string;
  forkFrom?: ThreadForkRef;
  isHomeAsk?: boolean;
}): DetachedDictationErrorTarget => {
  if (isHomeAsk) return { kind: 'home' };
  const spaceId = parseSpaceThreadsDraftKey(ownerKey);
  if (spaceId === ALL_THREADS_SCOPE_KEY) return { kind: 'allThreads' };
  if (spaceId !== undefined) {
    const name = mx.getRoom?.(spaceId)?.name?.trim();
    return {
      kind: 'spaceThreads',
      spaceId,
      spaceName: name ? revealDirectionControls(name) : undefined,
    };
  }
  if (forkFrom) {
    const threadTitle = resolveThreadTitle(mx, forkFrom.roomId ?? roomId, forkFrom.threadId);
    return { kind: 'fork', roomId, forkFrom, threadTitle };
  }
  if (threadId) {
    return {
      kind: 'thread',
      roomId,
      threadId,
      threadTitle: resolveThreadTitle(mx, roomId, threadId),
    };
  }
  // An upload can create a thread for the send, but the retry still lives in the original composer.
  return { kind: 'room', roomId };
};

type ErrorDestination = Parameters<typeof resolveErrorTarget>[0] & { roomName: string };

const detachedSendProblem = (
  kind: DetachedDictationError['kind'],
  destination: ErrorDestination
): DetachedDictationError => ({
  ownerKey: destination.ownerKey,
  roomName: destination.roomName,
  kind,
  target: resolveErrorTarget(destination),
});

export const reportDetachedSendProblem = (
  store: ReturnType<typeof createStore>,
  kind: DetachedDictationError['kind'],
  destination: ErrorDestination
): void => {
  store.set(detachedDictationErrorAtom, detachedSendProblem(kind, destination));
};

export const reportQueuedModelSendProblem = (
  store: ReturnType<typeof createStore>,
  kind: ModelSendProblem,
  destination: ErrorDestination
): void => {
  const failure = detachedSendProblem(kind, destination);
  store.set(queuedModelSendErrorsAtom, (current) =>
    new Map(current).set(failure.ownerKey, failure)
  );
};
