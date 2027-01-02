import { leavePage } from '../../boot/inviteFragment';
import { accountOperationInFlight } from '../account/lifecycle/accountOperation';
import { liveTabWouldLoseWork } from '../account/lifecycle/liveTabWork';

export const LIVE_TAB_LOCK = 'mindroom-live-tab';
export const PAUSED_TAB_KEY = 'mindroom.pausedTab';

type Status = 'starting' | 'paused' | 'busy' | 'waiting' | 'live';
type Message = { type: 'ask'; id: string; force: boolean } | { type: 'busy'; id: string };
type Bid = { id: string; force: boolean; controller: AbortController; timer: number };

const entryState = () => (window.history.state ?? {}) as Record<string, unknown>;

const writeMarker = (sessionId?: string) => {
  const state = { ...entryState() };
  if (sessionId !== undefined) state[PAUSED_TAB_KEY] = sessionId;
  else if (Object.hasOwn(state, PAUSED_TAB_KEY)) delete state[PAUSED_TAB_KEY];
  else return;
  try {
    window.history.replaceState(state, '');
  } catch {
    // A browser can refuse history writes; the lock still guards this document.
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
  const marker = locks && entryState()[PAUSED_TAB_KEY];
  const marked = typeof marker === 'string' ? marker : undefined;
  let previousSessionId = locks ? (marked ?? activeSessionId()) : undefined;
  const visible = () => document.visibilityState === 'visible';

  const mark = (sessionId: string | undefined) => writeMarker(sessionId ?? '');
  const update = (next: Status) => {
    if (next === 'paused' || next === 'busy') mark(previousSessionId);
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
    writeMarker();
    try {
      onLive();
    } catch (error) {
      globalThis.reportError?.(error);
    }
    update('live');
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
    else if (!message.force && (accountOperationInFlight() || liveTabWouldLoseWork()))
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
    takePreviousSessionId: () => {
      const id = previousSessionId;
      previousSessionId = undefined;
      return id;
    },
  };
};
