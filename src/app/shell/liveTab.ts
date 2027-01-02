import { leavePage } from '../../boot/inviteFragment';
import { accountOperationInFlight } from '../account/lifecycle/accountOperation';
import { liveTabWouldLoseWork } from '../account/lifecycle/liveTabWork';
import { forgetCallResume } from '../lib/callResumeStorage';

export const LIVE_TAB_LOCK = 'mindroom-live-tab';
export const PAUSED_TAB_KEY = 'mindroom.pausedTab';

type Status = 'starting' | 'paused' | 'busy' | 'waiting' | 'live';
type Message = { type: 'ask'; id: string; force: boolean } | { type: 'busy'; id: string };
type Bid = { id: string; force: boolean; controller: AbortController; timer: number };

const entryState = () => (window.history.state ?? {}) as Record<string, unknown>;

const readMarker = () => {
  const marker = entryState()[PAUSED_TAB_KEY];
  return typeof marker === 'string' ? marker : undefined;
};

const openChannel = () => {
  try {
    return new BroadcastChannel(LIVE_TAB_LOCK);
  } catch {
    return undefined;
  }
};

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
  const channel = locks && openChannel();
  const visible = () => document.visibilityState === 'visible';

  const update = (next: Status) => {
    if (next === 'paused' || next === 'busy') forgetCallResume();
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
    try {
      onLive();
    } catch (error) {
      globalThis.reportError?.(error);
    }
    update('live');
  };
  const leaveForHandoff = () => {
    forgetCallResume();
    leavePage(undefined, { tabHandoff: true });
  };
  const yieldTab = () => {
    if (readMarker() === undefined) writeMarker(activeSessionId() ?? '');
    leaveForHandoff();
  };

  const request = (signal?: AbortSignal) => {
    const obsolete = () => status === 'live' || signal?.aborted || (!signal && pending);
    void locks
      ?.request(LIVE_TAB_LOCK, signal ? { signal } : { ifAvailable: true }, (lock) => {
        if (obsolete()) return;
        if (!lock) return update('paused');
        if (superseded) {
          cancelBid();
          yieldTab();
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
    else yieldTab();
  });

  if (channel) {
    const marked = readMarker() !== undefined;
    if (!marked) writeMarker(activeSessionId() ?? '');
    document.addEventListener('visibilitychange', () => {
      if (visible()) bid();
      else if (pending) {
        cancelBid();
        update('paused');
      }
    });
    window.addEventListener('pageshow', (event) => {
      if (event.persisted && status === 'live') leaveForHandoff();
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
    takePreviousSessionId: () => {
      const marker = readMarker();
      writeMarker();
      return marker;
    },
  };
};
