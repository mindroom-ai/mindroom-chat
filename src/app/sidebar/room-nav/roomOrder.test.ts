import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MatrixEvent, type MatrixClient } from 'matrix-js-sdk';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import {
  appendRoomOrder,
  applyRoomOrder,
  moveRoom,
  parseRoomOrderData,
  parseRoomOrderLists,
  useRoomOrders,
  withRoomOrderChanges,
  type RoomOrders,
} from './roomOrder';

describe('applyRoomOrder', () => {
  it('keeps the given (A to Z) order without a saved order', () => {
    expect(applyRoomOrder(['!a', '!b', '!c'])).toEqual(['!a', '!b', '!c']);
    expect(applyRoomOrder(['!a', '!b', '!c'], [])).toEqual(['!a', '!b', '!c']);
  });

  it('shows the saved rooms in their order and puts rooms the order lacks after them', () => {
    expect(applyRoomOrder(['!a', '!b', '!c', '!d'], ['!c', '!a'])).toEqual([
      '!c',
      '!a',
      '!b',
      '!d',
    ]);
  });

  it('skips saved rooms the list no longer has', () => {
    expect(applyRoomOrder(['!a', '!b'], ['!gone', '!b', '!a'])).toEqual(['!b', '!a']);
  });
});

describe('moveRoom', () => {
  it('moves a room up to the place of the room it was dropped on', () => {
    expect(moveRoom(['!a', '!b', '!c'], '!c', 0)).toEqual(['!c', '!a', '!b']);
  });

  it('moves a room down to the place of the room it was dropped on', () => {
    expect(moveRoom(['!a', '!b', '!c'], '!a', 2)).toEqual(['!b', '!c', '!a']);
    expect(moveRoom(['!a', '!b', '!c'], '!a', 1)).toEqual(['!b', '!a', '!c']);
  });

  it('keeps the index in range and leaves an order without the room unchanged', () => {
    expect(moveRoom(['!a', '!b'], '!a', 9)).toEqual(['!b', '!a']);
    expect(moveRoom(['!a', '!b'], '!b', -3)).toEqual(['!b', '!a']);
    expect(moveRoom(['!a', '!b'], '!x', 0)).toEqual(['!a', '!b']);
  });
});

describe('appendRoomOrder', () => {
  it('preserves archived/hidden saved rooms, keeps unsaved visible rooms, and appends the moved room', () => {
    const next = appendRoomOrder(['!c', '!b', '!a'], ['!c', '!a', '!e'], '!d');
    expect(next).toEqual(['!c', '!b', '!a', '!e', '!d']);
    // Unarchiving `!b` later keeps its original saved position.
    expect(applyRoomOrder(['!a', '!b', '!c', '!d', '!e'], next)).toEqual([
      '!c',
      '!b',
      '!a',
      '!e',
      '!d',
    ]);
  });

  it('deduplicates when the moved room is already present in saved or visible rooms', () => {
    expect(appendRoomOrder(['!d', '!c', '!b', '!a'], ['!c', '!a', '!d'], '!d')).toEqual([
      '!c',
      '!b',
      '!a',
      '!d',
    ]);
  });
});

describe('parseRoomOrderLists', () => {
  it('reads each list once per room and drops malformed or empty lists', () => {
    expect(
      parseRoomOrderLists({
        lists: {
          home: ['!a', 7, '!b', '!a'],
          '!space': [],
          '!other': 'not a list',
          '!kept': ['!c'],
        },
      })
    ).toEqual({ home: ['!a', '!b'], '!kept': ['!c'] });
  });

  it('reads nothing from missing or malformed content', () => {
    expect(parseRoomOrderLists(undefined)).toEqual({});
    expect(parseRoomOrderLists({ lists: ['!a'] })).toEqual({});
    expect(parseRoomOrderLists('home')).toEqual({});
  });
});

describe('parseRoomOrderData & withRoomOrderChanges', () => {
  it('validates lists and modes and reads legacy activity times', () => {
    expect(
      parseRoomOrderData({
        lists: { home: ['!b', '!a'] },
        modes: { home: 'manual', '!wa': 'recent', '!sub': 'inherit', '!bad': 'alpha', '!n': 1 },
        showTimes: { '!wa': true, '!sub': false, '!bad': 'yes' },
      })
    ).toEqual({
      lists: { home: ['!b', '!a'] },
      modes: { home: 'manual', '!wa': 'recent', '!sub': 'inherit' },
      showTimes: true,
    });
  });

  it.each([
    { stored: true, expected: true },
    { stored: false, expected: false },
    { stored: undefined, expected: false },
    { stored: null, expected: false },
    { stored: [true], expected: false },
    { stored: 'true', expected: false },
    { stored: { home: false, '!space': 'true', '!sub': 1 }, expected: false },
  ])('parses showTimes $stored as $expected', ({ stored, expected }) => {
    expect(parseRoomOrderData({ showTimes: stored }).showTimes).toBe(expected);
  });

  it('preserves legacy data on sort-only writes and stores or clears the global preference explicitly', () => {
    const legacy = { home: false, '!space': true };
    const stored = { modes: { home: 'recent' }, showTimes: legacy, futureKey: 42 };
    expect(withRoomOrderChanges(stored, { modes: { home: 'name' } })).toEqual({
      modes: { home: 'name' },
      showTimes: legacy,
      futureKey: 42,
    });
    expect(withRoomOrderChanges(stored, { showTimes: true })).toEqual({
      ...stored,
      showTimes: true,
    });
    expect(withRoomOrderChanges(stored, { showTimes: false })).toEqual({
      modes: { home: 'recent' },
      futureKey: 42,
    });
    expect(withRoomOrderChanges(stored, { modes: { home: undefined }, showTimes: false })).toEqual({
      futureKey: 42,
    });
  });
});

describe('useRoomOrders', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
  });

  const mount = (stored?: Record<string, unknown>, consumerCount = 1) => {
    const type = 'io.mindroom.room_order';
    let event = stored && new MatrixEvent({ type, content: stored });
    const setAccountData = vi.fn(async (eventType: string, content: Record<string, unknown>) => {
      event = new MatrixEvent({ type: eventType, content });
      return {};
    });
    const on = vi.fn<(eventType: string, listener: (event: MatrixEvent) => void) => void>();
    const off = vi.fn();
    const client = {
      getAccountData: (eventType: string) => (eventType === type ? event : undefined),
      setAccountData,
      on,
      off,
    } as unknown as MatrixClient;
    const orders: RoomOrders[] = [];
    const Harness = ({ index }: { index: number }) => {
      orders[index] = useRoomOrders();
      return null;
    };
    act(() => {
      renderer = create(
        React.createElement(
          MatrixClientProvider,
          { value: client },
          Array.from({ length: consumerCount }, (_, index) =>
            React.createElement(Harness, { index, key: index })
          )
        )
      );
    });
    return {
      get orders() {
        return orders[0]!;
      },
      consumers: orders,
      setAccountData,
      on,
      off,
    };
  };

  it('shares one account-data subscription between consumers and releases it on unmount', async () => {
    const harness = mount({ lists: { '!root': ['!b', '!a'], '!sub': ['!d', '!c'] } }, 2);
    expect(harness.on).toHaveBeenCalledTimes(1);
    expect(harness.orders.orderOf('!root', ['!a', '!b'])).toEqual(['!b', '!a']);
    expect(harness.orders.orderOf('!sub', ['!c', '!d'])).toEqual(['!d', '!c']);

    act(() => harness.orders.setShowTimes(true));
    expect(harness.consumers.map((orders) => orders.showTimes)).toEqual([true, true]);
    await act(async () => renderer!.unmount());
    renderer = undefined;
    expect(harness.off).toHaveBeenCalledExactlyOnceWith(...harness.on.mock.calls[0]!);
  });

  it('appendRoom writes only for manual lists and preserves archived saved room IDs', async () => {
    const { orders, setAccountData } = mount({ lists: { '!manual': ['!c', '!b', '!a'] } });

    // Non-manual lists stay in A to Z order without writing account data.
    act(() => orders.appendRoom('!auto', ['!x'], '!d'));
    expect(setAccountData).not.toHaveBeenCalled();

    // Manual lists keep archived `!b`, add unsaved visible `!e`, and append `!d`.
    await act(async () => orders.appendRoom('!manual', ['!a', '!c', '!e'], '!d'));
    expect(setAccountData).toHaveBeenCalledExactlyOnceWith('io.mindroom.room_order', {
      lists: { '!manual': ['!c', '!b', '!a', '!e', '!d'] },
    });
  });

  it('resolves legacy lists-only data as manual and defaults to A to Z with activity times off', () => {
    const harness = mount({ lists: { home: ['!b', '!a'] } });
    expect(harness.orders.modeOf('home')).toBe('manual');
    expect(harness.orders.hasExplicitMode('home')).toBe(true);
    expect(harness.orders.hasSavedOrder('home')).toBe(true);
    expect(harness.orders.modeOf('!fresh')).toBe('name');
    expect(harness.orders.hasExplicitMode('!fresh')).toBe(false);
    expect(harness.orders.showTimes).toBe(false);
  });

  it('preserves saved custom lists across mode switches and freezes currentOrder on first Custom switch', async () => {
    const harness = mount({});

    // Recent -> Custom with no saved order freezes currentOrder.
    await act(async () => harness.orders.setMode('home', 'recent'));
    expect(harness.orders.modeOf('home')).toBe('recent');
    expect(harness.orders.hasSavedOrder('home')).toBe(false);

    await act(async () => harness.orders.setMode('home', 'manual', ['!c', '!a', '!b']));
    expect(harness.orders.modeOf('home')).toBe('manual');
    expect(harness.orders.hasSavedOrder('home')).toBe(true);
    expect(harness.orders.orderOf('home', ['!a', '!b', '!c'])).toEqual(['!c', '!a', '!b']);
    expect(harness.setAccountData).toHaveBeenLastCalledWith('io.mindroom.room_order', {
      lists: { home: ['!c', '!a', '!b'] },
      modes: { home: 'manual' },
    });

    // Switching to A to Z preserves lists.home untouched.
    await act(async () => harness.orders.setMode('home', 'name'));
    expect(harness.orders.modeOf('home')).toBe('name');
    expect(harness.orders.hasSavedOrder('home')).toBe(true);
    expect(harness.setAccountData).toHaveBeenLastCalledWith('io.mindroom.room_order', {
      lists: { home: ['!c', '!a', '!b'] },
      modes: { home: 'name' },
    });

    // Switching back to Custom restores saved list instead of overwriting with currentOrder.
    await act(async () => harness.orders.setMode('home', 'manual', ['!a', '!b', '!c']));
    expect(harness.orders.orderOf('home', ['!a', '!b', '!c'])).toEqual(['!c', '!a', '!b']);
  });

  it('saves lists and manual mode atomically without changing unrelated data', async () => {
    const stored = { lists: { home: ['!x'] }, modes: { '!space': 'name' }, future: true };
    const harness = mount(stored);
    await act(async () => harness.orders.save('!space', ['!b', '!a']));
    expect(harness.orders.modeOf('!space')).toBe('manual');
    expect(harness.orders.orderOf('!space', ['!a', '!b', '!c'])).toEqual(['!b', '!a', '!c']);
    expect(harness.setAccountData).toHaveBeenCalledExactlyOnceWith('io.mindroom.room_order', {
      lists: { home: ['!x'], '!space': ['!b', '!a'] },
      modes: { '!space': 'manual' },
      future: true,
    });
    expect(stored).toEqual({ lists: { home: ['!x'] }, modes: { '!space': 'name' }, future: true });
  });

  it('inherits sort modes and resets sub-space overrides without touching legacy activity times', async () => {
    const harness = mount({
      lists: { '!subWithList': ['!z', '!a'] },
      modes: { '!root': 'recent', '!subNoList': 'name' },
      showTimes: { '!root': true, '!subNoList': false },
    });

    // Un-overridden child & grandchild inherit from !root.
    expect(harness.orders.modeOf('!child', ['!root'])).toBe('recent');
    expect(harness.orders.modeOf('!grand', ['!child', '!root'])).toBe('recent');
    expect(harness.orders.showTimes).toBe(true);
    expect(harness.orders.hasExplicitMode('!child')).toBe(false);

    // Explicit sub-space override blocks inheritance.
    expect(harness.orders.modeOf('!subNoList', ['!root'])).toBe('name');
    expect(harness.orders.hasExplicitMode('!subNoList')).toBe(true);

    // Legacy sub-space with saved list counts as explicit manual until reset.
    expect(harness.orders.modeOf('!subWithList', ['!root'])).toBe('manual');
    expect(harness.orders.hasExplicitMode('!subWithList')).toBe(true);

    // Resetting sub-space with saved list writes "inherit" and keeps the saved list intact.
    await act(async () => harness.orders.resetSubspaceOverride('!subWithList'));
    expect(harness.orders.hasExplicitMode('!subWithList')).toBe(false);
    expect(harness.orders.modeOf('!subWithList', ['!root'])).toBe('recent');
    expect(harness.orders.hasSavedOrder('!subWithList')).toBe(true);
    expect(harness.setAccountData).toHaveBeenLastCalledWith('io.mindroom.room_order', {
      lists: { '!subWithList': ['!z', '!a'] },
      modes: { '!root': 'recent', '!subNoList': 'name', '!subWithList': 'inherit' },
      showTimes: { '!root': true, '!subNoList': false },
    });

    // Resetting a sub-space without a saved list deletes only its mode.
    await act(async () => harness.orders.resetSubspaceOverride('!subNoList'));
    expect(harness.orders.hasExplicitMode('!subNoList')).toBe(false);
    expect(harness.orders.modeOf('!subNoList', ['!root'])).toBe('recent');
    expect(harness.orders.showTimes).toBe(true);
    expect(harness.setAccountData).toHaveBeenLastCalledWith('io.mindroom.room_order', {
      lists: { '!subWithList': ['!z', '!a'] },
      modes: { '!root': 'recent', '!subWithList': 'inherit' },
      showTimes: { '!root': true, '!subNoList': false },
    });
  });

  it('clears legacy activity times and keeps them off during a subsequent sort change', async () => {
    const harness = mount({ showTimes: { '!space': true }, modes: { home: 'name' } });
    expect(harness.orders.showTimes).toBe(true);

    await act(async () => harness.orders.setShowTimes(false));
    expect(harness.orders.showTimes).toBe(false);
    expect(harness.setAccountData).toHaveBeenLastCalledWith('io.mindroom.room_order', {
      modes: { home: 'name' },
    });
    await act(async () => harness.orders.setMode('home', 'recent'));
    expect(harness.setAccountData).toHaveBeenLastCalledWith('io.mindroom.room_order', {
      modes: { home: 'recent' },
    });

    await act(async () => harness.orders.setShowTimes(true));
    expect(harness.orders.showTimes).toBe(true);
    expect(harness.setAccountData).toHaveBeenLastCalledWith('io.mindroom.room_order', {
      modes: { home: 'recent' },
      showTimes: true,
    });
  });

  it('rolls back a rejected activity-times edit without dropping a queued sort change', async () => {
    const harness = mount({ showTimes: true });
    let rejectWrite!: (error: Error) => void;
    harness.setAccountData.mockImplementationOnce(
      () =>
        new Promise<never>((_, reject) => {
          rejectWrite = reject;
        })
    );

    act(() => harness.orders.setShowTimes(false));
    expect(harness.orders.showTimes).toBe(false);
    act(() => harness.orders.setMode('home', 'recent'));
    expect(harness.orders.modeOf('home')).toBe('recent');
    expect(harness.setAccountData).toHaveBeenCalledTimes(1);

    await act(async () => rejectWrite(new Error('network')));
    expect(harness.orders.showTimes).toBe(true);
    expect(harness.orders.modeOf('home')).toBe('recent');
    expect(harness.setAccountData).toHaveBeenNthCalledWith(2, 'io.mindroom.room_order', {
      modes: { home: 'recent' },
      showTimes: true,
    });
  });

  it('snapshots inheriting sub-spaces on first switch to Custom without breaking inheritance', async () => {
    const harness = mount({
      lists: { '!savedSub': ['!p', '!q'] },
      modes: { '!overridden': 'name', '!savedSub': 'inherit' },
    });

    // The root has no explicit mode yet. A saved list marked "inherit" does not block
    // its descendants, but a nearer explicit sort does.
    const sections = [
      { spaceId: '!sub', inheritFrom: ['!root'], orderedTop: ['!zebra', '!alder'] },
      { spaceId: '!overridden', inheritFrom: ['!root'], orderedTop: ['!y', '!x'] },
      { spaceId: '!blocked', inheritFrom: ['!overridden', '!root'], orderedTop: ['!b'] },
      { spaceId: '!savedSub', inheritFrom: ['!root'], orderedTop: ['!q', '!p'] },
      { spaceId: '!leaf', inheritFrom: ['!savedSub', '!root'], orderedTop: ['!l'] },
      { spaceId: '!emptySub', inheritFrom: ['!root'], orderedTop: [] },
      { spaceId: '!unrelated', inheritFrom: ['!other'], orderedTop: ['!u'] },
    ];
    await act(async () => harness.orders.setMode('!root', 'manual', [], sections));
    expect(harness.setAccountData).toHaveBeenCalledTimes(1);
    expect(harness.setAccountData).toHaveBeenCalledWith('io.mindroom.room_order', {
      lists: { '!savedSub': ['!p', '!q'], '!sub': ['!zebra', '!alder'], '!leaf': ['!l'] },
      modes: {
        '!root': 'manual',
        '!overridden': 'name',
        '!savedSub': 'inherit',
        '!sub': 'inherit',
        '!leaf': 'inherit',
      },
    });
    expect(harness.orders.hasExplicitMode('!sub')).toBe(false);
    expect(harness.orders.modeOf('!sub', ['!root'])).toBe('manual');
    expect(harness.orders.orderOf('!sub', ['!alder', '!zebra'])).toEqual(['!zebra', '!alder']);

    // Switching root back to A to Z / Recent still carries down to !sub.
    await act(async () => harness.orders.setMode('!root', 'name'));
    expect(harness.orders.modeOf('!sub', ['!root'])).toBe('name');
    await act(async () => harness.orders.setMode('!root', 'recent'));
    expect(harness.orders.modeOf('!sub', ['!root'])).toBe('recent');
  });

  it('reverts optimistic pending state if setAccountData rejects', async () => {
    const harness = mount({});
    harness.setAccountData.mockRejectedValueOnce(new Error('network'));

    act(() => harness.orders.setMode('home', 'recent'));
    expect(harness.orders.modeOf('home')).toBe('recent');

    await act(() => Promise.resolve());
    expect(harness.orders.modeOf('home')).toBe('name');
  });
});
