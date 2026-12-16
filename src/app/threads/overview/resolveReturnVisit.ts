import { useLayoutEffect } from 'react';
import type { Room } from 'matrix-js-sdk';
import { NavigationType, useLocation, useNavigationType } from 'react-router-dom';
import { joinPathComponent } from '../../routes/pathUtils';
import { getLocationRoomThreadExitTarget } from '../../routes/roomNavigateState';
import type { captureListDeparture } from '../../ui/listMotion';

// A tab can have one card on its way to a thread. The copy survives Activity hiding the
// overview or a route unmounting it, but never a different visit to either page.
type DepartureFrame = NonNullable<ReturnType<typeof captureListDeparture>>;
type ReturnFrame = {
  path: string;
  openingKey: string;
  room: Room;
  root: string;
  id: string;
  scope: string;
  play: DepartureFrame;
  threadKey?: string;
  crossRoom?: boolean;
  arrival?: { key: string; deadline: number };
  resolved?: () => boolean;
};
let pending: ReturnFrame | undefined;
export const resolveReturnFrame = () => pending;
export const rememberResolveReturn = (frame: ReturnFrame | undefined) => {
  pending = frame;
};

export function useResolveReturnVisit(sessionId: string | undefined) {
  const location = useLocation();
  const action = useNavigationType();
  useLayoutEffect(() => {
    if (
      !pending ||
      location.key === (pending.arrival?.key ?? pending.threadKey ?? pending.openingKey)
    )
      return;
    const target = getLocationRoomThreadExitTarget(location);
    if (
      !pending.arrival &&
      target?.roomId === pending.room.roomId &&
      target.threadId === pending.root &&
      target.exitPath === pending.path &&
      (target.sessionId === undefined || target.sessionId === sessionId)
    ) {
      pending.threadKey = location.key;
      pending.crossRoom = target.returnToOrigin === true;
    } else if (
      !pending.arrival &&
      pending.resolved !== undefined &&
      joinPathComponent(location) === pending.path &&
      (location.key === pending.openingKey || action === NavigationType.Replace)
    ) {
      pending.arrival = { key: location.key, deadline: performance.now() + 220 };
    } else pending = undefined;
  }, [action, location, sessionId]);
  useLayoutEffect(
    () => () => {
      pending = undefined;
    },
    [sessionId]
  );
}

/** Only a resolve from the open thread can arm the return, never a list mutation or a sync. */
export function prepareResolveReturn(
  room: Room,
  root: string,
  fills: boolean,
  stillResolved: () => boolean
) {
  const frame = pending;
  if (!frame?.threadKey || frame.arrival || frame.room !== room || frame.root !== root) return;
  if (!fills && !frame.crossRoom) return; // Same-room thread shown continuously beside its list.
  let written = false;
  frame.resolved = () => written && stillResolved();
  return () => {
    written = true;
  };
}
