import type { MutableRefObject } from 'react';
import type { MatrixEvent } from 'matrix-js-sdk';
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
// A real arrival is provisional until the history is verified. A confirmed gap drops it.
export type ThreadReadProtection = 'pending' | 'pending-at-edge' | 'gap' | 'unreached' | 'end';
export const isThreadReadProofPending = (protection: ThreadReadProtection | undefined) =>
  protection === 'pending' || protection === 'pending-at-edge';
export const allowsThreadEdgeRead = (protection: ThreadReadProtection | undefined) =>
  protection === undefined || protection === 'end';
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
  let previewTail: MatrixEvent | undefined;
  // A permalink replacement can carry this explicit choice to exactly one visit.
  let latestVisit: string | undefined;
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
    threadVisit === visit ? destination : latestVisit === visit ? 'latest' : nextVisit;
  // Only the render planning the next visit can use the route's initial destination.
  const isOpeningThread = (visit: string, nextVisit: InitialDestination = 'none') =>
    threadVisit === visit ? opening : automaticallyPlaced(threadDestination(visit, nextVisit));
  const threadReadProtection = (
    visit: string,
    nextVisit: InitialDestination = 'none',
    restored?: ThreadReadProtection
  ) => {
    if (threadVisit === visit) return readProtection;
    const next = threadDestination(visit, nextVisit);
    return next === 'restore' || (next === 'latest' && nextVisit === 'latest')
      ? restored
      : next === 'pending'
        ? 'pending'
        : undefined;
  };
  const mayFollowThreadEdge = () => allowsThreadEdgeRead(readProtection);
  const revokePlacement = () => {
    opening = false;
    if (destination === 'pending') destination = 'none';
  };
  return {
    commitThreadVisit: (
      visit: string,
      initialDestination: InitialDestination,
      restoredProtection?: ThreadReadProtection
    ) => {
      if (threadVisit === visit) return;
      readProtection = threadReadProtection(visit, initialDestination, restoredProtection);
      destination = threadDestination(visit, initialDestination);
      previewTail = undefined;
      threadVisit = visit;
      cancelPins();
      opening = automaticallyPlaced(destination);
      latestVisit = undefined;
      contact = undefined;
      rowLayers.clear();
    },
    carryLatestTo: (visit: string) => {
      latestVisit = visit;
    },
    isOpeningThread,
    isOpeningThreadAtLatest: (visit: string, nextVisit: InitialDestination = 'none') =>
      isOpeningThread(visit, nextVisit) && threadDestination(visit, nextVisit) === 'latest',
    threadDestination,
    threadReadProtection,
    threadPreviewTail: (visit: string) => (threadVisit === visit ? previewTail : undefined),
    resolveThreadOpening: (visit: string, choice: ThreadOpeningChoice, preview?: MatrixEvent) => {
      if (threadVisit !== visit || !isThreadReadProofPending(readProtection)) return false;
      const sameUnreadWindow =
        typeof destination === 'object' &&
        typeof choice === 'object' &&
        choice.eventId === destination.eventId &&
        !!choice.previewWindow &&
        choice.previewWindow === destination.previewWindow;
      if (previewTail)
        opening &&= typeof destination === 'object' ? sameUnreadWindow : choice === 'latest';
      if (opening) destination = choice;
      const reachedEdge =
        (!previewTail || sameUnreadWindow) && readProtection === 'pending-at-edge';
      previewTail = preview;
      if (preview) return true;
      if (choice === 'latest') readProtection = undefined;
      else if (choice === 'gap' || choice.incomplete) readProtection = 'gap';
      else readProtection = reachedEdge ? 'end' : 'unreached';
      return true;
    },
    confirmThreadOpeningCoverage: (visit: string) => {
      if (threadVisit !== visit || opening || readProtection !== 'gap') return false;
      // A prepend can preserve the fallback's edge, leaving recovered unread rows above it.
      readProtection = 'unreached';
      return true;
    },
    reachThreadEdge: (visit: string) => {
      if (threadVisit !== visit || opening) return false;
      if (readProtection === 'pending') readProtection = 'pending-at-edge';
      else if (readProtection === 'unreached') readProtection = 'end';
      else return false;
      return true;
    },
    completeUnreadPlacement: (visit: string) => {
      if (threadVisit !== visit || !opening) return;
      opening = false;
      if (readProtection === 'unreached') readProtection = 'end';
    },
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
      revokePlacement();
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
      revokePlacement();
      previewTail = undefined;
      readProtection = undefined;
      if (kind !== 'own-send') contact = undefined;
      rowLayers.clear();
      intent = kind === 'own-send' ? 'own-send' : 'explicit';
    },
    disarm: () => {
      revokePlacement();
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
