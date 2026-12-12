import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import type { IEvent, MatrixEvent, Room } from 'matrix-js-sdk';
import { isSubmissionCountEvidence } from '../threads/submissionCounts';
import { isVisibleThreadReplyEvent } from '../threads/threadUtils';
import { readOnlyEventMapper } from '../sdk/readOnlyEventMapper';
import {
  distinctSubmissionEvents,
  getRootSubmissionChildren,
  isRoomSubmissionUpload,
} from '../threads/submissionGroups';
import { hydrateCachedEvents } from './eventCacheEditUtils';
import {
  createPreferLiveEventMapper,
  decryptWithoutCacheWriteThrough,
  loadEarliestCachedThreadEventsBatch,
  loadLatestCachedThreadEventsBatch,
} from './eventRepository';

export const SUBMISSION_HEAD_LIMIT = 64;

export const loadCachedSubmissionHead = (sessionId: string, roomId: string, ids: string[]) =>
  loadEarliestCachedThreadEventsBatch(sessionId, roomId, ids, SUBMISSION_HEAD_LIMIT);

/** Detached copies for presentation, not a timeline or relations collection. */
export const hydrateSubmissionEvents = async (room: Room, raw: readonly Partial<IEvent>[]) => {
  if (!raw.length) return [];
  const { client } = room;
  const map = readOnlyEventMapper(
    room,
    createPreferLiveEventMapper(room, client.getEventMapper({ decrypt: false }))
  );
  const events = distinctSubmissionEvents(
    raw.map((event) => map({ ...event, room_id: room.roomId } as IEvent))
  );
  hydrateCachedEvents({ room, events });
  await Promise.all(
    events.map(async (event) => {
      await decryptWithoutCacheWriteThrough(client, event);
      const edit = getAppliedEdit(event);
      if (edit) {
        edit.event.room_id ??= room.roomId;
        await decryptWithoutCacheWriteThrough(client, edit);
      }
    })
  );
  return events;
};

/** Keep only proven opening submission members. The sample provides no history coverage. */
export const loadCachedOpeningSubmissions = async (
  sessionId: string,
  room: Room,
  roots: readonly MatrixEvent[]
): Promise<Map<string, MatrixEvent[]>> => {
  const uploads = roots.filter(isRoomSubmissionUpload);
  if (!uploads.length) return new Map();
  const pages = await loadCachedSubmissionHead(
    sessionId,
    room.roomId,
    uploads.map((root) => root.getId()!)
  );
  const entries = await Promise.all(
    uploads.map(async (root) => {
      const id = root.getId()!;
      const events = await hydrateSubmissionEvents(room, pages.get(id) ?? []);
      return [id, getRootSubmissionChildren(root, events)] as const;
    })
  );
  return new Map(entries);
};

/** Samples for an unopened thread card, independent of raw history coverage. */
export const loadCachedThreadSubmissionEvidence = async (
  sessionId: string,
  room: Room,
  roots: readonly MatrixEvent[]
) => {
  const ids = roots.map((root) => root.getId()!);
  const [tails, opening] = await Promise.all([
    loadLatestCachedThreadEventsBatch(sessionId, room.roomId, ids, 32),
    loadCachedOpeningSubmissions(sessionId, room, roots),
  ]);
  const entries = await Promise.all(
    ids.map(async (id) => {
      const tail = await hydrateSubmissionEvents(room, tails.get(id)?.events ?? []);
      const evidence = distinctSubmissionEvents([...tail, ...(opening.get(id) ?? [])]).filter(
        (event) =>
          event.threadRootId === id &&
          isVisibleThreadReplyEvent(event, room) &&
          isSubmissionCountEvidence(event)
      );
      return [id, evidence] as const;
    })
  );
  return new Map(entries);
};
