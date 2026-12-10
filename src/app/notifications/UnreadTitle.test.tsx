// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import type { StateChangeListener } from '@capacitor/app';
import type { PluginListenerHandle } from '@capacitor/core';
import { Provider, createStore } from 'jotai';
import { ClientEvent, SyncState, type MatrixClient } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientStartupProvider } from '../matrix/ClientStartupContext';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { archivedRoomsAtom } from '../matrix/state/archivedRooms';
import { roomToUnreadAtom } from '../matrix/state/roomToUnread';
import {
  isNativeNotificationsAvailable,
  setNativeNotificationBadgeCount,
} from '../native/nativeNotifications';
import { UnreadTitleFeature, countRoomNotifications, titleWithCount } from './UnreadTitle';

const addListener = vi.hoisted(() =>
  vi.fn<(event: 'appStateChange', listener: StateChangeListener) => Promise<PluginListenerHandle>>()
);
vi.mock('@capacitor/app', () => ({ App: { addListener } }));
vi.mock('../native/nativeNotifications', () => ({
  isNativeNotificationsAvailable: vi.fn(() => false),
  setNativeNotificationBadgeCount: vi.fn(async () => undefined),
}));

describe('countRoomNotifications', () => {
  it('adds the rooms and skips Space totals, which repeat their rooms', () => {
    const unread = new Map([
      ['!a:x', { total: 2, highlight: 1 }],
      ['!b:x', { total: 0, highlight: 0 }],
      ['!space:x', { total: 2, highlight: 1, from: new Set(['!a:x']) }],
    ]);
    expect(countRoomNotifications(unread)).toBe(2);
  });
});

describe('titleWithCount', () => {
  it('leads with the count, capped at 99+', () => {
    expect(titleWithCount('MindRoom', 0)).toBe('MindRoom');
    expect(titleWithCount('MindRoom', 3)).toBe('(3) MindRoom');
    expect(titleWithCount('MindRoom', 120)).toBe('(99+) MindRoom');
  });
});

describe('UnreadTitleFeature', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    Reflect.deleteProperty(window, 'mindroomDesktop');
    vi.mocked(isNativeNotificationsAvailable).mockReturnValue(false);
  });

  it('follows the counts and restores the title on unmount', () => {
    document.title = 'MindRoom';
    const store = createStore();
    act(() => {
      renderer = create(
        <Provider store={store}>
          <UnreadTitleFeature />
        </Provider>
      );
    });
    expect(document.title).toBe('MindRoom');

    act(() => {
      store.set(roomToUnreadAtom, {
        type: 'PUT',
        unreadInfo: { roomId: '!a:x', total: 4, highlight: 0 },
      });
    });
    expect(document.title).toBe('(4) MindRoom');

    act(() => store.set(roomToUnreadAtom, { type: 'DELETE', roomId: '!a:x' }));
    expect(document.title).toBe('MindRoom');

    act(() => {
      store.set(roomToUnreadAtom, {
        type: 'PUT',
        unreadInfo: { roomId: '!a:x', total: 1, highlight: 1 },
      });
    });
    act(() => renderer?.unmount());
    renderer = undefined;
    expect(document.title).toBe('MindRoom');
  });

  it('updates the desktop Dock badge and clears it to 0 on unmount', () => {
    const setBadge = vi.fn();
    Object.defineProperty(window, 'mindroomDesktop', {
      configurable: true,
      value: { setBadge },
    });
    const store = createStore();
    act(() => {
      renderer = create(
        <Provider store={store}>
          <UnreadTitleFeature />
        </Provider>
      );
    });
    expect(setBadge).toHaveBeenLastCalledWith(0);

    act(() => {
      store.set(roomToUnreadAtom, {
        type: 'PUT',
        unreadInfo: { roomId: '!a:x', total: 5, highlight: 1 },
      });
    });
    expect(setBadge).toHaveBeenLastCalledWith(5);

    act(() => {
      store.set(roomToUnreadAtom, {
        type: 'PUT',
        unreadInfo: { roomId: '!b:x', total: 100, highlight: 0 },
      });
    });
    expect(setBadge).toHaveBeenLastCalledWith(105);

    act(() => renderer?.unmount());
    renderer = undefined;
    expect(setBadge).toHaveBeenLastCalledWith(0);
  });

  describe('on native iOS', () => {
    const remove = vi.fn(async () => undefined);
    let sync: { state: SyncState; fromCache: boolean } | undefined;
    const emitter = Object.assign(new EventEmitter(), {
      getSyncState: () => sync?.state ?? null,
      getSyncStateData: () => sync && { fromCache: sync.fromCache },
    });
    const client = emitter as unknown as MatrixClient;
    const reportPrepared = (fromCache: boolean) => {
      const previous = sync?.state ?? null;
      sync = { state: SyncState.Prepared, fromCache };
      emitter.emit(ClientEvent.Sync, SyncState.Prepared, previous, { fromCache });
    };
    const feature = (store: ReturnType<typeof createStore>, synced: boolean) => (
      <Provider store={store}>
        <MatrixClientProvider value={client}>
          <ClientStartupProvider hasCompletedInitialSync={synced}>
            <UnreadTitleFeature />
          </ClientStartupProvider>
        </MatrixClientProvider>
      </Provider>
    );

    beforeEach(() => {
      sync = undefined;
      vi.mocked(isNativeNotificationsAvailable).mockReturnValue(true);
      vi.mocked(setNativeNotificationBadgeCount).mockClear();
      addListener.mockReset().mockResolvedValue({ remove });
      remove.mockClear();
    });

    it('waits for server sync, then sets the visible count and restores it on foreground', () => {
      const store = createStore();
      act(() => {
        renderer = create(feature(store, false));
      });
      expect(setNativeNotificationBadgeCount).not.toHaveBeenCalled();
      expect(addListener).not.toHaveBeenCalled();

      act(() => {
        reportPrepared(true);
        // Cached PREPARED makes the shell ready but must not clear the push badge.
        renderer?.update(feature(store, true));
      });
      expect(setNativeNotificationBadgeCount).not.toHaveBeenCalled();
      expect(addListener).not.toHaveBeenCalled();

      act(() => reportPrepared(false));
      expect(setNativeNotificationBadgeCount).toHaveBeenCalledExactlyOnceWith(0);
      expect(addListener).toHaveBeenCalledExactlyOnceWith('appStateChange', expect.any(Function));
      const onAppStateChange = addListener.mock.calls[0]?.[1];

      onAppStateChange?.({ isActive: false });
      expect(setNativeNotificationBadgeCount).toHaveBeenCalledTimes(1);
      onAppStateChange?.({ isActive: true });
      // A background push can change the icon badge without changing the visible count.
      expect(vi.mocked(setNativeNotificationBadgeCount).mock.calls).toEqual([[0], [0]]);

      act(() => {
        store.set(roomToUnreadAtom, {
          type: 'PUT',
          unreadInfo: { roomId: '!a:x', total: 4, highlight: 0 },
        });
      });
      onAppStateChange?.({ isActive: true });
      act(() => store.set(archivedRoomsAtom, new Set(['!a:x'])));
      expect(vi.mocked(setNativeNotificationBadgeCount).mock.calls).toEqual([
        [0],
        [0],
        [4],
        [4],
        [0],
      ]);
    });

    it('removes a foreground listener whose registration finishes after unmount', async () => {
      let finishAdding = (_handle: PluginListenerHandle) => {};
      addListener.mockReturnValueOnce(
        new Promise((resolve) => {
          finishAdding = resolve;
        })
      );
      reportPrepared(false);
      act(() => {
        renderer = create(feature(createStore(), true));
      });
      act(() => renderer?.unmount());
      renderer = undefined;

      addListener.mock.calls[0]?.[1]({ isActive: true });
      expect(setNativeNotificationBadgeCount).toHaveBeenCalledExactlyOnceWith(0);
      finishAdding({ remove });
      await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
    });
  });
});
