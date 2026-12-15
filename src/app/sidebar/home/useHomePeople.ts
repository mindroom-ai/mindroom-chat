import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import {
  RelationType,
  RoomEvent,
  RoomStateEvent,
  type MatrixEvent,
  type Room,
  type RoomEventHandlerMap,
  type RoomState,
} from 'matrix-js-sdk';
import { useMDirectContent } from '../../matrix/state/mDirectList';
import { useDirectRooms } from '../direct/useDirectRooms';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  useStateEventCallback,
  type StateEventCallback,
} from '../../matrix/hooks/useStateEventCallback';
import { isAgentTrustStateEvent } from '../../matrix/protocol/roomAgentTrust';
import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { isHiddenReferenceEvent } from '../../matrix/room';
import { StateEvent } from '../../matrix/types/room';
import { useHomeAgents } from './homeAgents';
import { splitHomeDirectSections } from './homeDirectSections';

/** Tracks mutable DM membership, name, summary, timeline ordering, and router-roster updates for Direct vs Agents. */
const useDirectSectionMetaVersion = (
  directRooms: readonly Room[],
  topAgentDmRoomIdRef: RefObject<string | undefined>
): number => {
  const mx = useMatrixClient();
  const [version, bump] = useForceUpdate();
  const directIds = useMemo(() => new Set(directRooms.map((room) => room.roomId)), [directRooms]);
  const directIdsRef = useRef<ReadonlySet<string>>(directIds);
  useLayoutEffect(() => {
    directIdsRef.current = directIds;
  }, [directIds]);

  const onStateEvent = useCallback<StateEventCallback>(
    (event, roomState) => {
      const roomId = roomState?.roomId ?? event.getRoomId();
      if (!roomId || !directIdsRef.current.has(roomId)) return;
      const type = event.getType();
      if (type === (StateEvent.RoomMember as string) || isAgentTrustStateEvent(type)) bump();
    },
    [bump]
  );
  useStateEventCallback(mx, onStateEvent);

  useEffect(() => {
    const onMembers = (_event?: MatrixEvent, roomState?: RoomState) => {
      if (!roomState?.roomId || directIdsRef.current.has(roomState.roomId)) bump();
    };
    const onTimeline: RoomEventHandlerMap[RoomEvent.Timeline] = (
      event,
      room,
      toStartOfTimeline,
      _removed,
      data
    ) => {
      if (!room || toStartOfTimeline || !data.liveEvent || !directIdsRef.current.has(room.roomId))
        return;
      if (event.isState() || event.getRelation()?.rel_type === RelationType.Replace) return;
      if (isHiddenReferenceEvent(event)) return;
      if (room.roomId === topAgentDmRoomIdRef.current) return;
      bump();
    };
    const hasClientEvents = typeof mx.on === 'function' && typeof mx.removeListener === 'function';
    if (hasClientEvents) {
      mx.on(RoomStateEvent.Members, onMembers);
      mx.on(RoomEvent.Timeline, onTimeline);
    }
    const observedRooms: Room[] = [];
    directRooms.forEach((room) => {
      if (typeof room.on === 'function' && typeof room.removeListener === 'function') {
        room.on(RoomEvent.Summary, bump);
        room.on(RoomEvent.Name, bump);
        observedRooms.push(room);
      }
    });
    return () => {
      if (hasClientEvents) {
        mx.removeListener(RoomStateEvent.Members, onMembers);
        mx.removeListener(RoomEvent.Timeline, onTimeline);
      }
      observedRooms.forEach((room) => {
        room.removeListener(RoomEvent.Summary, bump);
        room.removeListener(RoomEvent.Name, bump);
      });
    };
  }, [mx, directRooms, topAgentDmRoomIdRef, bump]);

  return version;
};

export function useHomePeople() {
  const directRooms = useDirectRooms();
  const homeAgents = useHomeAgents();
  const mDirect = useMDirectContent();
  const topAgentDmRoomIdRef = useRef<string | undefined>(undefined);
  const dmMetaVersion = useDirectSectionMetaVersion(directRooms, topAgentDmRoomIdRef);
  const trustVersion = useAgentTrustVersion();
  const people = useMemo(() => {
    void dmMetaVersion;
    void trustVersion;
    return splitHomeDirectSections(directRooms, homeAgents, mDirect);
  }, [directRooms, homeAgents, mDirect, dmMetaVersion, trustVersion]);
  const topAgentDmRoomId = people.agents[0]?.dmRoom?.roomId;
  useLayoutEffect(() => {
    topAgentDmRoomIdRef.current = topAgentDmRoomId;
  }, [topAgentDmRoomId]);
  return people;
}
