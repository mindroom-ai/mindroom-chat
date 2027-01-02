import { isLeavingForTabHandoff, leavePage } from '../../boot/inviteFragment';

export const LIVE_TAB_LOCK = 'mindroom-live-tab';
export const PAUSED_TAB_KEY = 'mindroom.pausedTab';

type Status = 'starting' | 'paused' | 'busy' | 'waiting' | 'live';
type Message = { type: 'ask'; id: string; force: boolean } | { type: 'busy'; id: string };
type Bid = { ask: Extract<Message, { type: 'ask' }>; controller: AbortController; timer: number };

const pausedSession = (): string | null => {
  try {
    return sessionStorage.getItem(PAUSED_TAB_KEY);
  } catch {
    return null;
  }
};

export const clearPausedTab = (): void => {
  try {
    sessionStorage.removeItem(PAUSED_TAB_KEY);
  } catch {
    // The lock does not depend on storage.
  }
};

export const createLiveTab = (
  locks: LockManager | undefined,
  sessionId: string,
  onLive: (previousSessionId: string) => void,
  activeSessionId = () => sessionId
) => {
  let status: Status = 'starting';
  let pending: Bid | undefined;
  let ownsLock = false;
  let wouldLoseWork: (() => boolean) | undefined;
  const listeners = new Set<() => void>();
  const channel =
    locks && typeof BroadcastChannel !== 'undefined'
      ? new BroadcastChannel(LIVE_TAB_LOCK)
      : undefined;
  const marked = pausedSession();
  const visible = () => document.visibilityState === 'visible';
  const update = (next: Status) => {
    status = next;
    listeners.forEach((listener) => listener());
  };
  const finishBid = () => {
    if (!pending) return;
    window.clearTimeout(pending.timer);
    pending = undefined;
  };
  const cancelBid = (next: Status) => {
    pending?.controller.abort();
    finishBid();
    update(next);
  };
  const goLive = () => {
    clearPausedTab();
    onLive(locks ? (marked ?? sessionId) : sessionId);
    update('live');
    // Only the browser can release ownership, when the document goes away.
    return new Promise<never>(() => undefined);
  };

  const bid = (force = false) => {
    if (!locks || ownsLock) return;
    if (pending) {
      channel?.postMessage(pending.ask);
      return;
    }
    const ask: Bid['ask'] = { type: 'ask', id: crypto.randomUUID(), force };
    const controller = new AbortController();
    const { signal } = controller;
    update('starting');
    pending = { ask, controller, timer: window.setTimeout(() => update('waiting'), 5_000) };
    void locks
      .request(LIVE_TAB_LOCK, { signal }, async () => {
        ownsLock = true;
        const { pending: queued } = await locks.query();
        if (!signal.aborted && !queued?.some((entry) => entry.name === LIVE_TAB_LOCK)) {
          finishBid();
          return goLive();
        }
        ownsLock = false;
        if (!signal.aborted) cancelBid('paused');
        return undefined;
      })
      .catch(() => {
        if (signal.aborted) return;
        ownsLock = false;
        cancelBid('paused');
      });
    channel?.postMessage(ask);
  };

  channel?.addEventListener('message', (event: MessageEvent<Message | null>) => {
    const message = event.data;
    if (!message) return;
    if (
      message.type === 'busy' &&
      pending?.ask.id === message.id &&
      !pending.ask.force &&
      !ownsLock
    ) {
      cancelBid('busy');
    }
    if (message.type !== 'ask' || !ownsLock || isLeavingForTabHandoff()) return;
    if (status !== 'live') {
      // A newer ask can arrive while query is still in flight.
      if (pending) cancelBid('paused');
    } else if (!message.force && wouldLoseWork?.()) {
      channel.postMessage({ type: 'busy', id: message.id });
    } else {
      try {
        sessionStorage.setItem(PAUSED_TAB_KEY, activeSessionId());
      } catch {
        // Even without the marker the next visible tab can acquire the lock.
      }
      leavePage(undefined, { tabHandoff: true });
    }
  });

  if (locks) {
    document.addEventListener('visibilitychange', () => {
      if (!visible() && pending) cancelBid('paused');
      if (visible() && !pending && !ownsLock) bid();
    });
    window.addEventListener('pageshow', (event) => {
      if (event.persisted && status === 'live') leavePage(undefined, { tabHandoff: true });
    });
    if (visible() && marked === null) bid();
    else {
      void locks
        .request(LIVE_TAB_LOCK, { ifAvailable: true }, (lock) => {
          if (pending) return undefined;
          if (!lock) return update('paused');
          ownsLock = true;
          return goLive();
        })
        .catch(() => update('paused'));
    }
  } else {
    void goLive();
  }

  return {
    getSnapshot: () => status,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    bid,
    watchWork: (check: () => boolean) => {
      wouldLoseWork = check;
      return () => {
        if (wouldLoseWork === check) wouldLoseWork = undefined;
      };
    },
  };
};
