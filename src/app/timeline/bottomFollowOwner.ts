import type { MutableRefObject } from 'react';
import { isAtLatestEdge } from '../event-store/timeline/timelineScrollUtils';
import type { ThreadOpeningChoice } from './threadOpeningUnread';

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
type InitialDestination = 'latest' | 'target' | 'restore' | 'none' | 'pending';
export type ThreadReadProtection = 'end' | 'gap' | 'unreached';
type ThreadOpeningDestination = InitialDestination | ThreadOpeningChoice;
const automaticallyPlaced = (destination: ThreadOpeningDestination) =>
  destination === 'latest' || destination === 'pending';

/** Explicit intent may cross a gap; otherwise only the actual latest edge follows. */
export const createBottomFollowOwner = (readCount: () => number = () => 0) => {
  let intent: 'explicit' | 'own-send' | undefined;
  let canceledThrough = -1;
  let revision = 0;
  let threadVisit: string | undefined;
  let destination: ThreadOpeningDestination = 'none';
  let opening = false;
  let readProtection: ThreadReadProtection | undefined;
  // A permalink replacement can carry this explicit choice to exactly one visit.
  let deliberateLatest: boolean | string = false;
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
  const threadDestination = (visit: string, nextVisit: InitialDestination = 'none') =>
    threadVisit === visit ? destination : deliberateLatest === visit ? 'latest' : nextVisit;
  // Only the render planning the next visit can use the route's initial destination.
  const isOpeningThread = (visit: string, nextVisit: InitialDestination = 'none') =>
    threadVisit === visit ? opening : automaticallyPlaced(threadDestination(visit, nextVisit));
  const allowsThreadGapRead = () => deliberateLatest !== false;
  const mayFollowThreadEdge = () =>
    allowsThreadGapRead() ||
    ((readProtection === undefined || readProtection === 'end') &&
      destination !== 'pending' &&
      !(opening && typeof destination === 'object'));
  return {
    commitThreadVisit: (
      visit: string,
      initialDestination: InitialDestination,
      restoredProtection?: ThreadReadProtection
    ) => {
      if (threadVisit === visit) return;
      destination = threadDestination(visit, initialDestination);
      threadVisit = visit;
      cancelPins();
      opening = automaticallyPlaced(destination);
      readProtection = destination === 'restore' ? restoredProtection : undefined;
      deliberateLatest = deliberateLatest === visit;
      contact = undefined;
      rowLayers.clear();
    },
    carryLatestTo: (visit: string) => {
      deliberateLatest = visit;
    },
    isOpeningThread,
    isOpeningThreadAtLatest: (visit: string, nextVisit: InitialDestination = 'none') =>
      isOpeningThread(visit, nextVisit) && threadDestination(visit, nextVisit) === 'latest',
    threadDestination,
    resolveThreadOpening: (visit: string, choice: ThreadOpeningChoice) => {
      if (threadVisit !== visit || destination !== 'pending') return false;
      // After takeover this decision is only about receipts, not where to place a divider.
      destination = opening ? choice : 'none';
      if (choice === 'gap' || (typeof choice === 'object' && choice.incomplete)) {
        readProtection = 'gap';
      } else if (typeof choice === 'object') {
        readProtection = opening || readProtection === 'end' ? 'end' : 'unreached';
      } else {
        readProtection = undefined;
      }
      return true;
    },
    threadReadProtection: (visit: string, restoredProtection?: ThreadReadProtection) =>
      threadVisit === visit ? readProtection : restoredProtection,
    confirmThreadOpeningCoverage: (visit: string) => {
      if (threadVisit !== visit || opening || readProtection !== 'gap') return false;
      // A prepend can preserve the fallback's edge, leaving recovered unread rows above it.
      readProtection = 'unreached';
      return true;
    },
    reachThreadEdge: (visit: string) => {
      if (threadVisit !== visit || opening) return false;
      // A real arrival can precede receipt proof. Pending still blocks reads, and an
      // actual gap will discard this arrival rather than crediting it after a prepend.
      if (readProtection !== 'unreached' && !(destination === 'pending' && !readProtection))
        return false;
      readProtection = 'end';
      return true;
    },
    completeUnreadPlacement: (visit: string) => {
      if (threadVisit === visit) opening = false;
    },
    allowsThreadGapRead,
    mayFollowThreadEdge,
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
      if (destination === 'pending') destination = 'latest';
      deliberateLatest ||= true;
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
      canAutoWrite() &&
      (intent !== undefined ||
        (mayFollowThreadEdge() && !!scroll && isAtLatestEdge(scroll, latestAtTop))),
    onSettledAtEnd: () => {
      // Landing one live frame does not settle a send: its durable reply can grow again.
      if (intent !== 'own-send') intent = undefined;
    },
    shouldApply: (count: number) => count > canceledThrough,
  };
};

export type BottomFollowOwner = ReturnType<typeof createBottomFollowOwner>;
