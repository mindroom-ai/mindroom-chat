import { useEffect, useMemo } from 'react';
import {
  MatrixEventEvent,
  RoomEvent,
  ThreadEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import { relatedAttachmentIdentity } from '../event-store/timeline/completeAttachmentSends';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { coalesceOnNextFrame } from '../lib/nextPaint';
import { loadedRoomAttachmentSiblings } from './attachmentSendRows';

/** The root can borrow loaded room rows, without making those events part of thread history. */
export const useLoadedRootAttachmentSiblings = (
  mx: MatrixClient,
  room: Room,
  threadId: string,
  roomRoot: MatrixEvent | undefined,
  relatedContentKeys: readonly string[],
  revision: string,
  refresh: () => void
) => {
  const { sender: rootSender, ts: rootTs } =
    (roomRoot && relatedAttachmentIdentity(roomRoot, relatedContentKeys)) ?? {};
  const rootSiblings = useMemo(() => {
    void revision;
    return roomRoot && loadedRoomAttachmentSiblings(room, [roomRoot], relatedContentKeys);
  }, [relatedContentKeys, room, roomRoot, revision]);
  const attachedRootSiblingIdsRef = useLatestRef(
    useMemo(() => new Set(rootSiblings?.flatMap((event) => event.getId() ?? [])), [rootSiblings])
  );
  useEffect(() => {
    if (rootTs === undefined) return undefined;
    const { schedule, cancel } = coalesceOnNextFrame(refresh);
    const onChange = (event: MatrixEvent) => {
      if (event.getRoomId() !== room.roomId) return;
      const ids = attachedRootSiblingIdsRef.current;
      if (
        (event.getSender() === rootSender && event.getTs() === rootTs) ||
        ids.has(event.getAssociatedId() ?? '') ||
        ids.has(event.getId() ?? '')
      )
        schedule();
    };
    const onThreadUpdate = (thread: Thread) => {
      if (thread.id === threadId || attachedRootSiblingIdsRef.current.has(thread.id)) schedule();
    };
    const roomEvents = [
      RoomEvent.Timeline,
      RoomEvent.Redaction,
      MatrixEventEvent.BeforeRedaction,
    ] as const;
    const clientEvents = [MatrixEventEvent.Decrypted, MatrixEventEvent.Replaced] as const;
    roomEvents.forEach((name) => room.on(name, onChange));
    clientEvents.forEach((name) => mx.on(name, onChange));
    room.on(RoomEvent.TimelineReset, schedule);
    room.on(ThreadEvent.Update, onThreadUpdate);
    return () => {
      roomEvents.forEach((name) => room.off(name, onChange));
      clientEvents.forEach((name) => mx.off(name, onChange));
      room.off(RoomEvent.TimelineReset, schedule);
      room.off(ThreadEvent.Update, onThreadUpdate);
      cancel();
    };
  }, [attachedRootSiblingIdsRef, mx, refresh, room, rootSender, rootTs, threadId]);

  return rootSiblings;
};
