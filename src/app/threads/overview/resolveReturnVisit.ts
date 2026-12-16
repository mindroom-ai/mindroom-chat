import { useContext, useLayoutEffect } from 'react';
import type { Room } from 'matrix-js-sdk';
import {
  NavigationType,
  UNSAFE_LocationContext,
  useLocation,
  useNavigationType,
  type Location,
} from 'react-router-dom';
import { isEventId } from '../../lib/matrixIds';
import { getActiveSession } from '../../matrix/session/sessions';
import { routeSegment, ROUTE_PARAM_SEGMENT } from '../../navigation/useRoomRouteParams';
import { isInAppPath } from '../../routes/afterLoginRedirectPath';
import { historyPageOf, showsRoom, type HistoryPage } from '../../routes/historyStack';
import { joinPathComponent } from '../../routes/pathUtils';
import { getLocationRoomThreadExitTarget } from '../../routes/roomNavigateState';

export type ReturnFrame = {
  path: string;
  openingKey: string;
  room: Room;
  root: string;
  id: string;
  scope: string;
  arrivalKey?: string;
  write?: { written: boolean; stillResolved: () => boolean };
  clearsSnooze?: boolean;
  refresh?: () => void;
};

// Identity and write receipt only. Geometry belongs to the list that is actually returning.
let pending: ReturnFrame | undefined;
export const resolveReturnFrame = () => pending;
export const rememberResolveReturn = (frame: ReturnFrame | undefined) => {
  pending = frame;
};

export const threadForResolveReturn = (frame: ReturnFrame, location: Location) => {
  const target = getLocationRoomThreadExitTarget(location);
  if (target?.roomId !== frame.room.roomId || target.threadId !== frame.root) return undefined;
  const { exitPath, sessionId } = target;
  if (exitPath === frame.path) return target;
  // A jump to a reply is still this live room visit; leave its navigation exit untouched.
  if (target.returnToOrigin || !isInAppPath(exitPath)) return undefined;
  const reply = routeSegment(location.pathname, ROUTE_PARAM_SEGMENT.eventId);
  if (!isEventId(reply) || reply === frame.root) return undefined;
  if (sessionId !== undefined && sessionId !== getActiveSession()?.sessionId) return undefined;
  const rooms = [target.roomId, frame.room.getCanonicalAlias?.() ?? target.roomId];
  const room = (page: HistoryPage, thread = frame.root) =>
    rooms.includes(routeSegment(page.pathname, ROUTE_PARAM_SEGMENT.roomIdOrAlias) ?? '') &&
    showsRoom(page, rooms, [thread]);
  return room(location) && room(historyPageOf(exitPath)) && room(historyPageOf(frame.path), '')
    ? target
    : undefined;
};

export const isResolveReturnOrigin = (
  frame: ReturnFrame,
  location: Location,
  action: NavigationType
) =>
  frame.arrivalKey !== undefined
    ? location.key === frame.arrivalKey
    : joinPathComponent(location) === frame.path &&
      (location.key === frame.openingKey || action === NavigationType.Replace);

/** The scoped receipt also identifies a live phone Back underlay before its route commits. */
export function useArmedResolveReturn(scope: string | undefined, includeUnderlay = true) {
  const route = useContext(UNSAFE_LocationContext);
  const frame = pending;
  if (!route || !frame?.write || frame.scope !== scope) return undefined;
  return isResolveReturnOrigin(frame, route.location, route.navigationType) ||
    (includeUnderlay && !frame.arrivalKey && threadForResolveReturn(frame, route.location))
    ? frame
    : undefined;
}

export function useResolveReturnVisit(sessionId: string | undefined) {
  const location = useLocation();
  const action = useNavigationType();
  useLayoutEffect(() => {
    const frame = pending;
    if (!frame) return;
    if (frame.write && isResolveReturnOrigin(frame, location, action)) {
      frame.arrivalKey = location.key;
      return;
    }
    const target = !frame.arrivalKey && threadForResolveReturn(frame, location);
    if (target && (target.sessionId === undefined || target.sessionId === sessionId)) return;
    pending = undefined;
  }, [action, location, sessionId]);
  useLayoutEffect(() => () => rememberResolveReturn(undefined), [sessionId]);
}

/** A foreground thread action (not a list mutation or sync) arms its departure. */
export function prepareResolveReturn(
  location: Location | undefined,
  room: Room,
  root: string,
  fills: boolean,
  stillResolved: () => boolean,
  clearsSnooze?: boolean
) {
  const frame = pending;
  if (!location || document.visibilityState === 'hidden') return;
  if (!frame || frame.arrivalKey || frame.room !== room || frame.root !== root) return;
  const target = threadForResolveReturn(frame, location);
  if (!target || (!fills && !target.returnToOrigin)) return;
  frame.clearsSnooze = clearsSnooze;
  return observeResolveWrite(frame, stillResolved, () => {
    if (pending === frame) pending = undefined;
  });
}

export function observeResolveWrite(
  frame: ReturnFrame,
  stillResolved: () => boolean,
  forget: () => void
) {
  const write = { written: false, stillResolved };
  frame.write = write;
  return (written: boolean) => {
    if (frame.write !== write) return;
    write.written = written;
    if (!written) forget();
    frame.refresh?.();
  };
}
