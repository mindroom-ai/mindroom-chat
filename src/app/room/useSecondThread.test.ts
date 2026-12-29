// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { EventEmitter } from 'node:events';
import { ClientEvent, RoomEvent, type MatrixClient } from 'matrix-js-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { accountStorageKeys, secondThreadStorageKey } from '../preferences/accountStorageKeys';
import { useRetainSecondThread, useSecondThread } from './useSecondThread';
import { observeSecondThreadRoom } from './secondThreadSelection';

const user = '@u:x';
const key = secondThreadStorageKey(user);
const stored = (): unknown => JSON.parse(localStorage.getItem(key) ?? 'null');
const r1 = { roomId: '!r1', rootId: '$b' };
const r2 = { roomId: '!r2', rootId: '$b2' };
const fixture = (userId = user) => {
  const rooms = new Map<string, ReturnType<typeof makeRoom>>();
  function makeRoom(roomId: string) {
    const room = Object.assign(new EventEmitter(), {
      roomId,
      getMyMembership: vi.fn(() => 'join'),
      isSpaceRoom: () => false,
      getThread: () => undefined,
      findEventById: vi.fn((id: string) =>
        id === r1.rootId || id === r2.rootId ? { getId: () => id } : undefined
      ),
    });
    rooms.set(roomId, room);
    return room;
  }
  makeRoom(r1.roomId);
  makeRoom(r2.roomId);
  const events = new EventEmitter();
  const mx = Object.assign(events, {
    getRoom: (id: string) => rooms.get(id),
    getSafeUserId: () => userId,
    isInitialSyncComplete: () => false,
  }) as unknown as MatrixClient;
  return { mx, rooms, makeRoom, events };
};

describe('useSecondThread', () => {
  beforeEach(() => localStorage.clear());

  it('restores only this account’s pick without focusing it', () => {
    localStorage.setItem(key, JSON.stringify(r1));
    const { mx } = fixture();
    const { result } = renderHook(() => useSecondThread({ mx, locationKey: 'visit' }));
    expect(result.current.thread).toEqual(r1);
    expect(result.current.focus).toBe(false);
    const other = fixture('@other:x');
    expect(
      renderHook(() => useSecondThread({ mx: other.mx, locationKey: 'visit' })).result.current
        .thread
    ).toBeUndefined();
    act(() => result.current.open(r2));
    expect(stored()).toEqual(r2);
  });

  it('leaves a pick closed in another tab closed, whatever this tab still shows', () => {
    localStorage.setItem(key, JSON.stringify(r1));
    const closing = fixture();
    const showing = fixture();
    const hostless = fixture();
    const host = (mx: MatrixClient, locationKey = 'room') =>
      renderHook(() => useSecondThread({ mx, locationKey }));
    // This tab starts on a page without a conversation, as the signed-in shell does.
    const stop = observeSecondThreadRoom(hostless.mx, getDefaultStore(), user);
    renderHook(() => useRetainSecondThread(hostless.mx));
    try {
      const shown = host(showing.mx);
      const closed = host(closing.mx);
      act(() => closed.result.current.close());
      expect(stored()).toBeNull();

      expect(host(hostless.mx).result.current.thread).toBeUndefined();
      // Nothing happened in this tab, so its side reply stays, but opening a room saves nothing.
      expect(shown.result.current.thread).toEqual(r1);
      shown.unmount();
      expect(host(showing.mx, 'other').result.current.thread).toEqual(r1);
      expect(stored()).toBeNull();
      expect(host(fixture().mx).result.current.thread).toBeUndefined();
    } finally {
      stop();
    }
  });

  it('carries a cross-room pick into a route and back, without storage', () => {
    const { mx } = fixture();
    const denied = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Disabled');
    });
    try {
      const list = renderHook(() => useSecondThread({ mx, locationKey: 'list' }));
      act(() => list.result.current.open(r2));
      list.unmount();
      const thread = renderHook(() => useSecondThread({ mx, main: r1, locationKey: 'thread' }));
      expect(thread.result.current.thread).toEqual(r2);
      expect(thread.result.current.focus).toBe(false);
      thread.unmount();
      const back = renderHook(() => useSecondThread({ mx, locationKey: 'list' }));
      expect(back.result.current.thread).toEqual(r2);
      act(() => back.result.current.close());
      back.unmount();
      expect(
        renderHook(() => useSecondThread({ mx, locationKey: 'space' })).result.current.thread
      ).toBeUndefined();
    } finally {
      denied.mockRestore();
    }
  });

  it('waits for known membership and only forgets the pick after confirmed loss', () => {
    const { mx, rooms, makeRoom, events } = fixture();
    rooms.delete(r1.roomId);
    localStorage.setItem(key, JSON.stringify(r1));
    const stop = observeSecondThreadRoom(mx, getDefaultStore(), user);
    try {
      const { result } = renderHook(() => useSecondThread({ mx, locationKey: 'room' }));
      expect(result.current.thread).toBeUndefined();
      expect(stored()).toEqual(r1);

      const source = makeRoom(r1.roomId);
      // The SDK's default before it learns our membership is Leave, not a membership event.
      source.getMyMembership.mockReturnValue('leave');
      act(() => void events.emit(ClientEvent.Room, source));
      expect(result.current.thread).toBeUndefined();
      expect(stored()).toEqual(r1);

      source.getMyMembership.mockReturnValue('join');
      act(() => void events.emit(RoomEvent.MyMembership, source));
      expect(result.current.thread).toEqual(r1);
      source.getMyMembership.mockReturnValue('leave');
      act(() => void events.emit(RoomEvent.MyMembership, source));
      expect(result.current.thread).toBeUndefined();
      expect(stored()).toBeNull();
    } finally {
      stop();
    }
  });

  it('does not restore a pin forgotten while no host was open, even after rejoining', () => {
    const { mx, rooms, makeRoom, events } = fixture();
    localStorage.setItem(key, JSON.stringify(r1));
    const stop = observeSecondThreadRoom(mx, getDefaultStore(), user);
    try {
      const { result, unmount } = renderHook(() => useSecondThread({ mx, locationKey: 'room' }));
      expect(result.current.thread).toEqual(r1);
      unmount();
      rooms.delete(r1.roomId);
      events.emit(ClientEvent.DeleteRoom, r1.roomId);
      expect(stored()).toBeNull();
      events.emit(ClientEvent.Room, makeRoom(r1.roomId));
      const returned = renderHook(() => useSecondThread({ mx, locationKey: 'room' }));
      expect(returned.result.current.thread).toBeUndefined();
    } finally {
      stop();
    }
  });

  it('rejects an unconfirmed root; a Keep does not clear itself before the route leaves', () => {
    const { mx } = fixture();
    const initialProps: { main?: typeof r1; locationKey: string } = {
      main: r1,
      locationKey: 'thread',
    };
    const { result, rerender } = renderHook(
      ({ main, locationKey }) => useSecondThread({ mx, main, locationKey }),
      { initialProps }
    );
    const unresolved = { ...r1, rootId: '$notLoaded' };
    rerender({ ...initialProps, main: unresolved });
    expect(result.current.canMove(unresolved)).toBe(false);
    act(() => {
      result.current.move(unresolved);
    });
    expect(stored()).toBeNull();
    rerender(initialProps);
    expect(result.current.canMove(r1)).toBe(true);
    act(() => result.current.open({ ...r2, rootId: '~draft' }));
    expect(result.current.thread).toBeUndefined();
    act(() => {
      result.current.move(r1);
    });
    expect(result.current.thread).toBeUndefined();
    rerender({ main: undefined, locationKey: 'list' });
    expect(result.current.thread).toEqual(r1);
    rerender({ main: r1, locationKey: 'thread' });
    expect(result.current.thread).toBeUndefined();
    expect(stored()).toEqual(r1);
    rerender({ main: undefined, locationKey: 'list' });
    expect(result.current.thread).toEqual(r1);
  });

  it('loads an unknown pick before persisting it, including from a cold list card', () => {
    const { mx, rooms } = fixture();
    localStorage.setItem(key, JSON.stringify(r2));
    const target = { ...r1, rootId: '$notLoaded' };
    const view = renderHook(() => useSecondThread({ mx, locationKey: 'room' }));
    act(() => view.result.current.open(target));
    expect(view.result.current.thread).toEqual(target);
    expect(view.result.current.verified).toBe(false);
    expect(stored()).toBeNull();

    const room = rooms.get(r1.roomId)!;
    room.findEventById.mockReturnValue({ getId: () => target.rootId });
    act(() => void room.emit('Room.timeline', undefined, room));
    expect(view.result.current.verified).toBe(true);
    expect(stored()).toEqual(target);
  });

  it('ignores old scoped maps and includes both selection keys in sign-out cleanup', () => {
    const { mx } = fixture();
    localStorage.setItem(key, JSON.stringify({ [r1.roomId]: r1.rootId, [r2.roomId]: r2.rootId }));
    const legacyOverviewKey = 'mindroom.secondThread.overview:@u:x';
    localStorage.setItem(legacyOverviewKey, JSON.stringify({ global: r2 }));
    const { result } = renderHook(() => useSecondThread({ mx, locationKey: 'room' }));
    expect(result.current.thread).toBeUndefined();
    expect(accountStorageKeys(user)).toEqual(
      expect.arrayContaining([key, legacyOverviewKey, 'mindroom.secondThread.width:@u:x'])
    );
  });
});
