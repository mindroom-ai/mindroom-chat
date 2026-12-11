import { EventEmitter } from 'node:events';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { createStore, Provider } from 'jotai';
import { RoomMemberEvent, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { createSessionId } from '../matrix/session/sessions';
import { getRoomViewModeStorageKey, type RoomViewMode } from './roomViewMode';
import { resolveEffectiveRoomViewMode, useRoomViewMode } from './useRoomViewMode';

describe('resolveEffectiveRoomViewMode', () => {
  it('preserves the account-scoped room preference', () => {
    expect(resolveEffectiveRoomViewMode('classic', false)).toBe('classic');
    expect(resolveEffectiveRoomViewMode('threaded', false)).toBe('threaded');
  });

  it('shows a direct message between people in Threads', () => {
    expect(resolveEffectiveRoomViewMode('compact', true)).toBe('threaded');
    expect(resolveEffectiveRoomViewMode('classic', true)).toBe('threaded');
  });
});

describe('useRoomViewMode', () => {
  const userId = '@alice:example.org';
  const agentId = '@mindroom_assistant:example.org';
  const sessionId = createSessionId('https://example.org', userId);
  const storage = new Map<string, string>();

  type Member = { roomId: string; userId: string; membership: string };
  const roomMembers = new Map<string, Member[]>();
  let directContent: Record<string, string[]> = {};
  const createClient = () =>
    Object.assign(new EventEmitter(), {
      getHomeserverUrl: () => 'https://example.org',
      getSafeUserId: () => userId,
      getUserId: () => userId,
      getAccountData: (type: string) =>
        type === 'm.direct' ? { getContent: () => directContent } : undefined,
      getRoom: (roomId: string) => {
        const members = roomMembers.get(roomId);
        return members
          ? {
              roomId,
              myUserId: userId,
              getMembers: () => members,
              getMember: (memberId: string) => members.find((m) => m.userId === memberId) ?? null,
              currentState: { getStateEvents: () => null },
            }
          : null;
      },
    });
  const addRoom = (roomId: string, memberIds: string[]) =>
    roomMembers.set(
      roomId,
      memberIds.map((memberId) => ({ roomId, userId: memberId, membership: 'join' }))
    );
  const setMembership = (roomId: string, memberId: string, membership: string) => {
    const members = roomMembers.get(roomId) ?? [];
    const member = { roomId, userId: memberId, membership };
    roomMembers.set(roomId, [...members.filter((m) => m.userId !== memberId), member]);
    act(() => {
      mx.emit(RoomMemberEvent.Membership, {}, member, undefined);
    });
  };
  const storedMode = (roomId: string) => storage.get(getRoomViewModeStorageKey(sessionId, roomId));
  const storeMode = (roomId: string, mode: RoomViewMode) =>
    storage.set(getRoomViewModeStorageKey(sessionId, roomId), JSON.stringify(mode));

  let mx: ReturnType<typeof createClient>;
  let renderer: ReactTestRenderer | undefined;
  const results = new Map<string, ReturnType<typeof useRoomViewMode>>();

  function Probe({ roomId }: { roomId: string }) {
    results.set(roomId, useRoomViewMode(roomId));
    return null;
  }

  let store: ReturnType<typeof createStore>;
  // A probe is a room ID, optionally with a `#name` suffix to mount a second hook for the room.
  const tree = (probes: string[]) =>
    React.createElement(
      Provider,
      { store },
      React.createElement(
        MatrixClientProvider,
        { value: mx as unknown as MatrixClient },
        probes.map((probe) =>
          React.createElement(Probe, { key: probe, roomId: probe.split('#')[0]! })
        )
      )
    );
  const render = (probes: string[], directRoomIds: string[]) => {
    store = createStore();
    store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set(directRoomIds) });
    act(() => {
      renderer = create(tree(probes));
    });
  };
  const rerender = (probes: string[]) => act(() => renderer?.update(tree(probes)));

  beforeEach(() => {
    directContent = {};
    mx = createClient();
    vi.stubGlobal('localStorage', {
      get length() {
        return storage.size;
      },
      getItem: (key: string) => storage.get(key) ?? null,
      key: (index: number) => Array.from(storage.keys())[index] ?? null,
      removeItem: (key: string) => storage.delete(key),
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    vi.stubGlobal('window', { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    results.clear();
    storage.clear();
    roomMembers.clear();
    vi.unstubAllGlobals();
  });

  it('shows a direct message between people in Threads and offers no other mode', () => {
    const roomId = '!people-dm:example.org';
    addRoom(roomId, [userId, '@bob:example.org']);
    storeMode(roomId, 'compact');

    render([roomId], [roomId]);

    expect(results.get(roomId)?.viewMode).toBe('threaded');
    expect(results.get(roomId)?.availableViewModes).toEqual([]);
    expect(results.get(roomId)?.storedViewMode).toBe('compact');
    expect(storedMode(roomId)).toBe('"compact"');
  });

  it('returns to the stored mode once an agent is invited to the direct message', () => {
    const roomId = '!people-dm-invite:example.org';
    addRoom(roomId, [userId, '@bob:example.org']);
    storeMode(roomId, 'compact');
    render([roomId], [roomId]);
    expect(results.get(roomId)?.viewMode).toBe('threaded');

    setMembership(roomId, agentId, 'invite');

    expect(results.get(roomId)?.viewMode).toBe('compact');
    expect(results.get(roomId)?.availableViewModes).toEqual(['compact', 'threaded', 'classic']);
    expect(storedMode(roomId)).toBe('"compact"');
  });

  it('keeps the stored mode in a direct message with an agent until the agent leaves', () => {
    const roomId = '!agent-dm:example.org';
    addRoom(roomId, [userId, agentId]);
    storeMode(roomId, 'compact');
    render([roomId], [roomId]);
    expect(results.get(roomId)?.viewMode).toBe('compact');
    expect(results.get(roomId)?.availableViewModes).toEqual(['compact', 'threaded', 'classic']);

    setMembership(roomId, agentId, 'leave');

    expect(results.get(roomId)?.viewMode).toBe('threaded');
    expect(storedMode(roomId)).toBe('"compact"');
  });

  it('keeps the stored mode in a room of people that is not a direct message', () => {
    const roomId = '!people-room:example.org';
    addRoom(roomId, [userId, '@bob:example.org']);
    storeMode(roomId, 'threaded');

    render([roomId], []);

    expect(results.get(roomId)?.viewMode).toBe('threaded');
    expect(results.get(roomId)?.availableViewModes).toEqual(['compact', 'threaded', 'classic']);
    expect(mx.listenerCount(RoomMemberEvent.Membership)).toBe(0);
  });

  it('serves every direct room from one client listener', () => {
    const firstRoomId = '!people-dm-first:example.org';
    const secondRoomId = '!people-dm-second:example.org';
    addRoom(firstRoomId, [userId, '@bob:example.org']);
    addRoom(secondRoomId, [userId, '@carol:example.org']);
    render([firstRoomId, secondRoomId], [firstRoomId, secondRoomId]);
    expect(mx.listenerCount(RoomMemberEvent.Membership)).toBe(1);

    setMembership(firstRoomId, agentId, 'join');

    expect(results.get(firstRoomId)?.viewMode).toBe('compact');
    expect(results.get(secondRoomId)?.viewMode).toBe('threaded');
  });

  it('keeps the stored mode in a direct message whose m.direct partner is an agent not loaded yet', () => {
    const roomId = '!cold-agent-dm:example.org';
    addRoom(roomId, [userId]);
    directContent = { [agentId]: [roomId] };
    storeMode(roomId, 'compact');

    render([roomId], [roomId]);

    expect(results.get(roomId)?.viewMode).toBe('compact');
    expect(results.get(roomId)?.availableViewModes).toEqual(['compact', 'threaded', 'classic']);
  });

  it('shows Threads once the m.direct agent partner has left or is banned', () => {
    const roomId = '!agent-dm-ended:example.org';
    addRoom(roomId, [userId]);
    directContent = { [agentId]: [roomId], '@bob:example.org': ['!other-dm:example.org'] };
    storeMode(roomId, 'compact');
    render([roomId], [roomId]);

    setMembership(roomId, agentId, 'leave');
    expect(results.get(roomId)?.viewMode).toBe('threaded');

    setMembership(roomId, agentId, 'invite');
    expect(results.get(roomId)?.viewMode).toBe('compact');

    setMembership(roomId, agentId, 'ban');
    expect(results.get(roomId)?.viewMode).toBe('threaded');
    expect(storedMode(roomId)).toBe('"compact"');
  });

  it("keeps updating a room's other hook after one of its hooks unmounts", () => {
    const roomId = '!people-dm-unmount:example.org';
    addRoom(roomId, [userId, '@bob:example.org']);
    storeMode(roomId, 'compact');
    render([roomId, `${roomId}#second`], [roomId]);

    rerender([roomId]);
    setMembership(roomId, agentId, 'invite');
    expect(results.get(roomId)?.viewMode).toBe('compact');
  });
});
