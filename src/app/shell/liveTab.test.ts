// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchLiveTabWork } from '../account/lifecycle/liveTabWork';
import { leavePage } from '../../boot/inviteFragment';
import { fakeWebLocks, holdLockInOtherTab, settleLocks } from '../../test/utils/fakeWebLocks';
import { createLiveTab, LIVE_TAB_LOCK, PAUSED_TAB_KEY } from './liveTab';

vi.mock('../../boot/inviteFragment', () => ({
  leavePage: vi.fn(),
}));

class Channel extends EventTarget {
  static latest: Channel;

  constructor() {
    super();
    Channel.latest = this;
  }

  postMessage = vi.fn();

  receive(data: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

let visible = true;
let locks: ReturnType<typeof fakeWebLocks>;
let removeListeners: () => void;
const show = (value: boolean) => {
  visible = value;
  document.dispatchEvent(new Event('visibilitychange'));
};
const start = (onLive = vi.fn(), activeSessionId = () => 'alice') => {
  const tab = createLiveTab(locks as unknown as LockManager, activeSessionId, onLive);
  const unmount = tab.subscribe(() => undefined);
  return { ...tab, onLive, channel: Channel.latest, unmount };
};

describe('one live tab', () => {
  beforeEach(() => {
    visible = true;
    const documentEvents = vi.spyOn(document, 'addEventListener');
    const windowEvents = vi.spyOn(window, 'addEventListener');
    removeListeners = () => {
      show(false);
      for (const [type, listener] of documentEvents.mock.calls) {
        if (type === 'visibilitychange') document.removeEventListener(type, listener);
      }
      for (const [type, listener] of windowEvents.mock.calls) {
        if (type === 'pageshow') window.removeEventListener(type, listener);
      }
    };
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() =>
      visible ? 'visible' : 'hidden'
    );
    vi.stubGlobal('BroadcastChannel', Channel);
    locks = fakeWebLocks();
    history.replaceState(null, '', '/');
    sessionStorage.clear();
    vi.mocked(leavePage).mockClear();
  });
  afterEach(() => {
    removeListeners();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('yields a superseded grant without making the document live or querying the queue', async () => {
    const held = holdLockInOtherTab(locks, LIVE_TAB_LOCK);
    const query = vi.spyOn(locks, 'query');
    const tab = start();
    tab.channel.receive({ type: 'ask', id: 'another-tab', force: false });
    await settleLocks();
    await held.release();
    await settleLocks();
    expect(tab.onLive).not.toHaveBeenCalled();
    expect(leavePage).toHaveBeenCalledExactlyOnceWith(undefined, { tabHandoff: true });
    expect((history.state as Record<string, unknown> | null)?.[PAUSED_TAB_KEY]).toBe('alice');
    expect(query).not.toHaveBeenCalled();
  });

  it('treats an empty signed-out marker as marked, not as a fresh bid', async () => {
    holdLockInOtherTab(locks, LIVE_TAB_LOCK);
    history.replaceState({ [PAUSED_TAB_KEY]: '' }, '');
    const tab = start();
    await settleLocks();
    expect(tab.getSnapshot()).toBe('paused');
    expect(tab.channel.postMessage).not.toHaveBeenCalled();
  });

  it('opens a free lock without asking if marked, restoring the marked session', async () => {
    history.replaceState({ [PAUSED_TAB_KEY]: 'alice', idx: 2, usr: { other: true } }, '');
    const tab = start(vi.fn(), () => 'bob');
    await settleLocks();
    expect(tab.getSnapshot()).toBe('live');
    expect(tab.takePreviousSessionId()).toBe('alice');
    expect(tab.takePreviousSessionId()).toBeUndefined();
    expect(tab.channel.postMessage).not.toHaveBeenCalled();
    expect(history.state).toEqual({ idx: 2, usr: { other: true } });
    expect((await locks.query()).held).toEqual([{ name: LIVE_TAB_LOCK }]);
  });

  it('bids at a newly entered link without restoring the previous entry’s account', async () => {
    visible = false;
    const held = holdLockInOtherTab(locks, LIVE_TAB_LOCK);
    history.replaceState(null, '', '/alice-room');
    const oldEntry = start();
    await settleLocks();
    expect(oldEntry.getSnapshot()).toBe('paused');

    visible = true;
    history.pushState(null, '', '/bob-thread');
    const pasted = start(vi.fn(), () => 'bob');
    expect(pasted.channel.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'ask' })
    );
    await settleLocks();
    await held.release();
    await settleLocks();
    expect(pasted.getSnapshot()).toBe('live');
    expect(pasted.takePreviousSessionId()).toBe('bob');
  });

  it('keeps the entry marker until the router starts, even when yielding first', async () => {
    history.replaceState({ [PAUSED_TAB_KEY]: 'alice', idx: 3 }, '');
    const tab = start(vi.fn(), () => 'bob');
    await settleLocks();
    expect(tab.getSnapshot()).toBe('live');
    expect(history.state).toEqual({ [PAUSED_TAB_KEY]: 'alice', idx: 3 });
    tab.channel.receive({ type: 'ask', id: 'other', force: false });
    expect(history.state).toEqual({ [PAUSED_TAB_KEY]: 'alice', idx: 3 });
    expect(tab.takePreviousSessionId()).toBe('alice');
    expect(history.state).toEqual({ idx: 3 });
  });

  it('reads the current hash entry at router startup', async () => {
    history.replaceState({ [PAUSED_TAB_KEY]: 'alice' }, '', '/#/alice');
    const tab = start(vi.fn(), () => 'bob');
    await settleLocks();
    history.pushState(null, '', '/#/bob');
    expect(tab.takePreviousSessionId()).toBeUndefined();
  });

  it('marks a new entry before it is granted the lock', () => {
    start();
    expect(history.state).toEqual({ [PAUSED_TAB_KEY]: 'alice' });
  });

  it('bypasses gating if the browser refuses BroadcastChannel', () => {
    vi.stubGlobal(
      'BroadcastChannel',
      class {
        constructor() {
          throw new DOMException('Blocked', 'SecurityError');
        }
      }
    );
    const request = vi.spyOn(locks, 'request');
    expect(start().getSnapshot()).toBe('live');
    expect(request).not.toHaveBeenCalled();
  });

  it('clears an old call resume record even before the client starts', async () => {
    sessionStorage.setItem('mindroom.call.resume', '{}');
    const tab = start();
    await settleLocks();
    tab.channel.receive({ type: 'ask', id: 'other', force: false });
    expect(leavePage).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem('mindroom.call.resume')).toBeNull();
  });

  it('clears a call resume record when a reloaded tab starts hidden and pauses', async () => {
    visible = false;
    holdLockInOtherTab(locks, LIVE_TAB_LOCK);
    sessionStorage.setItem('mindroom.call.resume', '{}');
    const tab = start();
    await settleLocks();
    expect(tab.getSnapshot()).toBe('paused');
    expect(sessionStorage.getItem('mindroom.call.resume')).toBeNull();
    expect(leavePage).not.toHaveBeenCalled();
  });

  it('keeps the hidden tab address associated with Alice across a reload after switching to Bob', async () => {
    visible = false;
    const held = holdLockInOtherTab(locks, LIVE_TAB_LOCK);
    const first = start();
    await settleLocks();
    expect(first.getSnapshot()).toBe('paused');
    expect((history.state as Record<string, unknown> | null)?.[PAUSED_TAB_KEY]).toBe('alice');

    await held.release();
    const reloaded = start(vi.fn(), () => 'bob');
    await settleLocks();
    expect(reloaded.getSnapshot()).toBe('live');
    expect(reloaded.takePreviousSessionId()).toBe('alice');
  });

  it('keeps independent checks registered until each is removed', async () => {
    const tab = start();
    await settleLocks();
    const unwatch = watchLiveTabWork(() => true);
    const unwatchNew = watchLiveTabWork(() => false);
    unwatchNew();
    tab.channel.receive({ type: 'ask', id: 'waiter', force: false });
    expect(tab.channel.postMessage).toHaveBeenLastCalledWith({ type: 'busy', id: 'waiter' });
    expect(leavePage).not.toHaveBeenCalled();
    unwatch();
  });

  it('does not bid on a marked reload, but bids when shown and aborts when hidden', async () => {
    holdLockInOtherTab(locks, LIVE_TAB_LOCK);
    history.replaceState({ [PAUSED_TAB_KEY]: 'alice', idx: 2, usr: { other: true } }, '');
    const tab = start();
    await settleLocks();
    expect(tab.getSnapshot()).toBe('paused');
    expect(tab.channel.postMessage).not.toHaveBeenCalled();
    show(true);
    await settleLocks();
    expect((await locks.query()).pending).toEqual([{ name: LIVE_TAB_LOCK }]);
    show(false);
    expect(tab.getSnapshot()).toBe('paused');
    expect((await locks.query()).pending).toEqual([]);
    expect(tab.onLive).not.toHaveBeenCalled();
  });

  it('yields a hidden initial grant if an ask arrives first', async () => {
    visible = false;
    const hidden = start();
    hidden.channel.receive({ type: 'ask', id: 'foreground', force: false });
    await settleLocks();
    expect(hidden.onLive).not.toHaveBeenCalled();
    expect(leavePage).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    'goes live when either request is refused (visible: %s)',
    async (shown) => {
      visible = shown;
      vi.spyOn(locks, 'request').mockRejectedValueOnce(new Error('Unavailable'));
      const tab = start();
      await settleLocks();
      expect(tab.getSnapshot()).toBe('live');
      expect(tab.onLive).toHaveBeenCalledOnce();
    }
  );

  it('keeps ownership and does not retry a throwing onLive callback', async () => {
    vi.stubGlobal('reportError', vi.fn());
    const tab = start(
      vi.fn(() => {
        throw new Error('Startup failed');
      })
    );
    await settleLocks();
    expect(tab.getSnapshot()).toBe('live');
    expect(tab.onLive).toHaveBeenCalledOnce();
    expect((await locks.query()).held).toEqual([{ name: LIVE_TAB_LOCK }]);
  });

  it('honors later asks if the original reload did not happen', async () => {
    const tab = start();
    await settleLocks();
    tab.channel.receive({ type: 'ask', id: 'first', force: true });
    tab.channel.receive({ type: 'ask', id: 'second', force: true });
    expect(leavePage).toHaveBeenCalledTimes(2);
  });

  it('answers busy on Add account, but not an idle signed-out page with no subscribers', async () => {
    let adding = true;
    const tab = start();
    const unwatch = watchLiveTabWork(() => adding);
    await settleLocks();
    tab.unmount();
    tab.channel.receive({ type: 'ask', id: 'add-account', force: false });
    expect(tab.channel.postMessage).toHaveBeenLastCalledWith({ type: 'busy', id: 'add-account' });
    expect(leavePage).not.toHaveBeenCalled();
    adding = false;
    tab.channel.receive({ type: 'ask', id: 'idle', force: false });
    expect(leavePage).toHaveBeenCalledOnce();
    unwatch();
  });

  it('answers busy without yielding, then marks and leaves on a forced ask', async () => {
    const tab = start();
    await settleLocks();
    const unwatch = watchLiveTabWork(() => true);
    tab.channel.receive({ type: 'ask', id: 'waiter', force: false });
    expect(tab.channel.postMessage).toHaveBeenLastCalledWith({ type: 'busy', id: 'waiter' });
    expect(leavePage).not.toHaveBeenCalled();
    tab.channel.receive({ type: 'ask', id: 'waiter', force: true });
    expect(leavePage).toHaveBeenCalledOnce();
    expect((history.state as Record<string, unknown> | null)?.[PAUSED_TAB_KEY]).toBe('alice');
    expect((await locks.query()).held).toEqual([{ name: LIVE_TAB_LOCK }]);
    unwatch();
  });

  it('cancels a busy bid, and ignores a busy reply when forced', async () => {
    const held = holdLockInOtherTab(locks, LIVE_TAB_LOCK);
    const tab = start();
    const busy = () => {
      const ask = tab.channel.postMessage.mock.lastCall?.[0] as { id: string };
      tab.channel.receive({ type: 'busy', id: ask.id });
    };
    await settleLocks();
    sessionStorage.setItem('mindroom.call.resume', '{}');
    busy();
    expect(tab.getSnapshot()).toBe('busy');
    expect(sessionStorage.getItem('mindroom.call.resume')).toBeNull();
    expect((history.state as Record<string, unknown> | null)?.[PAUSED_TAB_KEY]).toBe('alice');
    expect((await locks.query()).pending).toEqual([]);
    tab.bid(true);
    await settleLocks();
    busy();
    expect(tab.getSnapshot()).toBe('starting');
    await held.release();
    await settleLocks();
    expect(tab.getSnapshot()).toBe('live');
  });

  it('opens paused after reloading while waiting and can bid from there', async () => {
    vi.useFakeTimers();
    try {
      const held = holdLockInOtherTab(locks, LIVE_TAB_LOCK);
      const original = start();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(original.getSnapshot()).toBe('waiting');
      // The old document's pending request disappears on unload.
      show(false);
      visible = true;
      const reloaded = start();
      await vi.advanceTimersByTimeAsync(1);
      expect(reloaded.getSnapshot()).toBe('paused');
      expect(reloaded.channel.postMessage).not.toHaveBeenCalled();
      reloaded.bid();
      await held.release();
      await vi.advanceTimersByTimeAsync(1);
      expect(reloaded.getSnapshot()).toBe('live');
    } finally {
      vi.useRealTimers();
    }
  });

  it('queues a fresh bid after five seconds', async () => {
    vi.useFakeTimers();
    try {
      holdLockInOtherTab(locks, LIVE_TAB_LOCK);
      const tab = start();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(tab.getSnapshot()).toBe('waiting');
      tab.bid();
      expect(tab.channel.postMessage).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect((await locks.query()).pending).toEqual([{ name: LIVE_TAB_LOCK }]);
      show(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reloads a live page restored from the back/forward cache without marking it', async () => {
    const tab = start();
    await settleLocks();
    tab.takePreviousSessionId();
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(leavePage).toHaveBeenCalledOnce();
    expect((history.state as Record<string, unknown> | null)?.[PAUSED_TAB_KEY]).toBeUndefined();
  });
});
