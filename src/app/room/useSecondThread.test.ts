// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { EventEmitter } from 'node:events';
import type { MatrixClient } from 'matrix-js-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  accountStorageKeys,
  overviewSecondThreadStorageKey,
  secondThreadStorageKey,
} from '../preferences/accountStorageKeys';
import { useSecondThread, type SecondThreadScope } from './useSecondThread';

const user = '@u:x';
const key = secondThreadStorageKey(user);
const stored = (): unknown => JSON.parse(localStorage.getItem(key) ?? 'null');
const r1 = { roomId: '!r1', rootId: '$b' };
const r2 = { roomId: '!r2', rootId: '$b2' };
const roomScope = (roomId: string): SecondThreadScope => ({ kind: 'room', roomId });
const global = { kind: 'all' } as const;
const fixture = () => {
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
    getSafeUserId: () => user,
    isInitialSyncComplete: () => false,
  }) as unknown as MatrixClient;
  return { mx, rooms, makeRoom, events };
};

describe('useSecondThread', () => {
  beforeEach(() => localStorage.clear());

  it('restores the existing room record without focus, and remembers it after visiting another room', () => {
    localStorage.setItem(key, JSON.stringify({ [r1.roomId]: r1.rootId }));
    const { mx } = fixture();
    const { result, rerender } = renderHook(
      ({ scope }) => useSecondThread({ mx, scope, locationKey: 'visit' }),
      { initialProps: { scope: roomScope(r1.roomId) } }
    );
    expect(result.current.thread).toEqual(r1);
    expect(result.current.focus).toBe(false);
    rerender({ scope: roomScope(r2.roomId) });
    expect(result.current.thread).toBeUndefined();
    act(() => result.current.open(r2));
    rerender({ scope: roomScope(r1.roomId) });
    expect(result.current.thread).toEqual(r1);
    act(() => result.current.close());
    expect(stored()).toEqual({ [r2.roomId]: r2.rootId });
  });

  it('carries a cross-room pick from an overview into a route and back, without storage', () => {
    const { mx } = fixture();
    const denied = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Disabled');
    });
    try {
      const first = renderHook(() => useSecondThread({ mx, scope: global, locationKey: 'list' }));
      act(() => first.result.current.open(r2));
      first.unmount();
      const thread = renderHook(() =>
        useSecondThread({ mx, scope: global, main: r1, locationKey: 'thread' })
      );
      expect(thread.result.current.thread).toEqual(r2);
      expect(thread.result.current.focus).toBe(false);
      thread.unmount();
      expect(
        renderHook(() => useSecondThread({ mx, scope: global, locationKey: 'list' })).result.current
          .thread
      ).toEqual(r2);
      const space = { kind: 'space', spaceId: '!space' } as const;
      expect(
        renderHook(() => useSecondThread({ mx, scope: space, locationKey: 'space' })).result.current
          .thread
      ).toBeUndefined();
    } finally {
      denied.mockRestore();
    }
  });

  it('waits for an unresolved room but removes its pick after membership loss', () => {
    const { mx, rooms, makeRoom, events } = fixture();
    rooms.delete(r1.roomId);
    localStorage.setItem(key, JSON.stringify({ [r1.roomId]: r1.rootId }));
    const { result } = renderHook(() =>
      useSecondThread({ mx, scope: roomScope(r1.roomId), locationKey: 'room' })
    );
    expect(result.current.thread).toBeUndefined();
    expect(stored()).toEqual({ [r1.roomId]: r1.rootId });
    const source = makeRoom(r1.roomId);
    act(() => {
      events.emit('Room', source);
    });
    expect(result.current.thread).toEqual(r1);
    source.getMyMembership.mockReturnValue('leave');
    act(() => {
      events.emit('Room.myMembership', source);
    });
    expect(result.current.thread).toBeUndefined();
    expect(stored()).toEqual({});
  });

  it('rejects an unconfirmed root; a Keep does not clear itself before the route leaves', () => {
    const { mx } = fixture();
    const initialProps: { main?: typeof r1; locationKey: string } = {
      main: r1,
      locationKey: 'thread',
    };
    const { result, rerender } = renderHook(
      ({ main, locationKey }) => useSecondThread({ mx, scope: global, main, locationKey }),
      { initialProps }
    );
    const unresolved = { ...r1, rootId: '$notLoaded' };
    rerender({ ...initialProps, main: unresolved });
    expect(result.current.canMove(unresolved)).toBe(false);
    act(() => {
      result.current.move(unresolved);
    });
    expect(localStorage.getItem(overviewSecondThreadStorageKey(user))).toBeNull();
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
    rerender({ main: undefined, locationKey: 'list' });
    expect(result.current.thread).toBeUndefined();
  });

  it('loads an unknown pick before persisting it, including from a cold list card', () => {
    const { mx, rooms } = fixture();
    const target = { ...r1, rootId: '$notLoaded' };
    const view = renderHook(() =>
      useSecondThread({ mx, scope: roomScope(r1.roomId), locationKey: 'room' })
    );
    act(() => view.result.current.open(target));
    expect(view.result.current.thread).toEqual(target);
    expect(view.result.current.verified).toBe(false);
    expect(stored()).toBeNull();

    const room = rooms.get(r1.roomId)!;
    room.findEventById.mockReturnValue({ getId: () => target.rootId });
    act(() => void room.emit('Room.timeline', undefined, room));
    expect(view.result.current.verified).toBe(true);
    expect(stored()).toEqual({ [r1.roomId]: target.rootId });
  });

  it('ignores malformed identities and includes both selection keys in sign-out cleanup', () => {
    const { mx } = fixture();
    localStorage.setItem(key, JSON.stringify({ [r1.roomId]: '~pending' }));
    const { result } = renderHook(() =>
      useSecondThread({ mx, scope: roomScope(r1.roomId), locationKey: 'room' })
    );
    expect(result.current.thread).toBeUndefined();
    expect(accountStorageKeys(user)).toEqual(
      expect.arrayContaining([
        key,
        'mindroom.secondThread.overview:@u:x',
        'mindroom.secondThread.width:@u:x',
      ])
    );
  });
});
