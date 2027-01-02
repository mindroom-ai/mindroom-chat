import { leavePage } from '../../boot/inviteFragment';
import { accountOperationInFlight } from '../account/lifecycle/accountOperation';

export const LIVE_TAB_LOCK = 'mindroom-live-tab';
export const PAUSED_TAB_KEY = 'mindroom.pausedTab';

type Status = 'starting' | 'paused' | 'busy' | 'waiting' | 'live';
type Message = { type: 'ask'; id: string; force: boolean } | { type: 'busy'; id: string };
type Bid = { id: string; force: boolean; controller: AbortController; timer: number };

const withTabStorage = <T>(action: (storage: Storage) => T): T | undefined => {
  try {
    return action(sessionStorage);
  } catch {
    return undefined;
  }
};

export const createLiveTab = (
  locks: LockManager | undefined,
  activeSessionId: () => string | undefined,
  onLive: () => void,
  addAccountOpen: () => boolean = () => false
) => {
  let status: Status = 'starting';
  let pending: Bid | undefined;
  let superseded = false;
  let wouldLoseWork: (() => boolean) | undefined;
  const listeners = new Set<() => void>();
  const channel =
    locks && typeof BroadcastChannel !== 'undefined'
      ? new BroadcastChannel(LIVE_TAB_LOCK)
      : undefined;
  const marked = locks && withTabStorage((store) => store.getItem(PAUSED_TAB_KEY));
  let previousSessionId = locks ? (marked ?? activeSessionId()) : undefined;
  const visible = () => document.visibilityState === 'visible';

  const update = (next: Status) => {
    status = next;
    listeners.forEach((listener) => listener());
  };
  const cancelBid = () => {
    pending?.controller.abort();
    window.clearTimeout(pending?.timer);
    pending = undefined;
  };
  const goLive = () => {
    cancelBid();
    withTabStorage((store) => store.removeItem(PAUSED_TAB_KEY));
    try {
      onLive();
    } catch (error) {
      globalThis.reportError?.(error);
    }
    update('live');
  };
  const yieldTab = (sessionId: string | undefined) => {
    withTabStorage((store) => store.setItem(PAUSED_TAB_KEY, sessionId ?? ''));
    leavePage(undefined, { tabHandoff: true });
  };

  const request = (signal?: AbortSignal) => {
    const obsolete = () => status === 'live' || signal?.aborted || (!signal && pending);
    void locks
      ?.request(LIVE_TAB_LOCK, signal ? { signal } : { ifAvailable: true }, (lock) => {
        if (obsolete()) return;
        if (!lock) return update('paused');
        if (superseded) {
          cancelBid();
          // This document never opened an account. Its address still belongs to the old one.
          yieldTab(previousSessionId);
        } else goLive();
        return new Promise<never>(() => undefined);
      })
      .catch(() => {
        if (!obsolete()) goLive();
      });
  };

  const bid = (force = false) => {
    if (!locks || status === 'live') return;
    const forced = force || pending?.force === true;
    cancelBid();
    superseded = false;
    const controller = new AbortController();
    const id = crypto.randomUUID();
    pending = {
      id,
      force: forced,
      controller,
      timer: window.setTimeout(() => update('waiting'), 5_000),
    };
    request(controller.signal);
    update('starting');
    channel?.postMessage({ type: 'ask', id, force: forced });
  };

  channel?.addEventListener('message', (event: MessageEvent<Message | null>) => {
    const message = event.data;
    if (message?.type === 'busy' && pending?.id === message.id && !pending.force) {
      cancelBid();
      update('busy');
    }
    if (message?.type !== 'ask') return;
    if (status !== 'live') superseded = true;
    else if (
      !message.force &&
      (accountOperationInFlight() || addAccountOpen() || wouldLoseWork?.())
    )
      channel.postMessage({ type: 'busy', id: message.id });
    else yieldTab(activeSessionId());
  });

  if (locks) {
    document.addEventListener('visibilitychange', () => {
      if (visible()) bid();
      else if (pending) {
        cancelBid();
        update('paused');
      }
    });
    window.addEventListener('pageshow', (event) => {
      if (event.persisted && status === 'live') leavePage(undefined, { tabHandoff: true });
    });
    if (visible() && marked == null) bid();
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
    takePreviousSessionId: () => {
      const id = previousSessionId;
      previousSessionId = undefined;
      return id;
    },
  };
};
