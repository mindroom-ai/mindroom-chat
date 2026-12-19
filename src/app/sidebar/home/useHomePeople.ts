import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import {
  RoomEvent,
  RoomStateEvent,
  type MatrixEvent,
  type Room,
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
import { StateEvent } from '../../matrix/types/room';
import { useHomeAgents } from './homeAgents';
import { splitHomeDirectSections } from './homeDirectSections';

/** Tracks DM membership, names, summaries, and router-roster updates, separate from message activity. */
const useDirectSectionMetaVersion = (directRooms: readonly Room[]): number => {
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
    const hasClientEvents = typeof mx.on === 'function' && typeof mx.removeListener === 'function';
    if (hasClientEvents) mx.on(RoomStateEvent.Members, onMembers);
    const observedRooms: Room[] = [];
    directRooms.forEach((room) => {
      if (typeof room.on === 'function' && typeof room.removeListener === 'function') {
        room.on(RoomEvent.Summary, bump);
        room.on(RoomEvent.Name, bump);
        observedRooms.push(room);
      }
    });
    return () => {
      if (hasClientEvents) mx.removeListener(RoomStateEvent.Members, onMembers);
      observedRooms.forEach((room) => {
        room.removeListener(RoomEvent.Summary, bump);
        room.removeListener(RoomEvent.Name, bump);
      });
    };
  }, [mx, directRooms, bump]);

  return version;
};

export function useHomePeople() {
  const directRooms = useDirectRooms({ trackMessageTies: true });
  const homeAgents = useHomeAgents();
  const mDirect = useMDirectContent();
  const dmMetaVersion = useDirectSectionMetaVersion(directRooms);
  const trustVersion = useAgentTrustVersion();
  return useMemo(() => {
    void dmMetaVersion;
    void trustVersion;
    return splitHomeDirectSections(directRooms, homeAgents, mDirect);
  }, [directRooms, homeAgents, mDirect, dmMetaVersion, trustVersion]);
}
