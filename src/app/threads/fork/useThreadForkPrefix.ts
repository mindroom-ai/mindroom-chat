import { useEffect, useMemo, useState } from 'react';
import {
  ClientEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { hydrateCachedEvents } from '../../event-store/cache/eventCacheEditUtils';
import { useSyncEngine } from '../../event-store/engine';
import { parseThreadForkRef, resolveHopRoom } from '../../event-store/threads/threadFork';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { getSerializedReplacementEventId } from '../../matrix/editEvent';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import { useActiveSession } from '../../matrix/session/useSessionStore';
import { loadThreadForkPrefix, type ThreadForkPrefix } from './loadThreadForkPrefix';

const holds = (events: MatrixEvent[], eventId: string): boolean =>
  events.some((event) => event.getId() === eventId);

/** The message an edit or a redaction changes. */
const changedEventId = (event: MatrixEvent): string | undefined => {
  if (event.isRedaction()) return event.getAssociatedId();
  const relation = event.getRelation();
  return relation?.rel_type === RelationType.Replace ? relation.event_id : undefined;
};

/** A loaded prefix, for the root with this ID and this reference (whichever copy of it). */
type Loaded = {
  rootId: string | undefined;
  parentKey: string;
  reloads: number;
  prefix: ThreadForkPrefix;
  watchedRoomIds: ReadonlySet<string>;
};

const NOT_A_FORK: ThreadForkPrefix = { events: [], complete: true };
const UNKNOWN_PREFIX: ThreadForkPrefix = { events: [], complete: false };

/**
 * The prefix of the fork whose root is `root`: its parents' messages up to each fork point. It is
 * loaded again when the root's ID or its reference changes, and the loaded one shows meanwhile
 * while the reference stays; another copy of the same root (the SDK's replacing the cache's)
 * keeps it, also while that copy waits to be decrypted. Edits the
 * parents' messages get later show in the events it holds; a redaction of one, or a membership
 * change in any parent room, loads it again.
 */
export const useThreadForkPrefix = (
  room: Room,
  root: MatrixEvent | undefined
): ThreadForkPrefix => {
  const mx = useMatrixClient();
  const sessionId = useActiveSession()?.sessionId;
  const { scheduler } = useSyncEngine();
  const [loaded, setLoaded] = useState<Loaded>();
  const [revision, refresh] = useForceUpdate();
  const [reloads, reload] = useForceUpdate();
  const rootId = root?.getId();
  const rootRef = useLatestRef(root);
  // An encrypted root shows its reference once decrypted: the key changes then. A new copy of
  // the loaded root that is not decrypted yet keeps the reference the loaded one had.
  const reference =
    (root && parseThreadForkRef(root.getOriginalContent())) ??
    (root && isUnreadableYet(root) && loaded?.rootId === rootId
      ? loaded?.prefix.parent
      : undefined);
  const parentKey =
    reference && `${reference.roomId ?? ''} ${reference.threadId} ${reference.eventId}`;

  useEffect(() => {
    // Also after a redaction of a prefix message or parent-room membership change (`reloads`).
    void reloads;
    const shownRoot = rootRef.current;
    if (!shownRoot || !parentKey) return undefined;
    const controller = new AbortController();
    const { signal } = controller;
    const watchedRoomIds = new Set<string>();
    const loadThreadEvents = async (hopRoomId: string, threadId: string, forkPointId: string) => {
      if (hopRoomId !== room.roomId) watchedRoomIds.add(hopRoomId);
      const { loadForkHopHistory } = await import('../../event-store/threads/readThreadHistory');
      return loadForkHopHistory(
        { mx, room, sessionId, scheduler, signal, isCurrent: () => !signal.aborted },
        hopRoomId,
        threadId,
        forkPointId
      );
    };
    void loadThreadForkPrefix({ loadThreadEvents, roomId: room.roomId }, shownRoot)
      .catch((error: unknown): ThreadForkPrefix => {
        console.warn('[threadFork] prefix load failed', error);
        return { ...UNKNOWN_PREFIX, parent: parseThreadForkRef(shownRoot.getOriginalContent()) };
      })
      .then((prefix) => {
        if (!signal.aborted)
          setLoaded({ rootId: shownRoot.getId(), parentKey, prefix, watchedRoomIds, reloads });
      });
    return () => controller.abort();
  }, [mx, parentKey, reloads, room, rootId, rootRef, scheduler, sessionId]);

  // The prefix depends on the reference alone: a root that gets its server ID keeps it.
  const shown = loaded?.parentKey === parentKey ? loaded : undefined;
  const events = shown?.prefix.events;
  const watchedRoomIds = shown?.watchedRoomIds;
  const detachedEdits = shown?.prefix.edits;
  const parentRoomId = reference?.roomId;
  useEffect(() => {
    if (!root) return undefined;
    let current = true;
    const prefixEvents = events ?? [];
    const held = new Set([root, ...prefixEvents]);
    const prefixRoomIds = new Set(
      prefixEvents.map((prefixEvent) => prefixEvent.getRoomId() ?? room.roomId)
    );
    const membershipRoomIds = new Set<string>(watchedRoomIds ?? []);
    if (parentRoomId && parentRoomId !== room.roomId) membershipRoomIds.add(parentRoomId);
    prefixRoomIds.forEach((id) => {
      if (id !== room.roomId) membershipRoomIds.add(id);
    });
    const onChange = (event: MatrixEvent) => {
      // A held message decrypted or took an edit in place.
      if (held.has(event)) {
        refresh();
        return;
      }
      const targetId = changedEventId(event);
      const eventRoomId = event.getRoomId();
      if (!targetId || !eventRoomId || !prefixRoomIds.has(eventRoomId) || isUnreadableYet(event)) {
        return;
      }
      const editRoom = resolveHopRoom(mx, room, eventRoomId);
      if (!editRoom) return;
      const roomPrefixEvents = prefixEvents.filter(
        (prefixEvent) => (prefixEvent.getRoomId() ?? room.roomId) === eventRoomId
      );
      const edits = roomPrefixEvents
        .map((prefixEvent) => getAppliedEdit(prefixEvent))
        .filter((edit): edit is MatrixEvent => !!edit);
      if (!holds([...roomPrefixEvents, ...edits, ...(detachedEdits ?? [])], targetId)) return;
      // A redacted message leaves its thread. Redacting a copy would put it in the room's main
      // timeline (the SDK's `makeRedacted`), so the prefix is read again, as a new view reads it.
      if (event.isRedaction()) {
        reload();
        return;
      }
      void import('../../event-store/threads/readThreadHistory')
        .then(({ copyThreadHistoryEvent }) => {
          if (!current || !resolveHopRoom(mx, room, eventRoomId)) return;
          hydrateCachedEvents({
            room: editRoom,
            events: [...roomPrefixEvents, ...edits, copyThreadHistoryEvent(event)],
          });
          refresh();
        })
        .catch(() => reload());
    };
    const onReplaced = (event: MatrixEvent) => {
      const id = event.getId();
      const roomId = event.getRoomId();
      if (!id || !roomId || !prefixRoomIds.has(roomId) || held.has(event)) return onChange(event);
      const copy = prefixEvents.find(
        (row) => row.getId() === id && (row.getRoomId() ?? room.roomId) === roomId
      );
      const owner = copy && resolveHopRoom(mx, room, roomId);
      // Pagination can clear a bundle on the live row without a synced redaction.
      if (
        copy &&
        owner &&
        [getAppliedEdit(copy)?.getId(), getSerializedReplacementEventId(copy)].some(
          (editId) => editId && isKnownRedactedEventId(owner, editId)
        )
      )
        return reload();
      onChange(event);
    };
    // A paginated tombstone can redact a live message without a sync or replacement event.
    const prefixRooms = [...prefixRoomIds].flatMap((id) => resolveHopRoom(mx, room, id) ?? []);
    const onBeforeRedaction = (_event: MatrixEvent, redaction: MatrixEvent) => {
      if (!redaction.status) onChange(redaction);
    };
    prefixRooms.forEach((owner) =>
      owner.on?.(MatrixEventEvent.BeforeRedaction, onBeforeRedaction)
    );
    const onMembershipChange = (changedRoom: Room) => {
      if (membershipRoomIds.has(changedRoom.roomId)) reload();
    };
    // History copies do not re-emit through the client (or its cache write-through).
    const prefixCopies = new Set(
      prefixEvents.flatMap((event) => [event, getAppliedEdit(event) ?? event])
    );
    const unreadable = [...prefixCopies].filter(isUnreadableYet);
    unreadable.forEach((event) => event.on(MatrixEventEvent.Decrypted, refresh));
    mx.on(ClientEvent.Event, onChange);
    mx.on(MatrixEventEvent.Decrypted, onChange);
    mx.on(MatrixEventEvent.Replaced, onReplaced);
    if (membershipRoomIds.size > 0) {
      mx.on(RoomEvent.MyMembership, onMembershipChange);
      mx.on(ClientEvent.Room, onMembershipChange);
    }
    return () => {
      current = false;
      unreadable.forEach((event) => event.off(MatrixEventEvent.Decrypted, refresh));
      mx.removeListener(ClientEvent.Event, onChange);
      mx.removeListener(MatrixEventEvent.Decrypted, onChange);
      mx.removeListener(MatrixEventEvent.Replaced, onReplaced);
      prefixRooms.forEach((owner) =>
        owner.off?.(MatrixEventEvent.BeforeRedaction, onBeforeRedaction)
      );
      if (membershipRoomIds.size > 0) {
        mx.removeListener(RoomEvent.MyMembership, onMembershipChange);
        mx.removeListener(ClientEvent.Room, onMembershipChange);
      }
    };
  }, [detachedEdits, events, mx, parentRoomId, refresh, reload, room, root, watchedRoomIds]);

  return useMemo(() => {
    // The held events change in place; a new list tells consumers so.
    void revision;
    if (!root) return UNKNOWN_PREFIX;
    if (!parentKey) return isUnreadableYet(root) ? UNKNOWN_PREFIX : NOT_A_FORK;
    if (!shown) return { ...UNKNOWN_PREFIX, parent: parseThreadForkRef(root.getOriginalContent()) };
    return {
      ...shown.prefix,
      events: [...shown.prefix.events],
      complete: shown.prefix.complete && shown.reloads === reloads && !isUnreadableYet(root),
    };
  }, [parentKey, reloads, revision, root, shown]);
};
