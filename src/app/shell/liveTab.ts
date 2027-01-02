import { leavePage } from '../../boot/inviteFragment';
import { accountOperationInFlight } from '../account/lifecycle/accountOperation';

export const LIVE_TAB_LOCK = 'mindroom-live-tab';
export const PAUSED_TAB_KEY = 'mindroom.pausedTab';

type Status = 'starting' | 'paused' | 'busy' | 'waiting' | 'live';
type Message = { type: 'ask'; id: string; force: boolean } | { type: 'busy'; id: string };
type Bid = { ask: Extract<Message, { type: 'ask' }>; controller: AbortController; timer: number };

const withTabStorage = <T>(action: (storage: Storage) => T): T | undefined => {
  try {
    return action(sessionStorage);
  } catch {
    return undefined;
  }
};

export const clearPausedTab = () => withTabStorage((store) => store.removeItem(PAUSED_TAB_KEY));

export const createLiveTab = (
  locks: LockManager | undefined,
  sessionId: string,
  onLive: (previousSessionId: string) => void,
  activeSessionId = () => sessionId
) => {
  let status: Status = 'starting';
  let pending: Bid | undefined;
  let ownsLock = false;
  let queryAgain = false;
  let wouldLoseWork: (() => boolean) | undefined;
  const listeners = new Set<() => void>();
  const channel =
    locks && typeof BroadcastChannel !== 'undefined'
      ? new BroadcastChannel(LIVE_TAB_LOCK)
      : undefined;
  const marked = locks && withTabStorage((store) => store.getItem(PAUSED_TAB_KEY));
  const visible = () => document.visibilityState === 'visible';

  const update = (next: Status) => {
    status = next;
    listeners.forEach((listener) => listener());
  };

  const finishBid = (next: Status) => {
    pending?.controller.abort();
    globalThis.clearTimeout(pending?.timer);
    pending = undefined;
    update(next);
  };

  const goLive = () => {
    clearPausedTab();
    try {
      onLive(marked ?? sessionId);
    } catch (error) {
      // A startup callback failure must not release the lock or retry the callback.
      globalThis.reportError?.(error);
    }
    finishBid('live');
  };

  const request = (signal?: AbortSignal) => {
    if (!locks) return;
    const obsolete = () => status === 'live' || signal?.aborted || (!signal && pending);
    void locks
      .request(LIVE_TAB_LOCK, signal ? { signal } : { ifAvailable: true }, async (lock) => {
        if (obsolete()) return undefined;
        if (!lock) return update('paused');
        ownsLock = true;
        let snapshot;
        do {
          queryAgain = false;
          snapshot = await locks.query().catch(() => undefined);
        } while (queryAgain && !signal?.aborted);
        const queued = snapshot?.pending?.some(({ name }) => name === LIVE_TAB_LOCK);
        if (snapshot && !queued && !signal?.aborted) {
          goLive();
          // Only the departing document releases a live lock.
          return new Promise<never>(() => undefined);
        }
        ownsLock = false;
        if (!signal?.aborted) finishBid('paused');
        return undefined;
      })
      .catch(() => {
        if (obsolete()) return;
        // A lock manager that refuses requests cannot tell tabs apart.
        ownsLock = false;
        goLive();
      });
  };

  const bid = (force = false) => {
    if (!locks || ownsLock || status === 'live') return;
    if (!pending) {
      const ask: Bid['ask'] = { type: 'ask', id: crypto.randomUUID(), force };
      const controller = new AbortController();
      pending = { ask, controller, timer: window.setTimeout(() => update('waiting'), 5_000) };
      request(controller.signal);
      update('starting');
    }
    channel?.postMessage(pending.ask);
  };

  channel?.addEventListener('message', (event: MessageEvent<Message | null>) => {
    const message = event.data;
    const ask = pending?.ask;
    if (message?.type === 'busy' && ask?.id === message.id && !ask.force && !ownsLock)
      finishBid('busy');
    if (message?.type !== 'ask' || !ownsLock) return;
    if (status !== 'live') queryAgain = true;
    else if (
      !message.force &&
      (!listeners.size || accountOperationInFlight() || wouldLoseWork?.())
    ) {
      channel.postMessage({ type: 'busy', id: message.id });
    } else {
      withTabStorage((store) => store.setItem(PAUSED_TAB_KEY, activeSessionId()));
      leavePage(undefined, { tabHandoff: true });
    }
  });

  if (locks) {
    document.addEventListener('visibilitychange', () => {
      if (!visible() && pending) finishBid('paused');
      if (visible() && !pending) bid();
    });
    window.addEventListener('pageshow', (event) => {
      if (event.persisted && status === 'live') leavePage(undefined, { tabHandoff: true });
    });
    if (visible() && !marked) bid();
    else request();
  } else goLive();

  return {
    getSnapshot: () => status,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    bid,
    watchWork: (check: () => boolean) => {
      wouldLoseWork = check;
      return () => void (wouldLoseWork = undefined);
    },
  };
};
