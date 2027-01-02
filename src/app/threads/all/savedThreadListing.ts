import type { useStore } from 'jotai';
import { MatrixEvent, type IEvent, type Room } from 'matrix-js-sdk';
import type { AllThreadsFact } from '../../event-store/cache/eventRepository';
import { DAY_MS } from '../../event-store/threads/threadTimeFilter';
import { parseThreadSnooze } from '../../event-store/threads/threadSnooze';
import { SNOOZED_TAG } from '../../event-store/threads/threadTags';
import { QUIET_AFTER_MS } from '../../event-store/threads/threadWorkflow';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import { getCrossRoomThreadIndexKey } from '../cross-room/crossRoomThreadIndexKey';
import { makeThreadSidebarPreferencesAtom } from '../cross-room/threadSidebarPreferences';
import { getRoomThreadTagSnapshotMap } from '../tags/threadTagSnapshots';
import { createThreadDiscoveryReader } from './allThreadsCheckpointModel';
import type { RoomSnapshot } from './allThreadsCheckpointWindow';

// The sidebar, Activity and command palette only know loaded threads.
const IOS_LOADED_THREAD_DAYS = 7;

// Compare the listed card evidence, including text that a redaction may have blanked.
const listingFields = (fact: AllThreadsFact, p: NonNullable<AllThreadsFact['presentation']>) => [
  fact.senderId,
  fact.rootTs,
  fact.rootEdit,
  fact.replyCount,
  fact.titleId,
  fact.titleTs,
  fact.titleEditId,
  fact.replyId,
  fact.replyTs,
  fact.replyEdit,
  p.root,
  p.preview,
  p.title,
  p.latestSender,
  p.mentionsViewer,
  p.originalSenderIsViewer,
];

export const savedThreadMatchesListing = (saved?: AllThreadsFact, listed?: AllThreadsFact) => {
  const a = saved?.presentation;
  const b = listed?.presentation;
  return !!(
    saved?.indexed &&
    listed?.indexed &&
    a &&
    b &&
    !saved.waitingIds?.length &&
    !saved.unread &&
    !saved.unreadReply &&
    saved.activity >= listed.activity &&
    b.people.every((id) => a.people.includes(id)) &&
    arePlainValuesEqual(listingFields(saved, a), listingFields(listed, b))
  );
};

export const createSavedThreadListingCheck = (
  room: Room,
  rows: Pick<RoomSnapshot, 'read'> | undefined,
  store: ReturnType<typeof useStore>
) => {
  const recent = Date.now() - IOS_LOADED_THREAD_DAYS * DAY_MS;
  const discover = createThreadDiscoveryReader(room);
  const sidebar = makeThreadSidebarPreferencesAtom(room.myUserId);
  return (raw: Partial<IEvent>) => {
    const id = raw.event_id;
    if (!id) return false;
    const saved = rows?.read().get(id)?.fact;
    if (!saved || saved.activity >= recent) return false;
    const { pinnedThreadKeys } = store.get(sidebar);
    const tag = getRoomThreadTagSnapshotMap(room).get(id)?.content.tags?.[SNOOZED_TAG];
    if (
      pinnedThreadKeys.includes(getCrossRoomThreadIndexKey(room.roomId, id)) ||
      (parseThreadSnooze(tag)?.untilTs ?? 0) > Date.now() - QUIET_AFTER_MS
    )
      return false;
    const event = new MatrixEvent({ ...raw, room_id: room.roomId });
    return savedThreadMatchesListing(saved, discover(event, null, true));
  };
};
