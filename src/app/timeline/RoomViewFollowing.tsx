import { useEffect, useState } from 'react';
import { Icon, Icons, Text } from 'folds';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { EventReaders } from '../messages/EventReaders';
import {
  getJoinedEventReaders,
  observeReceiptReaders,
  receiptLiveTimeline,
  sameReaders,
} from '../messages/receiptReaders';
import { Modal500 } from '../ui/Modal500';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useSetting } from '../preferences/useSetting';
import { settingsAtom } from '../preferences/settings';
import { getMemberDisplayName, reactionOrEditEvent } from '../matrix/room';
import { getMxIdLocalPart } from '../matrix/matrix';
import * as css from './RoomViewFollowing.css';
import { NamesSentence } from './typing/NamesSentence';

/** The newest server-accepted event the followers row can use in the shown timeline. */
const latestSyncedEvent = (room: Room, threadId?: string): MatrixEvent | undefined => {
  const events = receiptLiveTimeline(room, threadId)?.getEvents() ?? [];
  // A redaction or its redacted target can still have a thread ID without a relation.
  return events.findLast((event) => {
    if (!event.getId()?.startsWith('$') || event.isRedaction() || event.isRedacted()) return false;
    // An edit or reaction can stay in the timeline after its message is redacted.
    const targetId = reactionOrEditEvent(event) ? event.relationEventId : undefined;
    return !targetId || !room.findEventById(targetId)?.isRedacted();
  });
};

type Following = { eventId: string; userIds: string[] };

/**
 * Everyone else who has read the latest event. A receipt may sit on that event or on any later
 * one, a thread reply for example, so each member's receipt is compared with the event.
 */
const readFollowers = (
  room: Room,
  threadId: string | undefined,
  myUserId: string | null
): Following | undefined => {
  const event = latestSyncedEvent(room, threadId);
  const eventId = event?.getId();
  if (!event || !eventId) return undefined;
  return { eventId, userIds: getJoinedEventReaders(room, event, myUserId) };
};

const sameFollowing = (a: Following | undefined, b: Following | undefined): boolean =>
  a === b || (!!a && !!b && a.eventId === b.eventId && sameReaders(a.userIds, b.userIds));

/**
 * The followers of the room or thread, read again when receipts, events or members arrive. An
 * unchanged answer keeps the previous object, so a streamed reply's edits do not re-render the row.
 */
const useFollowers = (room: Room, threadId: string | undefined, myUserId: string | null) => {
  const [following, setFollowing] = useState(() => readFollowers(room, threadId, myUserId));

  useEffect(
    () =>
      observeReceiptReaders(
        room,
        () => {
          const next = readFollowers(room, threadId, myUserId);
          setFollowing((previous) => (sameFollowing(previous, next) ? previous : next));
        },
        { threadId }
      ),
    [room, threadId, myUserId]
  );

  return following;
};

// Sentences for one to four followers; five and more share the last one.
const FOLLOWING_KEYS = [
  'featureUi.room.following.one',
  'featureUi.room.following.two',
  'featureUi.room.following.three',
  'featureUi.room.following.four',
  'featureUi.room.following.many',
] as const;

type RoomViewFollowingProps = {
  room: Room;
  threadId?: string;
};

/**
 * Who else has read the latest message, at the end of the dock's row above the composer:
 * pressing the names lists everyone who has seen it. It shows nothing while no one has, or
 * while the user shares no read receipts of their own.
 */
export function RoomViewFollowing({ room, threadId }: RoomViewFollowingProps) {
  const mx = useMatrixClient();
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  const following = useFollowers(room, threadId, mx.getUserId());
  const [readersOf, setReadersOf] = useState<string>();

  if (hideActivity || !following || following.userIds.length === 0) return null;
  const names = following.userIds.map(
    (userId) => getMemberDisplayName(room, userId) ?? getMxIdLocalPart(userId) ?? userId
  );

  return (
    <div className={css.Following} data-room-following="true">
      {/* eslint-disable-next-line mindroom/no-raw-button -- Reader count uses the inline timeline metadata slot to anchor its dialog. */}
      <button
        type="button"
        className={css.FollowingButton}
        onClick={() => setReadersOf(following.eventId)}
      >
        <Icon size="50" src={Icons.CheckTwice} aria-hidden />
        <Text as="span" size="T200" truncate className={css.FollowingLabel}>
          <NamesSentence keys={FOLLOWING_KEYS} names={names} />
        </Text>
      </button>
      {readersOf && (
        <Modal500 requestClose={() => setReadersOf(undefined)} fillPhoneScreen>
          <EventReaders
            room={room}
            eventId={readersOf}
            readers={following.userIds}
            requestClose={() => setReadersOf(undefined)}
          />
        </Modal500>
      )}
    </div>
  );
}
