import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { resolveThreadRevision, threadEditRevision } from './threadRevision';
import { getSameSenderBundledEdit } from '../../matrix/editEvent';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { isFoldedSecretRequestEvent } from '../../matrix/protocol/secretRequestPreview';
import {
  getNoticeTitle,
  isThreadSummaryContent,
  isThreadSummaryEvent,
  pickLatestThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

type CachedBundledEvent = {
  roomId: string;
  rootId: string;
  title: boolean;
  content: unknown;
  unsigned: unknown;
  redactedBecause: unknown;
  replacement: unknown;
  replacementContent: unknown;
  redactedEdit: boolean;
  event: MatrixEvent | undefined;
};

// Reuse detached preview MatrixEvents across overview rebuilds for unchanged raw bundle entries;
// redaction, room encryption, and viewer-scoped folding are still checked live on every read.
const bundledEventCache = new WeakMap<object, CachedBundledEvent>();

export const getRootThreadBundle = (root?: MatrixEvent) => {
  const relations: unknown = root?.getUnsigned?.()?.['m.relations'];
  return object(relations) ? relations['m.thread'] : undefined;
};

/** Detached summaries must not outlive a lower, confirmed reply boundary. */
export type ThreadBundleEvidence = {
  bundle: unknown;
  through?: number;
  sdkReply?: MatrixEvent;
  includeLatestReply?: boolean;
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
  /** The standard slot, when requested separately from the conversational preview. */
  latestReply?: MatrixEvent;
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

  const read = (
    from: unknown,
    key: 'io.mindroom.title' | 'io.mindroom.latest_reply' | 'latest_event'
  ): MatrixEvent | undefined => {
    const title = key === 'io.mindroom.title';
    const raw = object(from) ? from[key] : undefined;
    if (
      !object(raw) ||
      !object(raw.content) ||
      typeof raw.event_id !== 'string' ||
      typeof raw.sender !== 'string' ||
      typeof raw.type !== 'string' ||
      raw.type === 'm.room.encrypted' ||
      (raw.room_id !== undefined && raw.room_id !== room.roomId) ||
      typeof raw.origin_server_ts !== 'number' ||
      !Number.isFinite(raw.origin_server_ts) ||
      raw.state_key !== undefined
    )
      return undefined;
    const relation = raw.content['m.relates_to'];
    if (!object(relation) || relation.rel_type !== 'm.thread' || relation.event_id !== rootId)
      return undefined;
    // As the server sorts them: any sender's m.notice whose own content has a truthy marker is a
    // title, every other thread event a reply. A marker added only by an edit makes no title.
    if (isThreadSummaryContent(raw.content) !== title) return undefined;
    const known = room.getThread?.(rootId)?.findEventById(raw.event_id);
    if (known?.isRedacted() || isKnownRedactedEventId(room, raw.event_id)) return undefined;
    const rawUnsigned = object(raw.unsigned) ? raw.unsigned : undefined;
    const rawRelations =
      rawUnsigned && object(rawUnsigned['m.relations']) ? rawUnsigned['m.relations'] : undefined;
    const replacement: unknown = rawRelations?.['m.replace'];
    const replacementContent = object(replacement) ? replacement.content : undefined;
    const redactedEdit =
      object(replacement) &&
      typeof replacement.event_id === 'string' &&
      isKnownRedactedEventId(room, replacement.event_id);
    const redactedBecause = rawUnsigned?.redacted_because;
    const cached = bundledEventCache.get(raw);
    if (
      cached &&
      cached.roomId === room.roomId &&
      cached.rootId === rootId &&
      cached.title === title &&
      cached.content === raw.content &&
      cached.unsigned === raw.unsigned &&
      cached.redactedBecause === redactedBecause &&
      cached.replacement === replacement &&
      cached.replacementContent === replacementContent &&
      cached.redactedEdit === redactedEdit
    )
      return cached.event;

    let event: MatrixEvent | undefined;
    const built = new MatrixEvent({ ...raw, room_id: room.roomId });
    if (!built.isRedacted()) {
      if (redactedEdit) {
        // The SDK's revision accessors read the bundled edit even if it was never applied.
        const relations = { ...rawRelations };
        delete relations['m.replace'];
        built.setUnsigned({ ...built.getUnsigned(), 'm.relations': relations });
      } else if (object(replacement) && object(replacementContent)) {
        const edit = new MatrixEvent({ room_id: room.roomId, ...replacement });
        if (threadEditRevision(room, raw.event_id, raw.sender, edit, raw.type))
          built.makeReplaced(edit);
      }
      // The client's own title rule reads the edited content, as it does for loaded events.
      if (isThreadSummaryEvent(built) === title) {
        event = built;
      }
    }
    bundledEventCache.set(raw, {
      roomId: room.roomId,
      rootId,
      title,
      content: raw.content,
      unsigned: raw.unsigned,
      redactedBecause,
      replacement,
      replacementContent,
      redactedEdit,
      event,
    });
    return event;
  };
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
  const sameReply = id && object(latest) && latest.event_id === id;
  const standard =
    sameReply || (evidence && (!extended || evidence.includeLatestReply))
      ? read(bundle, 'latest_event')
      : undefined;
  // The extension chooses the conversational reply. Either slot can carry its newest edit.
  const reply = sameReply
    ? resolveThreadRevision(room, id, [extended, standard])?.event
    : (extended ?? standard);
  const unfolded = (event?: MatrixEvent) =>
    isFoldedSecretRequestEvent(event, room.myUserId, room) ? undefined : event;
  return {
    ...source,
    title,
    ...(fallbackTitle && { fallbackTitle }),
    reply: unfolded(reply),
    ...(evidence?.includeLatestReply && { latestReply: unfolded(standard) }),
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
