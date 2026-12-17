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

/** Explicit intent may cross a gap; otherwise only the actual latest edge follows. */
export const createBottomFollowOwner = (readCount: () => number = () => 0) => {
  let intent: 'explicit' | 'own-send' | undefined;
  let canceledThrough = -1;
  let revision = 0;
  let threadVisit: string | undefined;
  let opening = false;
  let allowEdge: (() => boolean) | undefined;
  const canFollowEdge = () => allowEdge?.() ?? true;
  let contact: object | undefined;
  const rowLayers = new Set<object>();
  let onEdgeReset: (() => void) | undefined;
  const hasActiveRowLayer = () => rowLayers.size > 0;
  const canAutoWrite = () => !contact && !hasActiveRowLayer();
  const cancelPins = () => {
    intent = undefined;
    canceledThrough = readCount();
    revision += 1;
  };
  return {
    commitThreadVisit: (visit: string, place: boolean, followEdge?: () => boolean) => {
      if (threadVisit === visit) return;
      threadVisit = visit;
      cancelPins();
      opening = place;
      allowEdge = followEdge;
      contact = undefined;
      rowLayers.clear();
    },
    // Only the render planning the next visit can use the route's initial destination.
    isOpeningThread: (visit: string, nextVisitPlaces = false) =>
      threadVisit === visit ? opening : nextVisitPlaces,
    finishPlacement: (visit: string) => {
      if (threadVisit === visit) opening = false;
    },
    canFollowEdge,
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
        if (rowLayers.delete(layer) && rowLayers.size === 0) onEdgeReset?.();
      };
    },
    resampleEdge: () => onEdgeReset?.(),
    onEdgeReset: (notify: () => void) => {
      onEdgeReset = notify;
      return () => {
        onEdgeReset = undefined;
      };
    },
    canAutoWrite,
    hasActiveRowLayer,
    arm: (kind: 'own-send' | 'once' | 'explicit' = 'explicit') => {
      opening = false;
      if (kind !== 'own-send') contact = undefined;
      rowLayers.clear();
      intent = kind === 'once' || (kind === 'own-send' && !canFollowEdge()) ? undefined : kind;
    },
    disarm: () => {
      opening = false;
      cancelPins();
    },
    isArmed: () => intent !== undefined,
    readRevision: () => revision,
    isFollowing: (scroll: Geometry | null | undefined, latestAtTop = false) =>
      canAutoWrite() &&
      (intent !== undefined || (!!scroll && isAtLatestEdge(scroll, latestAtTop))) &&
      canFollowEdge(),
    onSettledAtEnd: () => {
      // Landing one live frame does not settle a send: its durable reply can grow again.
      if (intent !== 'own-send') intent = undefined;
    },
    // Placement is one-shot. Growth must still be readable when the pin is consumed.
    shouldApply: (count: number, followGrowth?: boolean) =>
      count > canceledThrough && (!followGrowth || canFollowEdge()),
  };
};

export type BottomFollowOwner = ReturnType<typeof createBottomFollowOwner>;
