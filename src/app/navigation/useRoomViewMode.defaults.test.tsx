import { EventEmitter } from 'node:events';
import { createStore, Provider } from 'jotai';
import {
  ClientEvent,
  RoomMemberEvent,
  RoomStateEvent,
  SyncState,
  type MatrixClient,
  type MatrixEvent,
} from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { useRoomMembers } from '../matrix/hooks/useRoomMembers';
import { setKnownMindroomAgents } from '../matrix/protocol/agentTrustStore';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { createSessionId } from '../matrix/session/sessions';
import { getRoomViewModeStorageKey } from './roomViewMode';
import { isRoomInClassicView, useRoomViewMode } from './useRoomViewMode';

const ME = '@reader:example.org';
const AGENT = '@mindroom_helper:example.org';
const CUSTOM_AGENT = '@helper:example.org';
const ROUTER = '@mindroom_router:example.org';
const THREAD_MODE = 'io.mindroom.thread_mode';
const DEFAULT_VIEW = 'io.mindroom.default_view_mode';
// Room view atoms outlive a test, so each test opens its own room.
let ROOM = '';
let rooms = 0;
const session = createSessionId('https://example.org', ME);

type Member = { roomId: string; userId: string; membership: string };
const members = new Map<string, Member[]>();
const storage = new Map<string, string>();
const state = new Map<string, unknown>();
const event = (type: string, stateKey = '') =>
  ({
    getRoomId: () => ROOM,
    getType: () => type,
    getStateKey: () => stateKey,
    getContent: () => state.get(type),
  }) as unknown as MatrixEvent;
let membersLoaded = true;
let finishLoadingMembers: (() => void) | undefined;
let failLoadingMembers: (() => void) | undefined;
let syncState = SyncState.Syncing;
const roomObjects = new Map<string, object>();
const client = Object.assign(new EventEmitter(), {
  getHomeserverUrl: () => 'https://example.org',
  getSafeUserId: () => ME,
  getUserId: () => ME,
  getAccountData: () => undefined,
  getSyncState: () => syncState,
  getSyncStateData: () => ({ fromCache: syncState === SyncState.Prepared }),
  getRoom: (roomId: string) => roomObjects.get(roomId) ?? null,
});

let result: ReturnType<typeof useRoomViewMode> | undefined;
function Probe({ roomId }: { roomId: string }) {
  result = useRoomViewMode(roomId, { active: true });
  return null;
}

let renderer: ReactTestRenderer | undefined;
const store = createStore();
function RoomMembersProbe({ roomId }: { roomId: string }) {
  useRoomMembers(client as unknown as MatrixClient, roomId);
  return null;
}

const tree = (roomId: string, watchMembers = false) => (
  <Provider store={store}>
    <MatrixClientProvider value={client as unknown as MatrixClient}>
      {watchMembers && <RoomMembersProbe roomId={roomId} />}
      <Probe roomId={roomId} />
    </MatrixClientProvider>
  </Provider>
);
const render = () =>
  act(() => {
    renderer = create(tree(ROOM));
  });
const visit = (roomId: string) => act(() => renderer?.update(tree(roomId)));
const revisit = () => {
  visit('!other:example.org');
  visit(ROOM);
};
const publish = (type: string, content: unknown, stateKey = '') => {
  if (stateKey === '') state.set(type, content);
  act(() => {
    client.emit(RoomStateEvent.Events, event(type, stateKey), {}, null);
  });
};
const changeMember = (userId: string, membership: string) => {
  const member = { roomId: ROOM, userId, membership };
  members.set(ROOM, [...(members.get(ROOM) ?? []).filter((m) => m.userId !== userId), member]);
  act(() => {
    client.emit(RoomMemberEvent.Membership, {}, member, undefined);
  });
};

const join = (userId: string) => changeMember(userId, 'join');

beforeEach(() => {
  membersLoaded = true;
  finishLoadingMembers = undefined;
  failLoadingMembers = undefined;
  syncState = SyncState.Syncing;
  rooms += 1;
  ROOM = `!room-${rooms}:example.org`;
  members.set(ROOM, [{ roomId: ROOM, userId: ME, membership: 'join' }]);
  roomObjects.set(ROOM, {
    roomId: ROOM,
    myUserId: ME,
    membersLoaded: () => membersLoaded,
    loadMembersIfNeeded: () =>
      new Promise<void>((resolve, reject) => {
        finishLoadingMembers = resolve;
        failLoadingMembers = () => reject(new Error('Member load failed'));
      }),
    getMembers: () => members.get(ROOM) ?? [],
    getMember: (id: string) => members.get(ROOM)?.find((member) => member.userId === id),
    currentState: {
      getStateEvents: (type: string, key: string) =>
        key === '' && state.has(type) ? event(type) : null,
    },
  });
  store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set<string>() });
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
  result = undefined;
  storage.clear();
  setKnownMindroomAgents(ME, new Set());
  members.clear();
  roomObjects.clear();
  state.clear();
  vi.unstubAllGlobals();
});

describe('a room without a chosen view', () => {
  it.each([
    { userId: ROUTER, view: 'threaded' },
    { userId: AGENT, view: 'compact' },
  ])('opens in $view with $userId and does not save the inferred view', ({ userId, view }) => {
    join(userId);
    render();
    expect(result?.viewMode).toBe(view);
    expect(storage.has(getRoomViewModeStorageKey(session, ROOM))).toBe(false);
  });

  it('keeps the layout while a responder joins, then uses the new default on return', () => {
    render();
    expect(result?.viewMode).toBe('threaded');
    join(AGENT);
    expect(result?.viewMode).toBe('threaded');
    revisit();
    expect(result?.viewMode).toBe('compact');
  });

  it('uses an already joined responder after lazy members hydrate, then holds the view', async () => {
    membersLoaded = false;
    render();
    expect(result?.viewMode).toBe('threaded');

    // The SDK can hydrate members without emitting RoomMemberEvent.Membership.
    await act(async () => {
      members.set(ROOM, [
        ...(members.get(ROOM) ?? []),
        { roomId: ROOM, userId: AGENT, membership: 'join' },
      ]);
      membersLoaded = true;
      finishLoadingMembers?.();
    });
    expect(result?.viewMode).toBe('compact');

    changeMember(AGENT, 'leave');
    expect(result?.viewMode).toBe('compact');
    revisit();
    expect(result?.viewMode).toBe('threaded');
  });

  it.each([false, true])(
    'recognizes a participant discovered after startup (direct: %s)',
    (direct) => {
      join(CUSTOM_AGENT);
      if (direct) store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set([ROOM]) });
      render();
      expect(result?.viewMode).toBe('threaded');
      act(() => setKnownMindroomAgents(ME, new Set([CUSTOM_AGENT])));
      expect(result?.viewMode).toBe('compact');
      expect(result?.availableViewModes).toContain('compact');
      changeMember(CUSTOM_AGENT, 'leave');
      expect(result?.viewMode).toBe(direct ? 'threaded' : 'compact');
      revisit();
      expect(result?.viewMode).toBe('threaded');
    }
  );

  it('uses the same live Classic eligibility as recents without erasing a saved DM choice', () => {
    const key = getRoomViewModeStorageKey(session, ROOM);
    const mx = client as unknown as MatrixClient;
    join(AGENT);
    store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set([ROOM]) });
    storage.set(key, '"classic"');
    render();
    expect(result?.viewMode).toBe('classic');
    expect(isRoomInClassicView(mx, ROOM, true)).toBe(true);

    changeMember(AGENT, 'leave');
    expect(isRoomInClassicView(mx, ROOM, true)).toBe(false);
    expect(result?.viewMode).toBe('threaded');
    expect(result?.availableViewModes).toEqual([]);
    expect(storage.get(key)).toBe('"classic"');

    join(AGENT);
    expect(result?.viewMode).toBe('classic');
  });

  it('retries a failed offline member load once sync is live and settles without member events', async () => {
    membersLoaded = false;
    syncState = SyncState.Error;
    const lazyLoad = vi.fn(() => {
      // Room already tries to populate the drawer while offline. A later call can retry.
      if (syncState === SyncState.Error) return Promise.reject(new Error('Offline'));
      return new Promise<void>((resolve) => {
        finishLoadingMembers = resolve;
      });
    });
    Object.assign(roomObjects.get(ROOM) ?? {}, { loadMembersIfNeeded: lazyLoad });
    await act(async () => {
      renderer = create(tree(ROOM, true));
    });
    expect(result?.viewMode).toBe('threaded');

    act(() => {
      syncState = SyncState.Syncing;
      client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Error, {});
    });
    await act(async () => {
      members.set(ROOM, [{ roomId: ROOM, userId: AGENT, membership: 'join' }]);
      membersLoaded = true;
      finishLoadingMembers?.();
    });
    expect(result?.viewMode).toBe('compact');
    expect(lazyLoad).toHaveBeenCalledTimes(2);
    publish(DEFAULT_VIEW, { mode: 'threaded' });
    expect(result?.viewMode).toBe('compact');
  });

  it('does not re-read the trust roster on render or a reply-mode change', () => {
    const room = client.getRoom(ROOM) as { currentState: { getStateEvents: () => unknown } };
    const read = vi.spyOn(room.currentState, 'getStateEvents');
    join(CUSTOM_AGENT);
    render();
    expect(result?.viewMode).toBe('threaded');
    read.mockClear();

    visit(ROOM);
    publish(THREAD_MODE, { mode: 'room' });
    publish(THREAD_MODE, { mode: 'thread' });
    expect(read.mock.calls.every((call: unknown[]) => call[0] === THREAD_MODE)).toBe(true);

    act(() => setKnownMindroomAgents(ME, new Set([CUSTOM_AGENT])));
    expect(result?.viewMode).toBe('compact');
  });

  it('does not treat discovery of someone who joined during the visit as initial hydration', () => {
    render();
    join(CUSTOM_AGENT);
    act(() => setKnownMindroomAgents(ME, new Set([CUSTOM_AGENT])));
    expect(result?.viewMode).toBe('threaded');
    revisit();
    expect(result?.viewMode).toBe('compact');
  });

  it('does not pin failed lazy hydration before the SDK supplies members', async () => {
    membersLoaded = false;
    render();
    await act(async () => failLoadingMembers?.());
    expect(result?.viewMode).toBe('threaded');
    membersLoaded = true;
    join(AGENT);
    expect(result?.viewMode).toBe('compact');
    changeMember(AGENT, 'leave');
    expect(result?.viewMode).toBe('compact');
  });

  it('remembers choosing the view already shown by default', () => {
    render();
    act(() => result?.setViewMode('threaded'));
    expect(result?.viewMode).toBe('threaded');
    expect(storage.get(getRoomViewModeStorageKey(session, ROOM))).toBe('"threaded"');
  });
});

describe("a room's io.mindroom.default_view_mode", () => {
  it('opens a room with a responder in Threads when its default says so', () => {
    join(AGENT);
    state.set(DEFAULT_VIEW, { mode: 'threaded' });
    render();
    expect(result?.viewMode).toBe('threaded');
  });

  it('honors Compact over the automatic chronological mode', () => {
    state.set(THREAD_MODE, { mode: 'room' });
    state.set(DEFAULT_VIEW, { mode: 'compact' });
    render();
    expect(result?.viewMode).toBe('compact');
  });

  it.each([{}, { mode: 'classic' }, { mode: 'unknown' }, { mode: 3 }, 'threaded', null])(
    'uses Automatic for %j',
    (content) => {
      join(AGENT);
      state.set(DEFAULT_VIEW, content);
      render();
      expect(result?.viewMode).toBe('compact');
    }
  );

  it('ignores nonempty state keys', () => {
    join(AGENT);
    publish(DEFAULT_VIEW, { mode: 'threaded' }, 'other');
    render();
    expect(result?.viewMode).toBe('compact');
    revisit();
    expect(result?.viewMode).toBe('compact');
  });

  it('keeps the layout when room state changes in place, then uses the latest on return', () => {
    join(AGENT);
    render();
    expect(result?.viewMode).toBe('compact');
    publish(DEFAULT_VIEW, { mode: 'threaded' });
    expect(result?.viewMode).toBe('compact');
    revisit();
    expect(result?.viewMode).toBe('threaded');
    publish(DEFAULT_VIEW, {});
    expect(result?.viewMode).toBe('threaded');
    revisit();
    expect(result?.viewMode).toBe('compact');
  });

  it.each([SyncState.Prepared, SyncState.Error, SyncState.Reconnecting])(
    'uses the first caught-up room state after %s, then samples the visit',
    (initialSyncState) => {
      syncState = initialSyncState;
      state.set(DEFAULT_VIEW, { mode: 'threaded' });
      render();
      expect(result?.viewMode).toBe('threaded');

      act(() => {
        state.set(DEFAULT_VIEW, { mode: 'compact' });
        client.emit(RoomStateEvent.Events, event(DEFAULT_VIEW), {}, null);
        syncState = SyncState.Syncing;
        client.emit(ClientEvent.Sync, SyncState.Syncing, initialSyncState, {});
      });
      expect(result?.viewMode).toBe('compact');

      publish(DEFAULT_VIEW, { mode: 'threaded' });
      expect(result?.viewMode).toBe('compact');
      revisit();
      expect(result?.viewMode).toBe('threaded');
    }
  );

  it.each(['compact', 'classic'])('keeps a personal %s choice until reset', (chosen) => {
    const key = getRoomViewModeStorageKey(session, ROOM);
    storage.set(key, JSON.stringify(chosen));
    state.set(DEFAULT_VIEW, { mode: 'compact' });
    render();
    publish(DEFAULT_VIEW, { mode: 'threaded' });
    expect(result?.viewMode).toBe(chosen);
    act(() => result?.setViewMode(undefined));
    expect(result?.viewMode).toBe('threaded');
    expect(storage.has(key)).toBe(false);
  });

  it('keeps human DMs chronological even with a room default and a saved choice', () => {
    join(ROUTER);
    store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set([ROOM]) });
    state.set(DEFAULT_VIEW, { mode: 'compact' });
    const key = getRoomViewModeStorageKey(session, ROOM);
    storage.set(key, '"classic"');
    render();
    expect(result?.viewMode).toBe('threaded');
    expect(result?.availableViewModes).toEqual([]);
    expect(storage.get(key)).toBe('"classic"');
  });
});

describe("a room's io.mindroom.thread_mode", () => {
  it('follows live reply semantics in Automatic, but not with a personal choice', () => {
    join(AGENT);
    state.set(THREAD_MODE, { mode: 'room' });
    render();
    expect(result?.viewMode).toBe('threaded');
    publish(THREAD_MODE, { mode: 'thread' });
    expect(result?.viewMode).toBe('compact');
    publish(THREAD_MODE, { mode: 'room' });
    expect(result?.viewMode).toBe('threaded');
    act(() => result?.setViewMode('compact'));
    publish(THREAD_MODE, { mode: 'mixed' });
    publish(THREAD_MODE, { mode: 'room' });
    expect(result?.viewMode).toBe('compact');
    act(() => result?.setViewMode(undefined));
    expect(result?.viewMode).toBe('threaded');
  });
});
