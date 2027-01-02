// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { leavePage } from '../../boot/inviteFragment';
import { fakeWebLocks, holdLockInOtherTab, settleLocks } from '../../test/utils/fakeWebLocks';
import { createLiveTab, LIVE_TAB_LOCK, PAUSED_TAB_KEY } from './liveTab';

vi.mock('../../boot/inviteFragment', () => ({
  isLeavingForTabHandoff: () => false,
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
const start = (sessionId = 'alice') => {
  const onLive = vi.fn(() => true);
  const tab = createLiveTab(locks as unknown as LockManager, sessionId, onLive);
  return { ...tab, onLive, channel: Channel.latest };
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
    sessionStorage.clear();
    vi.mocked(leavePage).mockClear();
  });
  afterEach(() => {
    removeListeners();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('opens a free lock without asking if marked, restoring the marked session', async () => {
    sessionStorage.setItem(PAUSED_TAB_KEY, 'alice');
    const tab = start('bob');
    await settleLocks();
    expect(tab.getSnapshot()).toBe('live');
    expect(tab.onLive).toHaveBeenCalledWith('alice');
    expect(tab.channel.postMessage).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(PAUSED_TAB_KEY)).toBeNull();
    expect((await locks.query()).held).toEqual([{ name: LIVE_TAB_LOCK }]);
  });

  it('does not bid on a marked reload, but bids when shown and aborts when hidden', async () => {
    holdLockInOtherTab(locks, LIVE_TAB_LOCK);
    sessionStorage.setItem(PAUSED_TAB_KEY, 'alice');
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

  it('lets a newer queued bidder win without opening Matrix in the intermediate tab', async () => {
    const held = holdLockInOtherTab(locks, LIVE_TAB_LOCK);
    const first = start();
    const newest = start();
    await settleLocks();
    await held.release();
    await settleLocks();
    expect(first.getSnapshot()).toBe('paused');
    expect(first.onLive).not.toHaveBeenCalled();
    expect(newest.getSnapshot()).toBe('live');
  });

  it('answers busy without yielding, then marks and leaves on a forced ask', async () => {
    const tab = start();
    await settleLocks();
    tab.watchWork(() => true);
    tab.channel.receive({ type: 'ask', id: 'waiter', force: false });
    expect(tab.channel.postMessage).toHaveBeenLastCalledWith({ type: 'busy', id: 'waiter' });
    expect(leavePage).not.toHaveBeenCalled();
    tab.channel.receive({ type: 'ask', id: 'waiter', force: true });
    expect(leavePage).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem(PAUSED_TAB_KEY)).toBe('alice');
    expect((await locks.query()).held).toEqual([{ name: LIVE_TAB_LOCK }]);
  });

  it('cancels a busy bid, and ignores a busy reply when forced', async () => {
    const held = holdLockInOtherTab(locks, LIVE_TAB_LOCK);
    const tab = start();
    const busy = () => {
      const ask = tab.channel.postMessage.mock.lastCall?.[0] as { id: string };
      tab.channel.receive({ type: 'busy', id: ask.id });
    };
    await settleLocks();
    busy();
    expect(tab.getSnapshot()).toBe('busy');
    expect((await locks.query()).pending).toEqual([]);
    tab.bid(true);
    await settleLocks();
    busy();
    expect(tab.getSnapshot()).toBe('starting');
    await held.release();
    await settleLocks();
    expect(tab.getSnapshot()).toBe('live');
  });

  it('re-asks without losing its place after five seconds', async () => {
    vi.useFakeTimers();
    try {
      holdLockInOtherTab(locks, LIVE_TAB_LOCK);
      const tab = start();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(tab.getSnapshot()).toBe('waiting');
      tab.bid();
      expect(tab.channel.postMessage).toHaveBeenCalledTimes(2);
      expect((await locks.query()).pending).toEqual([{ name: LIVE_TAB_LOCK }]);
      show(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reloads a live page restored from the back/forward cache without marking it', async () => {
    start();
    await settleLocks();
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(leavePage).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem(PAUSED_TAB_KEY)).toBeNull();
  });
});
