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
  extra?: Pick<ScrollToBottomState, 'footerPinDeferred' | 'followGrowth'>
): void => {
  ref.current = { count: ref.current.count + 1, smooth, ...extra };
};

type Geometry = Parameters<typeof isAtLatestEdge>[0];
export type ThreadOpeningDestination = 'latest' | 'target' | 'restore' | 'none';

/** Explicit intent may cross a gap; otherwise only the actual latest edge follows. */
export const createBottomFollowOwner = (readCount: () => number = () => 0) => {
  let intent: 'explicit' | 'own-send' | undefined;
  let canceledThrough = -1;
  let revision = 0;
  let threadVisit: string | undefined;
  let destination: ThreadOpeningDestination = 'none';
  let opening = false;
  let contact: object | undefined;
  const rowLayers = new Set<object>();
  let onRowLayersClosed: (() => void) | undefined;
  const hasActiveRowLayer = () => rowLayers.size > 0;
  const canAutoWrite = () => !contact && !hasActiveRowLayer();
  const cancelPins = () => {
    intent = undefined;
    canceledThrough = readCount();
    revision += 1;
  };
  const threadDestination = (visit: string, nextVisit: ThreadOpeningDestination = 'none') =>
    threadVisit === visit ? destination : nextVisit;
  // Only the render planning the next visit can use the route's initial destination.
  const isOpeningThread = (visit: string, nextVisit: ThreadOpeningDestination = 'none') =>
    threadVisit === visit ? opening : nextVisit === 'latest';
  return {
    commitThreadVisit: (visit: string, initialDestination: ThreadOpeningDestination) => {
      if (threadVisit === visit) return;
      threadVisit = visit;
      cancelPins();
      destination = initialDestination;
      opening = destination === 'latest';
      contact = undefined;
      rowLayers.clear();
    },
    isOpeningThread,
    isOpeningThreadAtLatest: (visit: string, nextVisit: ThreadOpeningDestination = 'none') =>
      isOpeningThread(visit, nextVisit) && threadDestination(visit, nextVisit) === 'latest',
    threadDestination,
    pauseForContact: (token: object) => {
      intent = undefined;
      canceledThrough = readCount();
      contact = token;
    },
    endContact: (token: object) => {
      if (contact !== token) return false;
      contact = undefined;
      return true;
    },
    isContactHeld: () => contact !== undefined,
    // A real row layer chooses its reply, like a disclosure. Only fresh edge growth may
    // follow after dismissal; an explicit destination can supersede the layer immediately.
    beginRowInteraction: (visit: string) => {
      if (threadVisit !== visit) return;
      const layer = {};
      rowLayers.add(layer);
      opening = false;
      cancelPins();
      return () => {
        if (rowLayers.delete(layer) && rowLayers.size === 0) onRowLayersClosed?.();
      };
    },
    onRowLayersClosed: (notify: () => void) => {
      onRowLayersClosed = notify;
      return () => {
        onRowLayersClosed = undefined;
      };
    },
    canAutoWrite,
    hasActiveRowLayer,
    arm: (kind?: 'own-send') => {
      opening = false;
      if (kind !== 'own-send') contact = undefined;
      rowLayers.clear();
      intent = kind === 'own-send' ? 'own-send' : 'explicit';
    },
    disarm: () => {
      opening = false;
      cancelPins();
    },
    isArmed: () => intent !== undefined,
    readRevision: () => revision,
    isFollowing: (scroll: Geometry | null | undefined, latestAtTop = false) =>
      canAutoWrite() && (intent !== undefined || (!!scroll && isAtLatestEdge(scroll, latestAtTop))),
    onSettledAtEnd: () => {
      // Landing one live frame does not settle a send: its durable reply can grow again.
      if (intent !== 'own-send') intent = undefined;
    },
    shouldApply: (count: number) => count > canceledThrough,
  };
};

export type BottomFollowOwner = ReturnType<typeof createBottomFollowOwner>;
