// What a reload of this page would lose. A part of the app that could not load offers Retry, which
// may reload the page (src/app/ui/partRetry.ts); the account's providers (ClientRoot.tsx) hand
// this check to it, since the part's view sits below the domains that hold the state.

import { EventStatus, type MatrixClient, type MatrixEvent, type Room } from 'matrix-js-sdk';
import type { createStore } from 'jotai';
import { isCallLive } from '../calls/callStore';
import { instructionMicAtom } from '../composer/capture/liveCapture';
import { wasUnsentMessageKept } from '../matrix/client/unsentMessages';
import { composersHoldUnsavedWork } from '../composer/roomInputDrafts';
import { hasOpenMessageEdits } from '../messages/edit/useMessageEditDraft';
import { meetingCapturePending } from '../lib/meetingCaptureTypes';

type JotaiStore = ReturnType<typeof createStore>;

/** Local echoes a reload drops: not yet at the server, or failed and waiting for a resend. */
const UNSENT_STATUSES = new Set<EventStatus | null>([
  EventStatus.ENCRYPTING,
  EventStatus.QUEUED,
  EventStatus.SENDING,
  EventStatus.NOT_SENT,
]);

const holdsUnsentMessages = (room: Room, userId: string | null): boolean => {
  const isUnsent = (event: MatrixEvent) =>
    UNSENT_STATUSES.has(event.status) &&
    !(event.status === EventStatus.NOT_SENT && userId && wasUnsentMessageKept(event, userId));
  return (
    room.getLiveTimeline().getEvents().some(isUnsent) ||
    room.getThreads().some((thread) => thread.liveTimeline.getEvents().some(isUnsent))
  );
};

/**
 * Whether a reload would lose something: a live call, meeting capture or its drain, a file
 * being uploaded, an unsent message, or composer state that lives only in memory (staged files,
 * a reply target, a voice message). Without a client (fixtures) skip the Matrix check.
 */
export const reloadWouldLoseWork = (store: JotaiStore, mx: MatrixClient | undefined): boolean =>
  isCallLive(store) ||
  hasOpenMessageEdits() ||
  store.get(instructionMicAtom) !== undefined ||
  meetingCapturePending() ||
  composersHoldUnsavedWork(store) ||
  (mx !== undefined &&
    (mx.getCurrentUploads().length > 0 ||
      mx.getRooms().some((room) => holdsUnsentMessages(room, mx.getUserId()))));
