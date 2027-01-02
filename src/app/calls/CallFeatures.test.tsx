// @vitest-environment jsdom
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStore, Provider } from 'jotai';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { ClientBindAtoms } from '../shell/ClientBindAtoms';
import { CallFeatures } from './CallFeatures';
import type { CallPhase } from './RoomCall';
import { withdrawLeftoverMemberships, withdrawOwnMemberships } from './callResume';
import { activeCallAtom, callPanelRoomAtom, type ActiveCall } from './callStore';
import { getCallWindowSettingsAtom } from './window/callWindowState';
import { CallTranscription } from './transcription/CallTranscription';
import { startAgentCall } from './agent/agentCaller';

// CallResume waits for a server sync before it reads the reload's call record; this client
// syncs only in the tests that set `syncState`, so the others stay about the page and the panel.
const client = vi.hoisted(() => ({
  syncState: null as string | null,
  clientRunning: true,
  getSyncState(): string | null {
    return this.syncState;
  },
  on: () => undefined,
  off: () => undefined,
  getSafeUserId: () => '@me:calls.test',
  getUserId: () => '@me:calls.test',
  getDeviceId: () => 'TABDEVICE',
  sendStateEvent: vi.fn(async () => undefined),
  rooms: new Map<string, unknown>(),
  getRoom(roomId: string): unknown {
    return this.rooms.get(roomId);
  },
}));
// Withdrawing leftover memberships finishes when a test says so.
const leftovers = vi.hoisted(() => ({ withdrawn: Promise.resolve() }));
vi.mock('./callResume', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./callResume')>()),
  withdrawLeftoverMemberships: vi.fn(() => leftovers.withdrawn),
}));
vi.mock('./RoomCall', () => ({
  RoomCall: class {
    join = async () => undefined;
  },
}));
vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));
vi.mock('../matrix/ClientStartupContext', () => ({
  useClientStartupContext: () => ({ hasCompletedInitialSync: false }),
}));
vi.mock('./IncomingCalls', () => ({ IncomingCalls: () => null }));
vi.mock('./IncomingCalls.css', () => ({ Host: 'incoming-calls' }));
vi.mock('./agent/AgentCallFailureNotice', () => ({
  AgentCallFailureNotice: () => null,
}));
// Transcription has tests of its own; here it only has to be there.
vi.mock('./transcription/CallTranscription', () => ({ CallTranscription: vi.fn(() => null) }));
vi.mock('./transcription/AgentCallTranscript', () => ({ AgentCallTranscript: () => null }));
vi.mock('./agent/agentCaller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./agent/agentCaller')>()),
  startAgentCall: vi.fn(),
}));
// The account's screens sit in the real gate; its binders need a client this fake is not.
vi.mock('../shell/useBindAtoms', () => ({ useBindAtoms: vi.fn() }));

const RESUME_KEY = 'mindroom.call.resume';

/** The call features as the signed-in pages hold them, behind the account's gate. */
const mount = (store: ReturnType<typeof createStore>) => {
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(
      <Provider store={store}>
        <MemoryRouter>
          <ClientBindAtoms>
            <CallFeatures />
          </ClientBindAtoms>
        </MemoryRouter>
      </Provider>
    );
  });
  return () => act(() => renderer?.unmount());
};

const runningCall = (
  withdrawal = Promise.resolve(),
  microphone = true,
  phase: CallPhase = 'connected',
  ownsMembership = true
) => {
  const leave = vi.fn(() => withdrawal);
  const active = {
    kind: 'room',
    call: {
      room: { roomId: '!call:calls.test' },
      leave,
      ownsMembership,
      get stopped() {
        return phase === 'failed' || leave.mock.calls.length > 0;
      },
      getState: () => ({ phase, microphone, camera: false, devices: {} }),
      getResumeInputs: () => ({ microphone, camera: false }),
    },
  } as unknown as ActiveCall;
  return { active, leave };
};

const pageTransition = (type: 'pagehide' | 'pageshow', persisted: boolean) =>
  act(() => {
    window.dispatchEvent(new PageTransitionEvent(type, { persisted }));
  });

const rememberAgentCall = () => {
  const roomId = '!agentcall:calls.test';
  client.rooms.set(roomId, {
    roomId,
    getMyMembership: () => 'join',
    getLiveTimeline: () => ({ getState: () => undefined }),
  });
  sessionStorage.setItem(
    RESUME_KEY,
    JSON.stringify({
      userId: '@me:calls.test',
      deviceId: 'TABDEVICE',
      roomId,
      kind: 'agent',
      agentUserId: '@mindroom_helper:calls.test',
      origin: { roomId: '!planning:calls.test' },
      microphone: true,
      camera: true,
      devices: {},
      savedAt: Date.now(),
    })
  );
  return roomId;
};

afterEach(() => {
  sessionStorage.clear();
  client.syncState = null;
  client.rooms.clear();
  leftovers.withdrawn = Promise.resolve();
});

describe('CallFeatures', () => {
  it.each(['live', 'paused'])(
    'offers a direct camera Stop while %s even with the docked call panel folded',
    (mode) => {
      const store = createStore();
      const { active } = runningCall();
      const stop = vi.fn();
      const state = {
        ...active.call.getState(),
        visualSource: 'camera',
        visualMode: 'openai_live_video',
        ...(mode === 'live'
          ? { copilotShare: { trackSid: 'TR_camera' } }
          : { copilotStatus: 'camera-paused' }),
      };
      Object.assign(active.call, { getState: () => state, stopAgentVisualShare: stop });
      store.set(activeCallAtom, { ...active, kind: 'agent' });
      store.set(getCallWindowSettingsAtom(client.getSafeUserId()), { mode: 'docked' });
      store.set(callPanelRoomAtom, active.call.room.roomId);
      const view = render(
        <Provider store={store}>
          <MemoryRouter initialEntries={[`/home/${encodeURIComponent(active.call.room.roomId)}`]}>
            <Routes>
              <Route path="/home/:roomIdOrAlias" element={<CallFeatures />} />
            </Routes>
          </MemoryRouter>
        </Provider>
      );
      try {
        expect(screen.getByRole('status').textContent).toMatch(
          mode === 'live' ? /OpenAI live view: camera/i : /Camera paused/i
        );
        fireEvent.click(screen.getByRole('button', { name: 'Stop Camera' }));
        expect(stop).toHaveBeenCalledOnce();
      } finally {
        view.unmount();
        localStorage.clear();
      }
    }
  );

  it('ends the call for good when the page goes into the back/forward cache', () => {
    const store = createStore();
    const unmount = mount(store);
    const { active, leave } = runningCall();
    store.set(activeCallAtom, active);

    pageTransition('pagehide', true);

    expect(leave).toHaveBeenCalledTimes(1);
    // Back shows the page without a dead call that would answer every new call `busy`.
    expect(store.get(activeCallAtom)).toBeUndefined();
    // And a reload soon after does not take the ended call up again.
    expect(sessionStorage.getItem(RESUME_KEY)).toBeNull();
    unmount();
  });

  it('remembers the call when the page unloads, so a reload takes it up', () => {
    const store = createStore();
    const unmount = mount(store);
    const { active, leave } = runningCall();
    store.set(activeCallAtom, active);

    pageTransition('pagehide', false);

    expect(leave).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem(RESUME_KEY) ?? '{}').roomId).toBe('!call:calls.test');
    unmount();
  });

  it('does not remember either call on pagehide after End starts before sync', async () => {
    rememberAgentCall();
    const store = createStore();
    const unmount = mount(store);
    let finishLeave!: () => void;
    const withdrawal = new Promise<void>((resolve) => {
      finishLeave = resolve;
    });
    const { active } = runningCall(withdrawal, false);
    act(() => store.set(activeCallAtom, active));
    const leaving = active.call.leave();

    try {
      pageTransition('pagehide', false);
      expect(sessionStorage.getItem(RESUME_KEY)).toBeNull();
    } finally {
      finishLeave();
      await leaving;
      unmount();
    }
  });

  it('forgets a remembered call when the page comes back from the back/forward cache', () => {
    const store = createStore();
    const unmount = mount(store);
    sessionStorage.setItem(RESUME_KEY, JSON.stringify({ roomId: '!call:calls.test' }));

    pageTransition('pageshow', true);

    expect(sessionStorage.getItem(RESUME_KEY)).toBeNull();
    unmount();
  });

  it('takes up no call for an account that signed out or switched while leftovers went', async () => {
    const roomId = '!call:calls.test';
    const room = {
      roomId,
      getMyMembership: () => 'join',
      loadMembersIfNeeded: vi.fn(async () => undefined),
      getLiveTimeline: () => ({ getEvents: () => [] }),
    };
    client.rooms.set(roomId, room);
    client.syncState = 'SYNCING';
    sessionStorage.setItem(
      RESUME_KEY,
      JSON.stringify({
        userId: '@me:calls.test',
        deviceId: 'TABDEVICE',
        roomId,
        kind: 'room',
        microphone: true,
        camera: false,
        devices: {},
        savedAt: Date.now(),
      })
    );
    let withdrawn!: () => void;
    leftovers.withdrawn = new Promise<void>((resolve) => {
      withdrawn = resolve;
    });
    const store = createStore();
    const unmount = mount(store);
    await vi.waitFor(() => expect(sessionStorage.getItem(RESUME_KEY)).toBeNull());

    unmount();
    withdrawn();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(room.loadMembersIfNeeded).not.toHaveBeenCalled();
    expect(store.get(activeCallAtom)).toBeUndefined();
  });

  it('does not resume an earlier call after another started and ended during startup cleanup', async () => {
    vi.mocked(startAgentCall).mockClear();
    rememberAgentCall();
    client.syncState = 'SYNCING';
    let withdrawn!: () => void;
    leftovers.withdrawn = new Promise<void>((resolve) => {
      withdrawn = resolve;
    });
    const store = createStore();
    const unmount = mount(store);
    try {
      await vi.waitFor(() => expect(sessionStorage.getItem(RESUME_KEY)).toBeNull());
      const { active } = runningCall();
      act(() => store.set(activeCallAtom, active));
      await act(async () => {
        await active.call.leave();
        store.set(activeCallAtom, undefined);
        withdrawn();
        await leftovers.withdrawn;
      });
      expect(startAgentCall).not.toHaveBeenCalled();
    } finally {
      unmount();
      withdrawn();
    }
  });

  it.each([
    { phase: 'connecting', announced: false, leaving: false, keepRoom: false },
    { phase: 'failed', announced: true, leaving: false, keepRoom: false },
    { phase: 'connected', announced: true, leaving: false, keepRoom: true },
    { phase: 'connected', announced: true, leaving: true, keepRoom: true },
  ] as const)(
    'cleans up on first sync with a $phase replacement call (leaving: $leaving)',
    async ({ phase, announced, leaving, keepRoom }) => {
      vi.mocked(withdrawLeftoverMemberships).mockClear();
      rememberAgentCall();
      let finishLeave!: () => void;
      const withdrawal = new Promise<void>((resolve) => {
        finishLeave = resolve;
      });
      const { active, leave } = runningCall(withdrawal, true, phase, announced);
      if (leaving) void leave();
      const store = createStore();
      store.set(activeCallAtom, active);
      client.syncState = 'SYNCING';
      const unmount = mount(store);
      try {
        await vi.waitFor(() => expect(withdrawLeftoverMemberships).toHaveBeenCalledOnce());
        const keep = vi.mocked(withdrawLeftoverMemberships).mock.lastCall?.[1];
        expect(typeof keep === 'function' ? keep() : keep).toBe(
          keepRoom ? active.call.room.roomId : undefined
        );
        expect(sessionStorage.getItem(RESUME_KEY)).toBeNull();
      } finally {
        finishLeave();
        unmount();
      }
    }
  );

  const rememberRoomWithLeftover = () => {
    const roomId = rememberAgentCall();
    const memberKey = '_@me:calls.test_TABDEVICE_m.call';
    const room = {
      roomId,
      getLiveTimeline: () => ({
        getState: () => ({
          getStateEvents: () => [
            {
              getSender: client.getUserId,
              getStateKey: () => memberKey,
              getContent: () => ({ device_id: client.getDeviceId() }),
            },
          ],
        }),
      }),
    } as unknown as Room;
    return { room, roomId, memberKey };
  };

  it('leaves stale membership withdrawal to a manual join in the remembered room', async () => {
    const { room, roomId, memberKey } = rememberRoomWithLeftover();
    client.rooms.set(roomId, room);
    client.sendStateEvent.mockClear();
    client.syncState = 'SYNCING';
    let withdrawn!: () => void;
    leftovers.withdrawn = new Promise<void>((resolve) => {
      withdrawn = resolve;
    });
    const store = createStore();
    const unmount = mount(store);
    try {
      await vi.waitFor(() => expect(sessionStorage.getItem(RESUME_KEY)).toBeNull());
      const { active } = runningCall(undefined, true, 'connecting', false);
      Object.assign(active.call.room, { roomId });
      await act(async () => {
        store.set(activeCallAtom, active);
        // The manual join has sent its withdrawal but has not seen it in sync yet.
        await withdrawOwnMemberships(client as unknown as MatrixClient, [room]);
        withdrawn();
        await leftovers.withdrawn;
      });
      expect(client.sendStateEvent).toHaveBeenCalledExactlyOnceWith(
        roomId,
        'org.matrix.msc3401.call.member',
        {},
        memberKey
      );
    } finally {
      unmount();
      withdrawn();
    }
  });

  it('keeps a superseded room out of the first sweep, then cleans it up if the join ended', async () => {
    const { room, roomId, memberKey } = rememberRoomWithLeftover();
    vi.mocked(withdrawLeftoverMemberships).mockClear();
    vi.mocked(startAgentCall).mockClear();
    client.sendStateEvent.mockClear();
    let withdrawn!: () => void;
    leftovers.withdrawn = new Promise<void>((resolve) => {
      withdrawn = resolve;
    });
    const store = createStore();
    const { active } = runningCall(undefined, true, 'connecting', false);
    Object.assign(active.call.room, { roomId });
    store.set(activeCallAtom, active);
    // First sync reveals the stale membership while the manual join still awaits its grant.
    client.rooms.set(roomId, room);
    client.syncState = 'SYNCING';
    const unmount = mount(store);
    try {
      const sweep = vi.mocked(withdrawLeftoverMemberships);
      await vi.waitFor(() => expect(sweep).toHaveBeenCalledOnce());
      const keptRoomId = sweep.mock.lastCall?.[2];
      expect(sessionStorage.getItem(RESUME_KEY)).toBeNull();
      await act(async () => {
        await active.call.leave();
        store.set(activeCallAtom, undefined);
        withdrawn();
        await leftovers.withdrawn;
      });
      expect({ keptRoomId, writes: client.sendStateEvent.mock.calls.length }).toEqual({
        keptRoomId: roomId,
        writes: 1,
      });
      expect(client.sendStateEvent).toHaveBeenCalledWith(
        roomId,
        'org.matrix.msc3401.call.member',
        {},
        memberKey
      );
      expect(startAgentCall).not.toHaveBeenCalled();
    } finally {
      unmount();
      withdrawn();
    }
  });

  it('takes an agent call up again without restoring its old camera', async () => {
    rememberAgentCall();
    client.syncState = 'SYNCING';
    const unmount = mount(createStore());

    await vi.waitFor(() =>
      expect(startAgentCall).toHaveBeenCalledWith(
        client,
        expect.any(Function),
        expect.objectContaining({ agentUserId: '@mindroom_helper:calls.test', microphone: true })
      )
    );
    expect(vi.mocked(startAgentCall).mock.lastCall?.[2]).not.toHaveProperty('video');
    unmount();
  });

  it("transcribes this device's speech in the call", () => {
    const unmount = mount(createStore());
    expect(CallTranscription).toHaveBeenCalled();
    unmount();
  });

  it('leaves the call when the screens of its account go away', () => {
    const store = createStore();
    const unmount = mount(store);
    const { active, leave } = runningCall();
    store.set(activeCallAtom, active);

    unmount();

    expect(leave).toHaveBeenCalledTimes(1);
    expect(store.get(activeCallAtom)).toBeUndefined();
  });
});
