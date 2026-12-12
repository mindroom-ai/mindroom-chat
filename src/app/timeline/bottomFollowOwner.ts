import { isAtLatestEdge } from '../event-store/timeline/timelineScrollUtils';

type Geometry = Parameters<typeof isAtLatestEdge>[0];

/** Explicit intent may cross a gap; otherwise only the actual latest edge follows. */
export const createBottomFollowOwner = (readCount: () => number = () => 0) => {
  let armed = false;
  let ownSend = false;
  let canceledThrough = -1;
  let revision = 0;
  return {
    arm: (kind?: 'own-send') => {
      armed = true;
      ownSend = kind === 'own-send';
    },
    disarm: () => {
      armed = false;
      ownSend = false;
      canceledThrough = readCount();
      revision += 1;
    },
    isArmed: () => armed,
    readRevision: () => revision,
    isFollowing: (scroll: Geometry | null | undefined, latestAtTop = false) =>
      armed || (!!scroll && isAtLatestEdge(scroll, latestAtTop)),
    onSettledAtEnd: () => {
      // Landing one live frame does not settle a send: its durable reply can grow again.
      if (!ownSend) armed = false;
    },
    shouldApply: (count: number) => count > canceledThrough,
  };
};

export type BottomFollowOwner = ReturnType<typeof createBottomFollowOwner>;
