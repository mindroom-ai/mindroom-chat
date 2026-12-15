import 'fake-indexeddb/auto';
import { EventEmitter } from 'events';
import React from 'react';
import { Provider, createStore } from 'jotai';
import { IDBFactory } from 'fake-indexeddb';
import {
  ClientEvent,
  MatrixEvent,
  RoomEvent,
  SyncState,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import InviteSound from '../../../public/sound/invite.ogg';
import { ClientConfigProvider, type ClientConfig } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { createSessionId } from '../matrix/session/sessions';
import { allInvitesAtom } from '../matrix/state/inviteList';
import { Membership } from '../matrix/types/room';
import { isComputerShown, listCanvases } from '../canvas/canvasIndexStore';
import { playChime } from '../notifications/playChime';
import { CanvasIndexFeature } from '../canvas/CanvasIndexFeature';
import { InviteNotifications } from '../notifications/InviteNotifications';

import { activeCallAtom, callStartingAtom } from '../calls/callStore';
import { fakeActiveCall } from '../../test/utils/fakeActiveCall';
import { liveCaptureAtom } from '../composer/capture/liveCapture';
import type { VoiceCaptureSession } from '../composer/voice/voiceCaptureSession';
import * as nativeAudio from '../native/nativeAudio';
import { ClientBindAtoms } from './ClientBindAtoms';
import { NativeIOSCaptureCallFeature } from './ClientNonUIFeatures';

type Store = ReturnType<typeof createStore>;

vi.mock('../notifications/playChime', () => ({ playChime: vi.fn(() => Promise.resolve()) }));

// Keep the real shell gate and invite binding, without starting unrelated account features.
vi.mock('./useBindAtoms', async () => {
  const { useBindAllInvitesAtom } = await import('../matrix/state/inviteList');
  return { useBindAtoms: useBindAllInvitesAtom };
});

const inviteRoom = (roomId: string) => ({
  roomId,
  membership: Membership.Invite,
  getMyMembership() {
    return this.membership;
  },
});

type MockRoom = ReturnType<typeof inviteRoom>;

function inviteClient(
  userId: string,
  stored: MockRoom[],
  initialState: SyncState = SyncState.Syncing
) {
  const rooms = new Map(stored.map((room) => [room.roomId, room]));
  let syncState = initialState;
  const emitter = Object.assign(new EventEmitter(), {
    getRooms: () => [...rooms.values()],
    getRoom: (roomId: string) => rooms.get(roomId) ?? null,
    getSyncState: () => syncState,
    getSyncStateData: () => ({ fromCache: syncState === SyncState.Prepared }),
    getUserId: () => userId,
  });
  return {
    mx: emitter as unknown as MatrixClient,
    storeRoom(room: MockRoom) {
      rooms.set(room.roomId, room);
      emitter.emit(ClientEvent.Room, room);
    },
    setMembership(room: MockRoom, membership: Membership) {
      room.membership = membership;
      emitter.emit(RoomEvent.MyMembership, room, membership);
    },
    deleteRoom(room: MockRoom) {
      rooms.delete(room.roomId);
      emitter.emit(ClientEvent.DeleteRoom, room.roomId);
    },
    serverSync() {
      const previous = syncState;
      syncState = SyncState.Syncing;
      emitter.emit(ClientEvent.Sync, syncState, previous, {});
    },
  };
}

const inviteShell = (store: Store, client: MatrixClient, strict = false) => {
  const tree = React.createElement(
    Provider,
    { store },
    React.createElement(
      MatrixClientProvider,
      { key: client.getUserId(), value: client },
      React.createElement(
        ClientBindAtoms,
        null,
        React.createElement(MemoryRouter, {}, React.createElement(InviteNotifications))
      )
    )
  );
  return strict ? React.createElement(React.StrictMode, {}, tree) : tree;
};

describe('InviteNotifications', () => {
  let renderer: ReactTestRenderer | undefined;
  const play = vi.mocked(playChime);
  let notificationMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    notificationMock = vi.fn(function () {
      return { close: vi.fn() };
    });
    Object.defineProperty(notificationMock, 'permission', {
      configurable: true,
      value: 'granted',
    });
    vi.stubGlobal('window', {
      Notification: notificationMock,
      closed: false,
    });
  });

  afterEach(() => {
    if (renderer) {
      act(() => {
        renderer?.unmount();
      });
    }
    renderer = undefined;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('lists stored and first-sync invites quietly, then announces a live invite', async () => {
    const store = createStore();
    const stored = inviteRoom('!stored:server');
    const before = inviteRoom('!before-sync:server');
    const batched = inviteRoom('!batched-with-sync:server');
    const client = inviteClient('@starting:server', [stored], SyncState.Prepared);

    const published = vi.fn();
    const unsubscribe = store.sub(allInvitesAtom, published);
    try {
      await act(async () => {
        renderer = create(inviteShell(store, client.mx));
      });
    } finally {
      unsubscribe();
    }
    expect(store.get(allInvitesAtom)).toEqual([stored.roomId]);
    expect(published).toHaveBeenCalledOnce();

    await act(async () => client.storeRoom(before));
    expect(store.get(allInvitesAtom)).toEqual([stored.roomId, before.roomId]);
    // React can render the SDK's last room event and sync completion together.
    await act(async () => {
      client.storeRoom(batched);
      client.serverSync();
    });
    expect(store.get(allInvitesAtom)).toEqual([stored.roomId, before.roomId, batched.roomId]);
    expect(play).not.toHaveBeenCalled();
    expect(notificationMock).not.toHaveBeenCalled();

    const live = inviteRoom('!live:server');
    await act(async () => client.storeRoom(live));
    expect(store.get(allInvitesAtom)).toContain(live.roomId);
    expect(play).toHaveBeenCalledExactlyOnceWith(InviteSound);
    expect(notificationMock).toHaveBeenCalledExactlyOnceWith('Invitation', {
      body: 'You have 1 new invitation request.',
      silent: true,
    });
  });

  it('waits for the SDK store and follows invite removal on join and deletion', async () => {
    const store = createStore();
    const stored = inviteRoom('!cached:server');
    const live = inviteRoom('!waiting-to-store:server');
    const client = inviteClient('@synced:server', [stored]);
    await act(async () => {
      renderer = create(inviteShell(store, client.mx));
    });
    expect(store.get(allInvitesAtom)).toEqual([stored.roomId]);

    await act(async () => client.setMembership(live, Membership.Invite));
    expect(store.get(allInvitesAtom)).toEqual([stored.roomId]);
    expect(play).not.toHaveBeenCalled();
    expect(notificationMock).not.toHaveBeenCalled();

    await act(async () => client.storeRoom(live));
    expect(store.get(allInvitesAtom)).toEqual([stored.roomId, live.roomId]);
    expect(play).toHaveBeenCalledOnce();
    expect(notificationMock).toHaveBeenCalledOnce();

    await act(async () => client.setMembership(stored, Membership.Join));
    expect(store.get(allInvitesAtom)).toEqual([live.roomId]);
    await act(async () => client.deleteRoom(live));
    expect(store.get(allInvitesAtom)).toEqual([]);
    expect(play).toHaveBeenCalledOnce();
    expect(notificationMock).toHaveBeenCalledOnce();
  });

  it('rebinds quietly across accounts in StrictMode and announces the first live invite', async () => {
    const store = createStore();
    const shared = '!shared:server';
    const alice = inviteClient('@alice:server', [inviteRoom(shared), inviteRoom('!old:server')]);
    const cached = '!bob-cached:server';
    const bob = inviteClient('@bob:server', [inviteRoom(cached)]);

    await act(async () => {
      renderer = create(inviteShell(store, alice.mx, true));
    });
    expect(store.get(allInvitesAtom)).toEqual([shared, '!old:server']);
    await act(async () => renderer?.update(inviteShell(store, bob.mx, true)));
    expect(store.get(allInvitesAtom)).toEqual([cached]);

    await act(async () => alice.storeRoom(inviteRoom('!late-old-account:server')));
    expect(store.get(allInvitesAtom)).toEqual([cached]);
    expect(play).not.toHaveBeenCalled();
    expect(notificationMock).not.toHaveBeenCalled();

    await act(async () => bob.storeRoom(inviteRoom(shared)));
    expect(store.get(allInvitesAtom)).toEqual([cached, shared]);
    expect(play).toHaveBeenCalledOnce();
    expect(notificationMock).toHaveBeenCalledExactlyOnceWith('Invitation', {
      body: 'You have 1 new invitation request.',
      silent: true,
    });
  });
});

describe('CanvasIndexFeature', () => {
  const ROOM_ID = '!room:example.org';
  const AGENT = '@mindroom_planner:example.org';
  const VIEWER = '@alice:example.org';
  const HOMESERVER = 'https://example.org';
  const SESSION = createSessionId(HOMESERVER, VIEWER);

  const showComputerNotice = () =>
    new MatrixEvent({
      event_id: '$computer',
      room_id: ROOM_ID,
      sender: AGENT,
      type: 'm.room.message',
      origin_server_ts: 1,
      content: {
        msgtype: 'm.notice',
        body: 'Opening the computer.',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' },
        'io.mindroom.ui_action': {
          version: 1,
          action: 'show_computer',
          requester_id: VIEWER,
          agent_user_id: AGENT,
          room_id: ROOM_ID,
          thread_id: '$thread',
        },
      },
    });

  // The planner agent publishes its MindRoom server, as a MindRoom that sets no Computers URL does.
  const serverState = new MatrixEvent({
    type: 'io.mindroom.server',
    state_key: AGENT,
    sender: AGENT,
    room_id: ROOM_ID,
    event_id: '$server',
    origin_server_ts: 1,
    content: { api_origin: 'http://localhost:8765', computer: true },
  });

  const createClient = () => {
    const room = {
      roomId: ROOM_ID,
      myUserId: VIEWER,
      getMyMembership: () => 'join',
      currentState: {
        getStateEvents: (type: string) => (type === 'io.mindroom.server' ? [serverState] : []),
      },
      getMember: (userId: string) => ({ userId, membership: 'join' }),
      getLiveTimeline: () => ({ getEvents: () => [] }),
      getThreads: () => [],
      findEventById: () => undefined,
    } as unknown as Room;
    return Object.assign(new EventEmitter(), {
      getSafeUserId: () => VIEWER,
      getUserId: () => VIEWER,
      getHomeserverUrl: () => HOMESERVER,
      getRoom: (roomId: string) => (roomId === ROOM_ID ? room : null),
      getRooms: () => [room],
    }) as unknown as MatrixClient & EventEmitter;
  };

  const settle = async () => {
    // IndexedDB work finishes over several tasks.
    for (let index = 0; index < 5; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });
    }
  };

  // Canvases are off in every case; only the computer service differs.
  const recordNoticeWith = async (mindroom: ClientConfig['mindroom'], bindsTokens = false) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              versions: ['v1.11'],
              unstable_features: { 'io.mindroom.openid_audience': bindsTokens },
            }),
            { status: 200 }
          )
      )
    );
    const mx = createClient();
    let renderer: ReactTestRenderer | undefined;
    await act(async () => {
      renderer = create(
        React.createElement(
          Provider,
          { store: createStore() },
          React.createElement(
            ClientConfigProvider,
            { value: { mindroom } },
            React.createElement(
              MatrixClientProvider,
              { value: mx },
              React.createElement(CanvasIndexFeature)
            )
          )
        )
      );
    });
    // The homeserver's binding answer arrives after the first render.
    await act(async () => {
      await settle();
    });
    mx.emit(ClientEvent.Event, showComputerNotice());
    await settle();
    await act(async () => {
      renderer?.unmount();
    });
    vi.unstubAllGlobals();
    return isComputerShown(SESSION, ROOM_ID, '$thread');
  };

  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
  });

  it('records where an agent showed its computer when only a computer service is configured', async () => {
    const mindroom = {
      canvas: { enabled: false },
      computers: { apiUrl: 'https://computers.example.org' },
    };
    expect(await recordNoticeWith(mindroom)).toBe(true);
    expect(await listCanvases(SESSION)).toEqual([]);
  });

  it('records nothing with canvases and computers both off', async () => {
    expect(await recordNoticeWith({ canvas: { enabled: false } })).toBe(false);
  });

  it('records for a server the room agents publish while the homeserver binds tokens', async () => {
    expect(await recordNoticeWith({ canvas: { enabled: false } }, true)).toBe(true);
  });
});

describe('NativeIOSCaptureCallFeature', () => {
  it.each(['start', 'active', 'phase'] as const)(
    'parks actual native audio on call %s, not WebKit audio or a retained failed call',
    async (stage) => {
      const store = createStore();
      const { active, setPhase } = fakeActiveCall('failed');
      const ownsNative = vi.spyOn(nativeAudio, 'hasActiveNativeIOSCapture').mockReturnValue(false);
      const preference = vi
        .spyOn(nativeAudio, 'shouldUseNativeIOSMicrophone')
        .mockReturnValue(false);
      const park = vi.fn(() => ownsNative.mockReturnValue(false));
      const session = {
        park,
        getSnapshot: () => ({ phase: 'recording' }),
      } as unknown as VoiceCaptureSession;
      store.set(liveCaptureAtom, { kind: 'voice', session });
      let renderer: ReactTestRenderer | undefined;
      await act(async () => {
        renderer = create(
          React.createElement(Provider, { store }, React.createElement(NativeIOSCaptureCallFeature))
        );
      });
      try {
        await act(async () => store.set(callStartingAtom, { roomId: '!room:server' }));
        expect(park).not.toHaveBeenCalled();
        await act(async () => store.set(callStartingAtom, undefined));
        ownsNative.mockReturnValue(true);
        // The preference has changed to System default since the native recorder started.
        await act(async () => store.set(activeCallAtom, active));
        expect(park).not.toHaveBeenCalled();
        if (stage === 'start') {
          await act(async () => {
            store.set(callStartingAtom, { roomId: '!room:server' });
            expect(park).toHaveBeenCalledOnce();
          });
        } else if (stage === 'active') {
          await act(async () => {
            store.set(activeCallAtom, fakeActiveCall().active);
            expect(park).toHaveBeenCalledOnce();
          });
        } else {
          await act(async () => setPhase('connecting'));
        }
        expect(park).toHaveBeenCalledOnce();
      } finally {
        await act(async () => renderer?.unmount());
        ownsNative.mockRestore();
        preference.mockRestore();
      }
    }
  );
});
