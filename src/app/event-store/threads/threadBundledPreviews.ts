import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { resolveThreadRevision } from './threadRevision';
import { isRecord as object } from '../../lib/isRecord';
import {
  getRootThreadBundle,
  readPlaintextThreadBundleEvent,
  type BundleKey,
} from '../../matrix/threadBundleEvent';
import { getSameSenderBundledEdit } from '../../matrix/editEvent';
import { isFoldedSecretRequestEvent } from '../../matrix/protocol/secretRequestPreview';
import { getNoticeTitle, pickLatestThreadSummaryInfo } from '../../matrix/protocol/threadSummary';

export { getRootThreadBundle } from '../../matrix/threadBundleEvent';

/** Detached summaries must not outlive a lower, confirmed reply boundary. */
export type ThreadBundleEvidence = {
  bundle: unknown;
  through?: number;
  sdkReply?: MatrixEvent;
};

/** Detached presentation events: reading a bundle must not load a thread or advance receipts. */
export const getBundledThreadPreviews = (
  room: Room,
  root: MatrixEvent | undefined,
  evidence?: ThreadBundleEvidence
): {
  title?: MatrixEvent;
  /** Another valid title whose notice or edit has a distinct redaction identity. */
  fallbackTitle?: MatrixEvent;
  reply?: MatrixEvent;
  source?: ThreadBundleEvidence;
  /** The bundle's own latest thread event and its revision time: when the server sorted it. */
  latest?: { id: string; ts: number };
} => {
  const source = evidence ? { source: evidence } : {};
  if (!root || root.getType?.() === 'm.room.encrypted' || room.hasEncryptionStateEvent?.())
    return source;
  const rootId = root.getId();
  const bundle = evidence ? evidence.bundle : getRootThreadBundle(root);
  if (!rootId) return source;

  const read = (from: unknown, key: BundleKey) =>
    readPlaintextThreadBundleEvent(room, rootId, from, key);
  let title = read(bundle, 'io.mindroom.title');
  let fallbackTitle: MatrixEvent | undefined;
  if (!evidence) {
    const server = room.getThread?.(rootId)?.serverThreadSummary;
    const listed = server === bundle ? undefined : read(server, 'io.mindroom.title');
    if (!title) title = listed;
    else if (listed && listed !== title) {
      const rootInfo = getNoticeTitle(room, rootId, title, true);
      const listedInfo = getNoticeTitle(room, rootId, listed, true);
      const distinct =
        rootInfo &&
        listedInfo &&
        (rootInfo.eventId !== listedInfo.eventId ||
          rootInfo.replacingEventId !== listedInfo.replacingEventId);
      if (listedInfo && pickLatestThreadSummaryInfo(rootInfo, listedInfo) === listedInfo) {
        if (distinct) fallbackTitle = title;
        title = listed;
      } else if (distinct) {
        fallbackTitle = listed;
      }
    }
  }
  const latest = object(bundle) ? bundle.latest_event : undefined;
  const editTs = object(latest) ? getSameSenderBundledEdit(latest)?.origin_server_ts : undefined;
  const latestTs =
    object(latest) && typeof latest.origin_server_ts === 'number'
      ? Math.max(latest.origin_server_ts, typeof editTs === 'number' ? editTs : -Infinity)
      : undefined;
  const extended = read(bundle, 'io.mindroom.latest_reply');
  const id = extended?.getId();
  // The extension chooses the conversational reply. Either slot can carry its newest edit.
  const reply =
    id && object(latest) && latest.event_id === id
      ? resolveThreadRevision(room, id, [extended, read(bundle, 'latest_event')])?.event
      : (extended ?? (evidence && read(bundle, 'latest_event')));
  return {
    ...source,
    title,
    ...(fallbackTitle && { fallbackTitle }),
    reply: isFoldedSecretRequestEvent(reply, room.myUserId, room) ? undefined : reply,
    ...(object(latest) && typeof latest.event_id === 'string' && latestTs !== undefined
      ? { latest: { id: latest.event_id, ts: latestTs } }
      : {}),
  };
};

/** The wire summary can change without a timeline event. No SDK lookup is needed to stamp it. */
export const getBundledThreadReplyRevision = (root?: MatrixEvent) => {
  const thread = getRootThreadBundle(root);
  const reply = object(thread) ? thread['io.mindroom.latest_reply'] : undefined;
  if (!object(reply)) return undefined;
  const edit = getSameSenderBundledEdit(reply);
  const latest = object(thread) ? thread.latest_event : undefined;
  const latestEdit =
    object(latest) && latest.event_id === reply.event_id
      ? getSameSenderBundledEdit(latest)
      : undefined;
  return [
    reply.event_id,
    reply.origin_server_ts,
    edit?.event_id,
    edit?.origin_server_ts,
    latestEdit?.event_id,
    latestEdit?.origin_server_ts,
  ];
};

/**
 * When the newest revision of `event` the client holds was sent. The SDK tells the time of the
 * edit bundled with the event before that of the edit put on it, and a live edit is put on the
 * event before the cache writes it into the bundle, which no event tells of: so the newer of both.
 */
export const getThreadPreviewRevisionTs = (event: MatrixEvent): number =>
  Math.max(
    event.replacingEventDate?.()?.getTime() ?? event.getTs(),
    event.replacingEvent?.()?.getTs() ?? 0
  );
