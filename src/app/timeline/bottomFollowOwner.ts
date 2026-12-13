import type { MutableRefObject } from 'react';
import { isAtLatestEdge } from '../event-store/timeline/timelineScrollUtils';

/**
 * The shared pin request. Footer producers set `footerPinDeferred`; live arrivals and edits set
 * `followGrowth` so post-measurement height growth stays pinned until the reader takes ownership.
 */
export type ScrollToBottomState = {
  count: number;
  smooth: boolean;
  footerPinDeferred?: boolean;
  followGrowth?: boolean;
};

export const requestBottomPin = (
  ref: MutableRefObject<ScrollToBottomState>,
  smooth = false,
  footerPinDeferred?: boolean
): number => {
  const count = ref.current.count + 1;
  ref.current = { count, smooth, footerPinDeferred };
  return count;
};

export const requestLiveBottomPin = (
  ref: MutableRefObject<ScrollToBottomState>,
  smooth = false
): number => {
  const count = ref.current.count + 1;
  ref.current = { count, smooth, followGrowth: true };
  return count;
};

type Geometry = Parameters<typeof isAtLatestEdge>[0];

/** Explicit intent may cross a gap; otherwise only the actual latest edge follows. */
export const createBottomFollowOwner = (readCount: () => number = () => 0) => {
  let intent: 'explicit' | 'own-send' | undefined;
  let canceledThrough = -1;
  let revision = 0;
  return {
    arm: (kind?: 'own-send') => {
      intent = kind === 'own-send' ? 'own-send' : 'explicit';
    },
    disarm: () => {
      intent = undefined;
      canceledThrough = readCount();
      revision += 1;
    },
    isArmed: () => intent !== undefined,
    readRevision: () => revision,
    isFollowing: (scroll: Geometry | null | undefined, latestAtTop = false) =>
      intent !== undefined || (!!scroll && isAtLatestEdge(scroll, latestAtTop)),
    onSettledAtEnd: () => {
      // Landing one live frame does not settle a send: its durable reply can grow again.
      if (intent !== 'own-send') intent = undefined;
    },
    shouldApply: (count: number) => count > canceledThrough,
  };
};

export type BottomFollowOwner = ReturnType<typeof createBottomFollowOwner>;
