// @vitest-environment jsdom
import { Provider, createStore } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Capacitor } from '@capacitor/core';
import { activeCallAtom, type ActiveCall } from '../calls/callStore';
import type { CallPhase } from '../calls/RoomCall';
import { AndroidCallServiceFeature, CallFeatures } from '../calls/CallFeatures';
import {
  isAndroidCallServiceAvailable,
  startAndroidCallService,
  stopAndroidCallService,
} from './androidCallService';

const pluginMocks = vi.hoisted(() => ({
  start: vi.fn<(options?: { roomName?: string }) => Promise<{ active?: boolean }>>(),
  stop: vi.fn<() => Promise<void>>(),
  rooms: new Map<string, { name: string }>(),
  onAppStateChange: undefined as ((state: { isActive: boolean }) => void) | undefined,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: vi.fn(() => false),
    getPlatform: vi.fn(() => 'web'),
    isPluginAvailable: vi.fn(() => false),
  },
  registerPlugin: vi.fn(() => ({
    start: pluginMocks.start,
    stop: pluginMocks.stop,
  })),
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (event: string, listener: (state: { isActive: boolean }) => void) => {
      if (event === 'appStateChange') pluginMocks.onAppStateChange = listener;
      return {
        remove: vi.fn(async () => {
          if (event === 'appStateChange' && pluginMocks.onAppStateChange === listener) {
            pluginMocks.onAppStateChange = undefined;
          }
        }),
      };
    }),
  },
}));

vi.mock('../matrix/hooks/useMatrixClient', () => {
  const client = {
    getRoom: (roomId: string) => pluginMocks.rooms.get(roomId) ?? null,
    getDeviceId: () => 'TABDEVICE',
    getSafeUserId: () => '@me:example',
    getSyncState: () => null,
    on: () => undefined,
    off: () => undefined,
  };
  return { useMatrixClient: () => client };
});
vi.mock('../calls/IncomingCalls', () => ({ IncomingCalls: () => null }));
vi.mock('../calls/transcription/CallTranscription', () => ({ CallTranscription: () => null }));
vi.mock('../calls/transcription/AgentCallTranscript', () => ({ AgentCallTranscript: () => null }));
vi.mock('../calls/window/CallWindowHost', () => ({ CallWindowHost: () => null }));

const enableAndroidPlugin = () => {
  vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
  vi.mocked(Capacitor.getPlatform).mockReturnValue('android');
  vi.mocked(Capacitor.isPluginAvailable).mockImplementation((name) => name === 'MindRoomCall');
};

type FakeCallState = {
  phase: CallPhase;
  leaving?: boolean;
  microphone: boolean;
  microphoneTrack?: { id: string };
};

const createFakeCall = (roomId: string, roomName: string, initialState: FakeCallState) => {
  let state: FakeCallState = initialState;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  return {
    room: { roomId, name: roomName },
    getState: () => state,
    get stopped() {
      return state.leaving === true || state.phase === 'failed' || state.phase === 'ended';
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    update(patch: Partial<FakeCallState>) {
      state = { ...state, ...patch };
      notify();
    },
  };
};

const mountService = async (store: ReturnType<typeof createStore>) => {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <Provider store={store}>
        <AndroidCallServiceFeature />
      </Provider>
    );
  });
  return renderer;
};

const mountRoomCall = async () => {
  const store = createStore();
  const call = createFakeCall('!room:example', 'Standup', { phase: 'connected', microphone: true });
  store.set(activeCallAtom, { kind: 'room', call } as unknown as ActiveCall);
  return { call, renderer: await mountService(store), store };
};

const setAppActive = (isActive: boolean) =>
  act(async () => pluginMocks.onAppStateChange?.({ isActive }));

const holdNextStart = () => {
  let finishStart!: (result: { active: boolean }) => void;
  pluginMocks.start.mockReturnValueOnce(
    new Promise((resolve) => {
      finishStart = resolve;
    })
  );
  return finishStart;
};

describe('androidCallService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pluginMocks.rooms.clear();
    pluginMocks.onAppStateChange = undefined;
    pluginMocks.start.mockReset().mockResolvedValue({ active: true });
    pluginMocks.stop.mockResolvedValue(undefined);
    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(false);
    vi.mocked(Capacitor.getPlatform).mockReturnValue('web');
    vi.mocked(Capacitor.isPluginAvailable).mockReturnValue(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports availability only on native Android with MindRoomCall plugin', () => {
    expect(isAndroidCallServiceAvailable()).toBe(false);

    vi.mocked(Capacitor.isNativePlatform).mockReturnValue(true);
    vi.mocked(Capacitor.getPlatform).mockReturnValue('ios');
    vi.mocked(Capacitor.isPluginAvailable).mockReturnValue(true);
    expect(isAndroidCallServiceAvailable()).toBe(false);

    vi.mocked(Capacitor.getPlatform).mockReturnValue('android');
    vi.mocked(Capacitor.isPluginAvailable).mockReturnValue(false);
    expect(isAndroidCallServiceAvailable()).toBe(false);

    enableAndroidPlugin();
    expect(isAndroidCallServiceAvailable()).toBe(true);
  });

  it('swallows native start and stop failures with warnings', async () => {
    enableAndroidPlugin();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    pluginMocks.start.mockRejectedValueOnce(new Error('FGS blocked'));
    pluginMocks.stop.mockRejectedValueOnce(new Error('stop failed'));

    await expect(startAndroidCallService('Standup')).resolves.toBe(false);
    await expect(stopAndroidCallService()).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenNthCalledWith(
      1,
      '[android-call] could not start call foreground service',
      expect.any(Error)
    );
    expect(warn).toHaveBeenNthCalledWith(
      2,
      '[android-call] could not stop call foreground service',
      expect.any(Error)
    );
  });

  it('does nothing in AndroidCallServiceFeature outside native Android', async () => {
    const { renderer } = await mountRoomCall();
    expect(pluginMocks.start).not.toHaveBeenCalled();
    expect(pluginMocks.stop).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });

  it('retries start once microphone becomes active after connected on Android 14+ and stops on end/unmount', async () => {
    enableAndroidPlugin();
    // RoomCall connects BEFORE requesting RECORD_AUDIO, so initial connecting + connected starts
    // return { active: false }, then publishing the microphone track retries and succeeds.
    pluginMocks.start
      .mockResolvedValueOnce({ active: false })
      .mockResolvedValueOnce({ active: false })
      .mockResolvedValue({ active: true });
    const store = createStore();

    const renderer = await mountService(store);
    expect(pluginMocks.start).not.toHaveBeenCalled();

    const call = createFakeCall('!room:example', 'Design Sync', {
      phase: 'connecting',
      microphone: true,
    });
    await act(async () => {
      store.set(activeCallAtom, { kind: 'room', call } as unknown as ActiveCall);
    });
    expect(pluginMocks.start).toHaveBeenCalledTimes(1);
    expect(pluginMocks.start).toHaveBeenLastCalledWith({ roomName: 'Design Sync' });

    // RoomCall enters connected while RECORD_AUDIO prompt is still pending -> still active: false.
    await act(async () => {
      call.update({ phase: 'connected' });
    });
    expect(pluginMocks.start).toHaveBeenCalledTimes(2);

    // Microphone permission is granted and the local audio track is published -> retries and succeeds.
    await act(async () => {
      call.update({ microphoneTrack: { id: 'mic-track-1' } });
    });
    expect(pluginMocks.start).toHaveBeenCalledTimes(3);

    // Further state updates while already active on native do not spam start.
    await act(async () => {
      call.update({ phase: 'reconnecting' });
    });
    expect(pluginMocks.start).toHaveBeenCalledTimes(3);

    // Simulate promotion failing after the bridge acknowledged start, with no further native callback.
    await setAppActive(false);
    expect(pluginMocks.start).toHaveBeenCalledTimes(3);
    await setAppActive(true);
    expect(pluginMocks.start).toHaveBeenCalledTimes(4);
    expect(pluginMocks.start).toHaveBeenLastCalledWith({ roomName: 'Design Sync' });

    await act(async () => call.update({ phase: 'ended' }));
    await setAppActive(true);
    expect(pluginMocks.start).toHaveBeenCalledTimes(4);
    expect(pluginMocks.stop).toHaveBeenCalledTimes(1);

    // Agent call prefers origin room name, retries on foreground return if denied initially, and stops on unmount.
    pluginMocks.rooms.set('!origin:example', { name: 'Product Chat' });
    pluginMocks.start.mockResolvedValueOnce({ active: false }).mockResolvedValue({ active: true });
    const agentCall = createFakeCall('!agent-call:example', 'Agent Call', {
      phase: 'connected',
      microphone: false,
    });
    await act(async () => {
      store.set(activeCallAtom, {
        kind: 'agent',
        origin: { roomId: '!origin:example' },
        call: agentCall,
      } as unknown as ActiveCall);
    });
    expect(pluginMocks.start).toHaveBeenLastCalledWith({ roomName: 'Product Chat' });

    await setAppActive(true);
    expect(pluginMocks.start).toHaveBeenCalledTimes(6);

    await act(async () => {
      renderer.unmount();
    });
    expect(pluginMocks.stop).toHaveBeenCalledTimes(2);
  });

  it.each([
    { resume: false, accepted: true, starts: 2 },
    { resume: true, accepted: true, starts: 3 },
    { resume: false, accepted: false, starts: 3 },
  ])(
    'serializes refreshes when another foreground event is $resume and acceptance is $accepted',
    async ({ resume, accepted, starts }) => {
      enableAndroidPlugin();
      const { call, renderer } = await mountRoomCall();
      const finishStart = holdNextStart();

      await setAppActive(true);
      if (resume) await setAppActive(true);
      await act(async () => call.update({ microphoneTrack: { id: 'mic-track' } }));
      expect(pluginMocks.start).toHaveBeenCalledTimes(2);
      await act(async () => finishStart({ active: accepted }));
      expect(pluginMocks.start).toHaveBeenCalledTimes(starts);
      act(() => renderer.unmount());
    }
  );

  it('retries a rejected refresh on foreground, but not during hangup', async () => {
    enableAndroidPlugin();
    const { call, renderer } = await mountRoomCall();
    await act(async () => call.update({ microphoneTrack: { id: 'mic-track' } }));
    pluginMocks.start.mockResolvedValue({ active: false });
    await setAppActive(true);
    await setAppActive(false);
    expect(pluginMocks.start).toHaveBeenCalledTimes(2);
    await setAppActive(true);
    expect(pluginMocks.start).toHaveBeenCalledTimes(3);
    expect(pluginMocks.stop).not.toHaveBeenCalled();

    // Teardown clears the track while the phase is still connected.
    await act(async () => call.update({ leaving: true, microphoneTrack: undefined }));
    expect(pluginMocks.start).toHaveBeenCalledTimes(3);
    await setAppActive(true);
    expect(pluginMocks.start).toHaveBeenCalledTimes(3);
    act(() => renderer.unmount());
    expect(pluginMocks.stop).toHaveBeenCalledTimes(1);
  });

  it('stops on failure after a rejected refresh', async () => {
    enableAndroidPlugin();
    const { call, renderer } = await mountRoomCall();
    pluginMocks.start.mockResolvedValueOnce({ active: false });
    await setAppActive(true);
    expect(pluginMocks.stop).not.toHaveBeenCalled();

    await act(async () => call.update({ phase: 'failed' }));
    expect(pluginMocks.stop).toHaveBeenCalledTimes(1);
    await setAppActive(true);
    expect(pluginMocks.start).toHaveBeenCalledTimes(2);
    expect(pluginMocks.stop).toHaveBeenCalledTimes(1);
    act(() => renderer.unmount());
    expect(pluginMocks.stop).toHaveBeenCalledTimes(1);
  });

  it('stops a held start on pagehide without waiting for membership withdrawal', async () => {
    enableAndroidPlugin();
    const finishStart = holdNextStart();
    let finishLeave!: () => void;
    const withdrawal = new Promise<void>((resolve) => {
      finishLeave = resolve;
    });
    const call = createFakeCall('!room:example', 'Standup', {
      phase: 'connected',
      microphone: false,
    });
    const leave = vi.fn(async () => {
      call.update({ leaving: true });
      await withdrawal;
      call.update({ phase: 'ended' });
    });
    Object.assign(call, { leave, getResumeInputs: () => ({ microphone: false, camera: false }) });
    const store = createStore();
    store.set(activeCallAtom, { kind: 'room', call } as unknown as ActiveCall);

    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <Provider store={store}>
          <MemoryRouter>
            <CallFeatures />
          </MemoryRouter>
        </Provider>
      );
    });
    try {
      expect(pluginMocks.start).toHaveBeenCalledOnce();
      act(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
      });
      expect(leave).toHaveBeenCalledOnce();
      expect(call.stopped).toBe(true);
      expect(call.getState().phase).toBe('connected');
      expect(pluginMocks.stop).toHaveBeenCalledOnce();

      await act(async () => finishStart({ active: true }));
      expect(call.getState().phase).toBe('connected');
      expect(pluginMocks.stop).toHaveBeenCalledOnce();
      await act(async () => finishLeave());
      expect(call.getState().phase).toBe('ended');
      expect(pluginMocks.start).toHaveBeenCalledOnce();
      expect(pluginMocks.stop).toHaveBeenCalledOnce();
    } finally {
      act(() => renderer.unmount());
      sessionStorage.clear();
    }
    expect(pluginMocks.stop).toHaveBeenCalledOnce();
  });

  it.each(['during leave', 'after leave', 'after unmount'])(
    'drops a queued refresh and stops once when the reply arrives %s',
    async (reply) => {
      enableAndroidPlugin();
      const { call, renderer } = await mountRoomCall();
      const finishStart = holdNextStart();
      await setAppActive(true);
      await setAppActive(true);

      const duringLeave = reply === 'during leave';
      if (reply === 'after unmount') act(() => renderer.unmount());
      else await act(async () => call.update(duringLeave ? { leaving: true } : { phase: 'ended' }));
      expect(pluginMocks.stop).toHaveBeenCalledOnce();
      await act(async () => finishStart({ active: true }));
      expect(pluginMocks.start).toHaveBeenCalledTimes(2);
      expect(pluginMocks.stop).toHaveBeenCalledOnce();

      if (duringLeave) await act(async () => call.update({ phase: 'ended' }));
      if (reply !== 'after unmount') act(() => renderer.unmount());
      expect(pluginMocks.stop).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['initial start', 'foreground refresh'])(
    'stops before starting the next call while the old %s reply is held',
    async (pending) => {
      enableAndroidPlugin();
      const initial = pending === 'initial start';
      const initialReply = initial ? holdNextStart() : undefined;
      const { renderer, store } = await mountRoomCall();
      const finishStart = initialReply ?? holdNextStart();
      if (!initial) await setAppActive(true);
      await setAppActive(true);

      const next = createFakeCall('!next:example', 'Next call', {
        phase: 'connected',
        microphone: true,
      });
      await act(async () => {
        store.set(activeCallAtom, { kind: 'room', call: next } as unknown as ActiveCall);
      });
      const starts = initial ? 2 : 3;
      expect(pluginMocks.start).toHaveBeenCalledTimes(starts);
      expect(pluginMocks.start).toHaveBeenLastCalledWith({ roomName: 'Next call' });
      expect(pluginMocks.stop).toHaveBeenCalledTimes(1);
      const submissions = pluginMocks.start.mock.invocationCallOrder;
      const stop = pluginMocks.stop.mock.invocationCallOrder[0]!;
      expect(submissions.at(-2)).toBeLessThan(stop);
      expect(stop).toBeLessThan(submissions.at(-1)!);

      await act(async () => finishStart({ active: true }));
      expect(pluginMocks.start).toHaveBeenCalledTimes(starts);
      expect(pluginMocks.stop).toHaveBeenCalledTimes(1);
      await act(async () => next.update({ phase: 'ended' }));
      expect(pluginMocks.stop).toHaveBeenCalledTimes(2);
      act(() => renderer.unmount());
      expect(pluginMocks.stop).toHaveBeenCalledTimes(2);
    }
  );
});
