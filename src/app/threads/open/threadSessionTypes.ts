import type { EventTimeline, MatrixClient, MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import type { CacheStoreWriteLease } from '../../event-store/cache/eventRepository';
import type { PersistThreadEventCache } from '../../event-store/engine/enginePersistFacade';
import type { ThreadCacheCoverage } from '../../event-store/threads/types';
import type { ScheduleReconcileFn } from './threadOpenCacheFirst';

export type ThreadRoute = Readonly<{
  roomId: string;
  threadId: string;
  eventId?: string;
}>;
export type ThreadOpenLease = Readonly<{ roomId: string; threadId: string; generation: number }>;
export type PendingThreadTarget = Readonly<{
  requestId: number;
  threadId: string;
  eventId: string;
  highlight: boolean;
  restoreOffset?: number;
  align?: 'start';
  attempts: number;
}>;
export type ThreadSessionSnapshot = Readonly<{
  route: ThreadRoute;
  open: Readonly<{
    loadError: boolean;
    initialCacheHydrated: boolean;
    sdkReady: boolean;
    /** The initial cache lookup and SDK opening work, including the latest refresh, are done. */
    settled: boolean;
    /** The first paint waits for the replies the open's first rows would leave out. */
    firstPaintHeld: boolean;
    editResetEpoch: number;
    /** A verified permalink row, not evidence of loaded thread history. */
    detachedTarget?: MatrixEvent;
  }>;
  history: Readonly<{
    hasMoreCachedBack: boolean;
    /** Additional rows in IndexedDB, not merely a server cursor stored there. */
    hasOlderCachedPages: boolean;
    tailLoaded: boolean;
    backwardBoundaryConfirmed: boolean;
    loadError: boolean;
    retryableLoadError?: boolean;
    initialBackwardLoading: boolean;
    cacheCoverage?: ThreadCacheCoverage;
    confirmedSdkReplyCount?: number;
  }>;
  timelineRevision: number;
  targetRevision: number;
}>;
export type ThreadTargetCommands = {
  getPending(): PendingThreadTarget | undefined;
  queue(input: {
    threadId: string;
    eventId: string;
    highlight: boolean;
    restoreOffset?: number;
    align?: 'start';
    onScroll?: (success: boolean) => void;
  }): void;
  complete(requestId: number, success: boolean): void;
  discard(requestId: number): void;
  advanceAttempt(requestId: number): void;
  wakeRetry(requestId: number): void;
};
export type ThreadRenderPort = {
  reset(threadId: string): void;
  /** An empty batch with fetched events confirms ownership without publishing new render rows. */
  append(
    threadId: string,
    events: MatrixEvent[],
    cacheLease?: CacheStoreWriteLease,
    liveEvents?: MatrixEvent[]
  ): void;
  /** The rows the timeline shows for the thread once its first paint is let through. */
  getEvents(threadId: string): MatrixEvent[];
};
export type InitialThreadPlace = { eventId: string; offset: number; finish: () => void };
export type ThreadOpenRuntime = {
  room: Room;
  mx: MatrixClient;
  sessionId: string;
  beginCacheWrite: () => PersistThreadEventCache;
  reconcile: ScheduleReconcileFn;
  render: ThreadRenderPort;
  debugTraceId?: string;
  isForkDraft?: boolean;
  onThreadLoadError?: (threadId: string) => void;
  onThreadHistoryUnavailable?: () => void;
  readInitialPlace?: () => InitialThreadPlace | undefined;
};
export type ThreadCacheContinuation = Readonly<{
  token: string;
  cacheLease: CacheStoreWriteLease;
  live: EventTimeline;
  start: EventTimeline;
}>;
export type ThreadPageCommit =
  | {
      kind: 'back-cache';
      events: MatrixEvent[];
      cacheLease: CacheStoreWriteLease;
      unbackedBackwardGap: boolean;
      beforeToken?: string | null;
      hasOlderCachedPages: boolean;
      confirmedBackwardStart?: EventTimeline;
    }
  | { kind: 'back-network'; confirmedBackwardStart?: EventTimeline }
  | {
      kind: 'back-cache-continuation';
      continuation: ThreadCacheContinuation;
      events: MatrixEvent[];
      nextToken: string | null | undefined; // Undefined means the server repeated its token.
    };
export type ThreadSessionCommands = {
  startOpen(runtime: ThreadOpenRuntime, deferWork?: boolean): () => void;
  refreshLatest(threadId: string, runtime: ThreadOpenRuntime): Promise<boolean>;
  commitPage(lease: ThreadOpenLease, page: ThreadPageCommit): boolean;
  readCacheContinuation(lease: ThreadOpenLease): ThreadCacheContinuation | undefined;
  markBackwardExhausted(lease: ThreadOpenLease): void;
  observeLiveTail(threadId: string): void;
  confirmBackwardRecovery(thread: Thread): void;
  notifyEventsChanged(): void;
  readEditResetEpoch(): number;
  captureLease(): ThreadOpenLease | undefined;
  isCurrent(lease: ThreadOpenLease): boolean;
};
export type ThreadSession = {
  snapshot: ThreadSessionSnapshot;
  commands: ThreadSessionCommands;
  targets: ThreadTargetCommands;
};

export type ThreadPrependViewportPort = {
  onAccepted(): void;
  waitForQuiescence(): Promise<void>;
};
export type ThreadPagination = {
  paginateBack(): Promise<void>;
  paginateBackForFind(): Promise<boolean>;
  isPending(): boolean;
};
