import {
  ClientEvent,
  Direction,
  SyncState,
  ThreadEvent,
  type MatrixClient,
  type Thread,
} from 'matrix-js-sdk';
import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { isNativeIOS } from '../native/nativeSso';
import { loadSkippedThread } from '../event-store/threads/roomThreadList';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { INTERACTION_IDLE_POLL_MS, isNavigationMotionActive } from '../navigation/interactionIdle';

import { useOptionalSyncEngine, type SyncEngine } from '../event-store/engine';
import { isCompleteFetchedThreadSnapshot } from '../event-store/cache/threadCacheSnapshot';
import { hasLoadedFirstThreadPage } from '../event-store/sdk/threadBootstrapSdk';
import { getKnownThreadReplyCount } from '../event-store/threads/threadUtils';
import {
  getFirstLinkedTimeline,
  getThreadTimelineEvents,
} from '../event-store/timeline/linkedTimelines';

/** Cards scrolled past within this time do not load their thread. */
export const SHOWN_THREAD_DWELL_MS = 500;

const MAX_SPECULATIVE_INITS = 2;
type ListTravel = { blockedUntil: number };
type LoadSkipped = () => ReturnType<typeof loadSkippedThread>;
type ShownInit = {
  thread?: Thread | null;
  load?: LoadSkipped;
  loading?: boolean;
  syncCount: number;
  engine?: SyncEngine;
  travel?: ListTravel | undefined;
};
const shownInits = new Set<ShownInit>();
let activeInits = 0;
let retryInits: ReturnType<typeof setTimeout> | undefined;

const persistShownThreadPage = async (
  engine: SyncEngine,
  thread: Thread,
  persist: ReturnType<SyncEngine['persist']['forRoom']>
) => {
  const events = getThreadTimelineEvents(thread);
  const first = getFirstLinkedTimeline(
    thread.getUnfilteredTimelineSet().getLiveTimeline(),
    Direction.Backward
  );
  const beforeToken = first.getBackwardPaginationTokenForCache();
  const relationSnapshotComplete = beforeToken === null;
  const rootEvent = thread.rootEvent;
  const expectedReplyCount = rootEvent ? getKnownThreadReplyCount(rootEvent) : undefined;
  // The SDK's mapper may still be decrypting replies when initialize() settles.
  await Promise.allSettled(
    events
      .filter((event) => event.isEncrypted())
      .map((event) => engine.mx.decryptEventIfNeeded(event))
  );
  if (!persist.isCurrent()) return;
  const snapshotComplete = isCompleteFetchedThreadSnapshot(
    thread.room,
    thread.id,
    rootEvent,
    events,
    beforeToken,
    expectedReplyCount
  );
  persist.persistThreadEventCache(
    thread.id,
    events,
    rootEvent,
    beforeToken,
    true,
    snapshotComplete,
    expectedReplyCount,
    relationSnapshotComplete
  );
};

const clearInitRetry = () => {
  clearTimeout(retryInits);
  retryInits = undefined;
};

const startShownInits = () => {
  clearInitRetry();
  let retryAfter = Infinity;
  for (const attempt of shownInits) {
    if (activeInits >= MAX_SPECULATIVE_INITS) return;
    if (isNavigationMotionActive()) {
      retryAfter = INTERACTION_IDLE_POLL_MS;
      break;
    }
    const blockedFor = attempt.travel ? attempt.travel.blockedUntil - performance.now() : 0;
    if (blockedFor > 0) {
      retryAfter = Math.min(retryAfter, blockedFor);
      continue;
    }
    shownInits.delete(attempt);
    const { engine, thread } = attempt;
    let persist: (() => void) | undefined;
    const initialize = (target: Thread) => {
      const roomPersist = engine?.persist.forRoom(target.room);
      if (engine && roomPersist)
        persist = () => {
          if (roomPersist.isCurrent() && hasLoadedFirstThreadPage(target))
            void persistShownThreadPage(engine, target, roomPersist).catch(() => undefined);
        };
      return target.initialize();
    };
    const load = thread ? undefined : attempt.load?.();
    attempt.loading = !!load;
    const pending = thread
      ? initialize(thread)
      : load?.then((target) => target && initialize(target));
    if (!pending) continue;
    activeInits += 1;
    const release = () => {
      attempt.loading = false;
      activeInits -= 1;
      startShownInits();
    };
    // A failed initialization can be tried again on reconnect; it must release its lane.
    void pending.then(() => {
      release();
      persist?.();
    }, release);
  }
  if (retryAfter < Infinity) retryInits = setTimeout(startShownInits, retryAfter);
};

type LiveSync = { count: number; listeners: Set<() => void> };

const liveSyncs = new WeakMap<MatrixClient, LiveSync>();

/** Counts the client's returns to live sync: the first `/sync` response and each reconnect. */
const getLiveSync = (mx: MatrixClient): LiveSync => {
  let liveSync = liveSyncs.get(mx);
  if (!liveSync) {
    const created: LiveSync = {
      count: mx.getSyncState() === SyncState.Syncing ? 1 : 0,
      listeners: new Set(),
    };
    mx.on(ClientEvent.Sync, (state, previous) => {
      if (state !== SyncState.Syncing || previous === SyncState.Syncing) return;
      created.count += 1;
      created.listeners.forEach((listener) => listener());
    });
    liveSyncs.set(mx, created);
    liveSync = created;
  }
  return liveSync;
};

// Thread lists render every card, so one shared observer reports which are on screen, and one per
// list which are near its view.
type Observed = {
  observer: IntersectionObserver;
  listeners: Map<Element, (visible: boolean) => void>;
};

const createObserved = (options?: IntersectionObserverInit): Observed => {
  const listeners = new Map<Element, (visible: boolean) => void>();
  const observer = new IntersectionObserver(
    (entries) => entries.forEach((entry) => listeners.get(entry.target)?.(entry.isIntersecting)),
    options
  );
  return { observer, listeners };
};

let viewportObserved: Observed | undefined;
const listObserved = new WeakMap<Element, Observed>();

/** A card a list's height above or below the list's view counts as near it. */
const observedFor = (list: Element | undefined): Observed => {
  if (!list) {
    viewportObserved ??= createObserved();
    return viewportObserved;
  }
  let observed = listObserved.get(list);
  if (!observed) {
    observed = createObserved({ root: list, rootMargin: '100% 0px' });
    listObserved.set(list, observed);
  }
  return observed;
};

const observeVisibility = (
  element: Element,
  onChange: (visible: boolean) => void,
  list?: Element
) => {
  if (typeof IntersectionObserver === 'undefined') {
    onChange(true);
    return () => undefined;
  }
  const { observer, listeners } = observedFor(list);
  listeners.set(element, onChange);
  observer.observe(element);
  return () => {
    listeners.delete(element);
    observer.unobserve(element);
  };
};

type ListScroll = { scrolled: boolean; listeners: Set<() => void>; travel: ListTravel | undefined };
const listScrolls = new WeakMap<Element, ListScroll>();

/** Whether the list has scrolled since it was first shown, and who to tell when it does. */
const getListScroll = (list: Element): ListScroll => {
  let state = listScrolls.get(list);
  if (!state) {
    const travel = list.hasAttribute('data-defer-fast-thread-inits')
      ? { blockedUntil: -Infinity }
      : undefined;
    const created: ListScroll = { scrolled: false, listeners: new Set(), travel };
    let top = travel ? list.scrollTop : 0;
    list.addEventListener(
      'scroll',
      () => {
        if (travel) {
          const next = list.scrollTop;
          if (next !== top) {
            const height = list.clientHeight;
            if (height > 0) {
              // Travel spends one dwell per viewport in either direction, and time earns it back.
              // Keep at most one dwell of lead or debt so a large jump cannot starve warming.
              const now = performance.now();
              travel.blockedUntil = Math.min(
                now + SHOWN_THREAD_DWELL_MS,
                Math.max(now - SHOWN_THREAD_DWELL_MS, travel.blockedUntil) +
                  (Math.abs(next - top) / height) * SHOWN_THREAD_DWELL_MS
              );
            }
            top = next;
          }
        }
        if (created.scrolled) return;
        created.scrolled = true;
        created.listeners.forEach((listener) => listener());
      },
      { once: !travel, passive: true }
    );
    listScrolls.set(list, created);
    state = created;
  }
  return state;
};

type ShownCard = {
  engine?: SyncEngine;
  mounted: boolean;
  element?: Element | null;
  list?: Element | null;
  scroll?: ListScroll;
  visible?: boolean;
  near?: boolean;
  unobserveViewport?: (() => void) | undefined;
  unobserveList?: (() => void) | undefined;
  thread?: Thread | null | undefined;
  load?: LoadSkipped | undefined;
  syncCount: number;
  timer?: ReturnType<typeof setTimeout> | undefined;
  armed?: ShownInit | undefined;
};

const cancelDwell = (card: ShownCard) => {
  clearTimeout(card.timer);
  card.timer = undefined;
  if (card.armed && shownInits.delete(card.armed) && shownInits.size === 0) clearInitRetry();
  card.armed = undefined;
};

const syncDwell = (card: ShownCard) => {
  const { thread, load, syncCount, visible, near, engine } = card;
  if ((!thread && !load) || !(visible || near) || syncCount === 0) {
    cancelDwell(card);
    return;
  }
  // Discovering the same thread in render after ThreadEvent.New must not restart its dwell.
  if (
    card.armed &&
    card.armed.thread === thread &&
    card.armed.load === load &&
    card.armed.syncCount === syncCount &&
    card.armed.engine === engine
  )
    return;
  cancelDwell(card);
  const attempt: ShownInit = { thread, load, syncCount, engine, travel: card.scroll?.travel };
  card.armed = attempt;
  card.timer = setTimeout(() => {
    card.timer = undefined;
    shownInits.add(attempt);
    startShownInits();
  }, SHOWN_THREAD_DWELL_MS);
};

const observeCard = (card: ShownCard) => {
  const { element, list, scroll } = card;
  if (!element) return;
  card.unobserveViewport ??= observeVisibility(element, (visible) => {
    card.visible = visible;
    syncDwell(card);
  });
  if (list && scroll?.scrolled) {
    card.unobserveList ??= observeVisibility(
      element,
      (near) => {
        card.near = near;
        syncDwell(card);
      },
      list
    );
  }
};

const unobserveCard = (card: ShownCard) => {
  card.unobserveViewport?.();
  card.unobserveList?.();
  card.unobserveViewport = card.unobserveList = undefined;
  card.visible = card.near = false;
  syncDwell(card);
};

/**
 * The SDK leaves listed threads summary-only until they are opened or shown.
 * A card on screen needs the thread's latest page, edits and counts, so load it once the client is live,
 * which keeps `/sync` ahead of it, and again after a reconnect if that attempt failed.
 * Returns the ref for an element of the card. A card in a list view passes the view as
 * `scrollRoot`: once the reader scrolls the list, a card within a list's height above or below
 * the view counts as shown too, so its thread loads before the card scrolls in and its title and
 * preview, and its height with them, do not change while the reader looks at it. A list that has
 * not scrolled loads only the cards on screen, as a reader who opens it and reads the top needs.
 */
export const useInitializeShownThread = (
  roomId: string,
  threadRootId: string | undefined,
  scrollRoot?: RefObject<Element | null>
) => {
  const mx = useMatrixClient();
  const engine = useOptionalSyncEngine();
  const room = mx.getRoom(roomId);
  const thread = threadRootId ? room?.getThread(threadRootId) : undefined;
  const nativeIOS = isNativeIOS();
  const load = useMemo(
    () =>
      nativeIOS && room && threadRootId ? () => loadSkippedThread(room, threadRootId) : undefined,
    [nativeIOS, room, threadRootId]
  );
  const controller = useRef<ShownCard>({ mounted: false, syncCount: 0 });

  useEffect(() => {
    const card = controller.current;
    card.mounted = true;
    const list = scrollRoot?.current ?? null;
    card.list = list;
    const scroll = list ? getListScroll(list) : undefined;
    card.scroll = scroll;
    const onScrolled = () => observeCard(card);
    if (scroll && !scroll.scrolled) scroll.listeners.add(onScrolled);
    observeCard(card);
    return () => {
      card.mounted = false;
      scroll?.listeners.delete(onScrolled);
      unobserveCard(card);
      card.list = null;
      card.scroll = undefined;
    };
  }, [scrollRoot]);

  // Replace stale queued work at commit if a card is reused for a different thread.
  useLayoutEffect(() => {
    const card = controller.current;
    card.engine = engine;
    const liveSync = getLiveSync(mx);
    const onSync = () => {
      card.syncCount = liveSync.count;
      syncDwell(card);
    };
    const onNewThread = (created: Thread) => {
      if (created.id !== threadRootId) return;
      card.thread = created;
      if (card.armed?.loading) card.armed.thread = created;
      syncDwell(card);
    };
    const waiting = !thread && room && threadRootId;
    if (waiting) room.on(ThreadEvent.New, onNewThread);
    card.load = load;
    card.thread = thread ?? (waiting ? room.getThread(threadRootId) : undefined);
    liveSync.listeners.add(onSync);
    onSync();
    return () => {
      liveSync.listeners.delete(onSync);
      if (waiting) room.removeListener(ThreadEvent.New, onNewThread);
    };
  }, [engine, load, mx, room, thread, threadRootId]);

  return useCallback((node: Element | null) => {
    const card = controller.current;
    if (node === card.element) return;
    unobserveCard(card);
    card.element = node;
    if (node && card.mounted) observeCard(card);
  }, []);
};
