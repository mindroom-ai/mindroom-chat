import { leavePage } from '../../boot/inviteFragment';
import { accountOperationInFlight } from '../account/lifecycle/accountOperation';
import { liveTabWouldLoseWork } from '../account/lifecycle/liveTabWork';

export const LIVE_TAB_LOCK = 'mindroom-live-tab';
export const PAUSED_TAB_KEY = 'mindroom.pausedTab';

type Status = 'starting' | 'paused' | 'busy' | 'waiting' | 'live';
type Ask = { type: 'ask'; id: string; force: boolean };
type Message = Ask | { type: 'busy'; id: string };
type Bid = { ask: Ask; controller: AbortController; timer: number };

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
  onLive: () => void
) => {
  let status: Status = 'starting';
  let pending: Bid | undefined;
  let superseded = false;
  const listeners = new Set<() => void>();
  const channel =
    locks && typeof BroadcastChannel !== 'undefined'
      ? new BroadcastChannel(LIVE_TAB_LOCK)
      : undefined;
  const marked = locks && withTabStorage((store) => store.getItem(PAUSED_TAB_KEY));
  let previousSessionId = locks ? (marked ?? activeSessionId()) : undefined;

  const mark = (sessionId: string | undefined) =>
    withTabStorage((store) => store.setItem(PAUSED_TAB_KEY, sessionId ?? ''));
  const update = (next: Status) => {
    status = next;
    listeners.forEach((listener) => listener());
  };
  const cancelBid = () => {
    pending?.controller.abort();
    window.clearTimeout(pending?.timer);
    pending = undefined;
  };
  const settle = (next: 'paused' | 'busy' | 'live') => {
    cancelBid();
    if (next === 'live') {
      withTabStorage((store) => store.removeItem(PAUSED_TAB_KEY));
      onLive();
    } else mark(previousSessionId);
    update(next);
  };
  const yieldTab = (sessionId: string | undefined) => {
    mark(sessionId);
    leavePage(undefined, { tabHandoff: true });
  };

  const request = (signal?: AbortSignal) => {
    const obsolete = () => status === 'live' || signal?.aborted || (!signal && pending);
    void locks
      ?.request(LIVE_TAB_LOCK, signal ? { signal } : { ifAvailable: true }, (lock) => {
        if (obsolete()) return;
        if (!lock) return settle('paused');
        if (superseded) {
          cancelBid();
          // This document never opened an account. Its address still belongs to the old one.
          yieldTab(previousSessionId);
        } else settle('live');
        return new Promise<never>(() => undefined);
      })
      .catch(() => {
        if (!obsolete()) settle('live');
      });
  };

  const bid = (force = false) => {
    if (!locks || status === 'live') return;
    const ask: Ask = {
      type: 'ask',
      id: crypto.randomUUID(),
      force: force || pending?.ask.force === true,
    };
    cancelBid();
    superseded = false;
    const controller = new AbortController();
    pending = { ask, controller, timer: window.setTimeout(() => update('waiting'), 5_000) };
    request(controller.signal);
    update('starting');
    channel?.postMessage(ask);
  };

  channel?.addEventListener('message', (event: MessageEvent<Message | null>) => {
    const message = event.data;
    if (message?.type === 'busy' && pending?.ask.id === message.id && !pending.ask.force)
      settle('busy');
    if (message?.type !== 'ask') return;
    if (status !== 'live') superseded = true;
    else if (!message.force && (accountOperationInFlight() || liveTabWouldLoseWork()))
      channel.postMessage({ type: 'busy', id: message.id });
    else yieldTab(activeSessionId());
  });

  if (locks) {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') bid();
      else if (pending) settle('paused');
    });
    window.addEventListener('pageshow', (event) => {
      if (event.persisted && status === 'live') leavePage(undefined, { tabHandoff: true });
    });
    if (document.visibilityState === 'visible' && marked == null) bid();
    else request();
  } else settle('live');

  return {
    getSnapshot: () => status,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    bid,
    takePreviousSessionId: () => {
      const id = previousSessionId;
      previousSessionId = undefined;
      return id;
    },
  };
};
