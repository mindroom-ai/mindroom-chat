import { useLayoutEffect } from 'react';
import type { Room } from 'matrix-js-sdk';
import { NavigationType, useLocation, useNavigationType, type Location } from 'react-router-dom';
import { joinPathComponent } from '../../routes/pathUtils';
import { getLocationRoomThreadExitTarget } from '../../routes/roomNavigateState';
import type { captureResolveDeparture } from './resolveReturnGeometry';

export type ReturnFrame = {
  path: string;
  openingKey: string;
  room: Room;
  root: string;
  id: string;
  scope: string;
  show: ReturnType<typeof captureResolveDeparture>;
  arrivalKey?: string;
  write?: { written: boolean; stillResolved: () => boolean };
  refresh?: () => void;
};

// One in-memory card snapshot, scoped to the existing thread exit target and its return visit.
let pending: ReturnFrame | undefined;
export const resolveReturnFrame = () => pending;
export const rememberResolveReturn = (frame: ReturnFrame | undefined) => {
  pending = frame;
};

export const threadForResolveReturn = (frame: ReturnFrame, location: Location) => {
  const target = getLocationRoomThreadExitTarget(location);
  return target?.roomId === frame.room.roomId &&
    target.threadId === frame.root &&
    target.exitPath === frame.path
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
  stillResolved: () => boolean
) {
  const frame = pending;
  if (!location || document.visibilityState === 'hidden') return;
  if (!frame || frame.arrivalKey || frame.room !== room || frame.root !== root) return;
  const target = threadForResolveReturn(frame, location);
  if (!target || (!fills && !target.returnToOrigin)) return;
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
