// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { useState, type ReactNode } from 'react';
import { useMeetingCapture, useMeetingWatcher } from '../../../client-sdk/desktop';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import type {
  MeetingCaptureEvent,
  MeetingCaptureHost,
  MeetingCaptureStatus,
} from '../../lib/meetingCaptureTypes';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { createSessionId, putSession, SESSION_STORE_KEY } from '../../matrix/session/sessions';
import { encodeBase64 } from '../../matrix/matrixHttpEncoding';
import { P4_RESPONSE } from '../../matrix/matrixHttp.testFixtures';
import { agent, roomId, setup } from '../../matrix/matrixHttpTransport.testHarness';
import { allRoomsAtom } from '../../matrix/state/roomList';
import {
  clearMeetingDetectionStore,
  getMeetingDetectionAtom,
} from '../../preferences/meetingDetection';
import '../../ui/__tests__/kitSetup';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  Room,
  RoomEvent,
  RoomMember,
  RoomMemberEvent,
  RoomState,
  RoomStateEvent,
  SyncState,
  type MatrixClient,
} from 'matrix-js-sdk';
import { awaitTranscript } from './confirmedTranscript';
import { useLocalMeetingWatcherStatus } from './meetingCaptureState';
import MeetingCaptureOwner from './MeetingCaptureOwner';
import { MeetingCaptureStatus as CaptureStrip } from './MeetingCaptureStatus';
import { MeetingDetectionSettings } from './MeetingDetectionSettings';

const navigation = vi.hoisted(() => ({
  room: '',
  navigateRoom: vi.fn(),
  navigateRoomThread: vi.fn(),
}));
vi.mock('../../navigation/useSelectedRoom', () => ({ useSelectedRoom: () => navigation.room }));
vi.mock('../../navigation/useRoomNavigate', () => ({ useRoomNavigate: () => navigation }));
vi.mock('../window/callWindowState', () => ({ useCallViewFloats: () => false }));
vi.mock('./confirmedTranscript', () => ({ awaitTranscript: vi.fn(async () => undefined) }));

const API = '/api/call-transcripts/v1';
const startPath = `${API}/rooms/${encodeURIComponent(roomId)}/call`;
const status = (): MeetingCaptureStatus => ({
  supported: true,
  watcherEnabled: false,
  activeSession: null,
  permissions: { microphone: 'granted', systemAudio: 'granted' },
});

afterEach(() => {
  cleanup();
  localStorage.removeItem(SESSION_STORE_KEY);
  clearMeetingDetectionStore(createSessionId('https://example.org', '@alice:example.org'));
});

function Start() {
  const { controller, state } = useMeetingCapture();
  return controller && state?.status?.supported ? (
    <>
      <button type="button" onClick={() => void controller.start(roomId)}>
        Start
      </button>
      <button type="button" onClick={() => void controller.start()}>
        Choose
      </button>
      <output data-room-id={state.roomId}>{state.issue}</output>
    </>
  ) : null;
}

function LocalStatus() {
  const status = useLocalMeetingWatcherStatus();
  return <output data-testid="local-status">{status?.reason ?? status?.phase}</output>;
}

const watcher = { enabled: true, roomIds: [roomId], preferred: roomId, ignored: [] };
const chooser = { ...watcher, enabled: false };
const otherRoomId = '!other:example.org';
const twoRooms = { ...watcher, roomIds: [roomId, otherRoomId] };
function Watcher({ mode }: { mode: true | 'chooser' | 'multiple' }) {
  useMeetingWatcher(mode === 'multiple' ? twoRooms : mode === true ? watcher : chooser);
  return null;
}

function rig(
  config?: ClientConfig,
  watch: boolean | 'chooser' | 'multiple' = false,
  children?: ReactNode,
  restoreWithoutRooms = false
) {
  const t = setup();
  const { mx } = t;
  const matrixRoom = mx.getRoom(roomId)!;
  Object.assign(matrixRoom, {
    getMyMembership: () => matrixRoom.getMember(mx.getSafeUserId())?.membership,
    isSpaceRoom: () => false,
    hasEncryptionStateEvent: () => false,
    membersLoaded: () => true,
    currentState: { getStateEvents: () => [] },
    name: 'Project',
    myUserId: mx.getSafeUserId(),
  });
  const otherRoom = Object.assign(Object.create(matrixRoom) as Room, { roomId: otherRoomId });
  vi.spyOn(mx, 'getRoom').mockImplementation((id) =>
    id === roomId ? matrixRoom : id === otherRoomId && watch === 'multiple' ? otherRoom : null
  );
  vi.spyOn(mx, 'getDeviceId').mockReturnValue('chat-device');
  const session = {
    baseUrl: mx.getHomeserverUrl(),
    userId: mx.getSafeUserId(),
    deviceId: 'chat-device',
    accessToken: 'matrix-token',
  };
  const { sessionId } = putSession(session);
  const store = createStore();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ versions: [] }))
  );
  let sink: ((event: MeetingCaptureEvent) => void) | undefined;
  const emit = (event: MeetingCaptureEvent) => sink?.(event);
  const host = {
    subscribe: vi.fn((listener: (event: MeetingCaptureEvent) => void) => {
      sink = listener;
      return () => {
        sink = undefined;
      };
    }),
    getStatus: vi.fn(async () => status()),
    setWatcherConfig: vi.fn<MeetingCaptureHost['setWatcherConfig']>(async ({ enabled }) => ({
      ...status(),
      watcherEnabled: enabled,
    })),
    requestManualPrompt: vi.fn(async () => undefined),
    stop: vi.fn(async (sessionId: string) =>
      emit({ type: 'session-ended', sessionId, reason: 'user-stop' })
    ),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    openPermissionSettings: vi.fn(async () => undefined),
    updateCompletion: vi.fn(async () => undefined),
    notifySaved: vi.fn(async () => undefined),
  } satisfies MeetingCaptureHost;
  vi.stubGlobal('mindroomDesktop', { meetingCapture: host });
  t.onHttp.mockImplementation((request) => {
    const body =
      request.path === `${API}/destination`
        ? { id: roomId, label: 'Project', isPersonalAssistant: false }
        : request.path === startPath
          ? { call: { id: 'meeting-1', roomId, source: 'external', endedAt: null } }
          : request.path === `${API}/calls/meeting-1/speech`
            ? { line: { kind: 'speech', text: 'Let’s get started.' } }
            : {};
    t.reply(request, {
      ...P4_RESPONSE,
      body_b64: encodeBase64(new TextEncoder().encode(JSON.stringify(body))),
    });
  });
  if (restoreWithoutRooms) {
    localStorage.setItem(
      `meetingDetection:${sessionId}`,
      JSON.stringify({ enabled: true, roomId })
    );
    vi.mocked(mx.getRoom).mockReturnValue(null);
  }
  const tree = (config: ClientConfig = {}) => (
    <ClientConfigProvider value={config}>
      <MatrixClientProvider value={mx}>
        <Provider store={store}>
          <MeetingCaptureOwner />
          <Start />
          {watch && <Watcher mode={watch} />}
          {children}
        </Provider>
      </MatrixClientProvider>
    </ClientConfigProvider>
  );
  const app = render(tree(config));
  const start = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Start' }));
    await waitFor(() => expect(host.requestManualPrompt).toHaveBeenCalledOnce());
  };
  const startedAtMs = Date.now();
  const consent = (
    offerId = host.setWatcherConfig.mock.lastCall?.[0].offerId ?? 'unoffered',
    sessionId = 'native-1'
  ) =>
    emit({
      type: 'session-started',
      session: {
        offerId,
        sessionId,
        destinationId: roomId,
        appName: 'Test',
        bundleId: 'test.app',
        pid: 1,
        startedAtMs,
        paused: false,
      },
    });
  const speech = () =>
    emit({
      type: 'audio-stretch',
      sessionId: 'native-1',
      source: 'self',
      startedAtMs,
      durationMs: 1,
      wav: new Uint8Array(76),
    });
  const stop = () => emit({ type: 'session-ended', sessionId: 'native-1', reason: 'user-stop' });
  return {
    ...t,
    app,
    tree,
    host,
    session,
    sessionId,
    store,
    matrixRoom,
    start,
    consent,
    emit,
    startedAtMs,
    speech,
    stop,
  };
}

it.each(['while finishing', 'after confirmation fails'] as const)(
  'keeps the warning only in the pinned room but removes recovery when it is encrypted %s',
  async (when) => {
    const finishing = when === 'while finishing';
    let finish!: () => void;
    const confirm = vi
      .mocked(awaitTranscript)
      .mockClear()
      .mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finish = finishing
              ? () => reject(new Error('Receipt check failed'))
              : () => resolve(undefined);
          })
      );
    navigation.navigateRoom.mockClear();
    const t = rig(
      undefined,
      false,
      <>
        <div data-testid="pinned">
          <CaptureStrip roomId={roomId} />
        </div>
        <div data-testid="other">
          <CaptureStrip roomId={otherRoomId} />
        </div>
      </>
    );
    const strip = within(screen.getByTestId('pinned'));
    const other = screen.getByTestId('other');
    await t.start();
    act(t.consent);
    await strip.findByText('Recording');
    act(t.speech);
    fireEvent.click(strip.getByRole('button', { name: 'Stop transcription' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    const room = t.mx.getRoom(roomId)!;
    const encrypt = () => vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    const publishEncryption = () => {
      t.mx.emit(
        RoomStateEvent.Events,
        new MatrixEvent({ type: 'm.room.encryption', room_id: roomId, state_key: '' }),
        new RoomState(roomId),
        null
      );
    };
    if (finishing) {
      encrypt();
      act(publishEncryption);
      expect(strip.getByRole('status').textContent).toBe('Preparing transcript…');
    }
    await act(async () => finish());
    const sdkIssue = screen.getByText('deliveryUnconfirmed');
    if (!finishing) {
      expect(sdkIssue.getAttribute('data-room-id')).toBe(roomId);
      expect(other.firstChild).toBeNull();
      const recovery = strip.getByRole('button', { name: 'Open Room' });
      fireEvent.click(recovery);
      expect(navigation.navigateRoom).toHaveBeenCalledExactlyOnceWith(roomId);
      encrypt();
      fireEvent.click(recovery); // Room eligibility changed before the rerender.
      expect(navigation.navigateRoom).toHaveBeenCalledOnce();
      act(publishEncryption);
    }
    expect(strip.getByRole('status').textContent).toBe('Couldn’t confirm the transcript.');
    expect(strip.queryByRole('button', { name: 'Open Room' })).toBeNull();
    expect(strip.getByRole('button', { name: 'Dismiss meeting status' })).toBeTruthy();
    expect(t.host.updateCompletion).toHaveBeenLastCalledWith('native-1', 'unconfirmed');
    expect(other.firstChild).toBeNull();
    expect(sdkIssue.hasAttribute('data-room-id')).toBe(false);
    expect(t.host.notifySaved).not.toHaveBeenCalled();
  }
);

it.each(['Open transcript', 'Dismiss meeting status', 'native Open'])(
  'keeps the confirmed transcript but clears the room strip after %s',
  async (action) => {
    function Layout() {
      const [roomVisible, setRoomVisible] = useState(true);
      const { state } = useMeetingCapture();
      return (
        <>
          <button type="button" onClick={() => setRoomVisible(!roomVisible)}>
            Switch room
          </button>
          {roomVisible && <CaptureStrip roomId={roomId} />}
          <output data-testid="sdk-result">{state?.result?.eventId}</output>
        </>
      );
    }
    navigation.navigateRoomThread.mockClear();
    let complete!: (eventId: string) => void;
    vi.mocked(awaitTranscript).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        })
    );
    const t = rig(undefined, false, <Layout />);
    await t.start();
    act(t.consent);
    await screen.findByText('Recording');
    act(t.speech);
    act(t.stop);
    await screen.findByText('Preparing transcript…');
    expect(screen.queryByRole('button', { name: 'Open transcript' })).toBeNull();
    await act(async () => complete('$synthetic-meeting'));
    const nativeOpen = () =>
      act(() => t.emit({ type: 'open-destination', roomId, threadId: '$synthetic-meeting' }));
    if (action === 'native Open') nativeOpen();
    else fireEvent.click(screen.getByRole('button', { name: action }));
    expect(screen.queryByText('Transcript saved')).toBeNull();
    const switchRoom = screen.getByRole('button', { name: 'Switch room' });
    fireEvent.click(switchRoom);
    fireEvent.click(switchRoom);
    expect(screen.queryByText('Transcript saved')).toBeNull();
    expect(screen.getByTestId('sdk-result').textContent).toBe('$synthetic-meeting');
    if (action === 'Dismiss meeting status') {
      expect(navigation.navigateRoomThread).not.toHaveBeenCalled();
      nativeOpen();
    }
    expect(navigation.navigateRoomThread).toHaveBeenCalledExactlyOnceWith(
      roomId,
      '$synthetic-meeting'
    );
  }
);

it.each(['no publication', 'unbound', 'bound but unchecked'] as const)(
  'keeps the Matrix room pin through navigation and leave (%s)',
  async (route) => {
    navigation.room = roomId;
    const config = route === 'unbound' ? hostnameConfig : undefined;
    const t = rig(config);
    if (route === 'bound but unchecked') {
      publish(t.mx, publishedOrigin);
      directRequests(t.mx, { current: 'bound' }, publishedOrigin);
    }
    await t.start();
    expect(t.requests).toMatchObject([
      {
        method: 'GET',
        path: `${API}/destination`,
        query: new URLSearchParams({ roomId }).toString(),
      },
    ]);
    expect(t.host.setWatcherConfig).toHaveBeenLastCalledWith({
      offerId: expect.any(String),
      enabled: false,
      destinations: [{ id: roomId, personal: false, label: 'Project' }],
      defaultDestinationId: null,
    });
    navigation.room = '!other:example.org';
    t.app.rerender(t.tree(config));
    const timeout = vi.spyOn(globalThis, 'setTimeout');
    try {
      act(t.consent);
      await waitFor(() => expect(t.requests).toHaveLength(3));
      const heartbeat = timeout.mock.calls.find(
        ([, delay]) => delay && delay > 15_000 && delay <= 20_000
      )?.[0];
      if (typeof heartbeat !== 'function') throw new Error('Expected the external heartbeat');
      act(() => {
        heartbeat();
      });
      await waitFor(() => expect(t.requests).toHaveLength(4));
      act(t.speech);
      await waitFor(() => expect(t.requests).toHaveLength(5));
      act(t.stop);
      await waitFor(() => expect(t.requests).toHaveLength(6));
    } finally {
      timeout.mockRestore();
    }
    expect(t.requests.slice(1).map(({ method, path }) => [method, path])).toEqual([
      ['GET', `${API}/destination`],
      ['POST', startPath],
      ['POST', startPath],
      ['POST', `${API}/calls/meeting-1/speech`],
      ['POST', `${API}/calls/meeting-1/leave`],
    ]);
    expect(t.hellos).toHaveLength(1);
    expect(
      vi.mocked(fetch).mock.calls.every(([input]) => String(input).endsWith('/versions'))
    ).toBe(true);
    expect(t.host.subscribe).toHaveBeenCalledOnce();
  }
);

it.each(['agent', 'account', 'device', 'deployment', 'membership', 'encryption'] as const)(
  'rejects stale consent after the %s changes',
  async (changed) => {
    const t = rig();
    await t.start();
    if (changed === 'agent') {
      t.members.delete(agent);
      const userId = '@mindroom_other:example.org';
      t.members.set(userId, { userId, membership: 'join' });
    } else if (changed === 'account') {
      putSession({ ...t.session, userId: '@other:example.org' });
    } else if (changed === 'device') {
      vi.mocked(t.mx.getDeviceId).mockReturnValue('other-device');
    } else if (changed === 'membership') {
      t.members.delete(t.session.userId);
    } else if (changed === 'encryption') {
      vi.spyOn(t.mx.getRoom(roomId)!, 'hasEncryptionStateEvent').mockReturnValue(true);
    } else {
      t.app.rerender(
        t.tree({
          homeserverList: [t.session.baseUrl],
          mindroom: { computers: { apiUrl: 'https://new.example.org' } },
        })
      );
    }
    act(t.consent);
    await waitFor(() => expect(t.host.stop).toHaveBeenCalledWith('native-1'));
    expect(t.requests).toHaveLength(1);
    expect(t.hellos).toHaveLength(1);
    expect(t.host.notifySaved).not.toHaveBeenCalled();
    expect(t.host.subscribe).toHaveBeenCalledOnce();
  }
);

const configuredOrigin = 'https://configured.example.org';
const publishedOrigin = 'https://published.example.org';
const hostnameConfig: ClientConfig = {
  homeserverList: ['example.org'],
  mindroom: { computers: { apiUrl: configuredOrigin, trustedApiUrls: [publishedOrigin] } },
};

const guardedConfig = { ...hostnameConfig, homeserverList: ['https://example.org'] };

function detectionRig(children?: ReactNode) {
  const t = rig(
    undefined,
    false,
    <>
      <MeetingDetectionSettings permissions={status().permissions} permission={vi.fn()} />
      {children}
    </>
  );
  const chooseProject = () => {
    Object.assign(t.matrixRoom, { getLastActiveTimestamp: () => 1 });
    act(() => t.store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [roomId] }));
    fireEvent.click(screen.getByRole('button', { name: 'Transcript destination' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Project' }));
  };
  return { ...t, chooseProject };
}

it('lets you choose a shared Matrix destination before its agent is loaded', async () => {
  const t = detectionRig();
  const member = t.members.get(agent)!;
  t.members.delete(agent);
  const loadMembers = vi.fn(async () => {
    t.members.set(agent, member);
  });
  Object.assign(t.matrixRoom, {
    membersLoaded: () => t.members.has(agent),
    loadMembersIfNeeded: loadMembers,
  });
  t.chooseProject();
  expect(loadMembers).not.toHaveBeenCalled();
  expect(t.hellos).toHaveLength(0);

  fireEvent.click(screen.getByRole('switch'));
  await screen.findByText('Destination ready');
  expect(loadMembers).toHaveBeenCalledOnce();
  expect(t.requests).toMatchObject([
    {
      method: 'GET',
      path: `${API}/destination`,
      query: new URLSearchParams({ roomId }).toString(),
    },
  ]);
  expect(t.host.setWatcherConfig).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      enabled: true,
      destinations: [{ id: roomId, label: 'Project', personal: false }],
      defaultDestinationId: null,
    })
  );
});

it('takes an automatic Mac meeting offer through save and opt-out', async () => {
  const t = detectionRig(<CaptureStrip roomId={roomId} />);
  await screen.findByRole('button', { name: 'Start' });
  expect(t.host.subscribe).toHaveBeenCalledOnce();
  const toggle = screen.getByRole('switch', { checked: false });
  const writes = () =>
    t.requests.filter(({ method }) => method !== 'GET').map(({ method, path }) => [method, path]);
  t.chooseProject();
  await act(async () => {});
  expect(t.host.setWatcherConfig).not.toHaveBeenCalledWith(
    expect.objectContaining({ enabled: true })
  );

  fireEvent.click(toggle);
  await screen.findByText('Destination ready');
  const [offer] = t.host.setWatcherConfig.mock.lastCall!;
  expect(offer).toMatchObject({
    enabled: true,
    destinations: [{ id: roomId, label: 'Project', personal: false }],
    defaultDestinationId: null,
  });
  if (!offer.offerId) throw new Error('Expected an automatic offer ID');
  const { offerId } = offer;
  expect(writes()).toEqual([]);
  await act(async () => t.emit({ type: 'prompt-dismissed', offerId }));
  expect(writes()).toEqual([]);

  // A fresh native prompt can use the same watcher offer ID.
  act(() => t.consent(offerId));
  await screen.findByText('Recording');
  expect(writes()).toEqual([['POST', startPath]]);
  act(t.speech);
  const confirm = vi.mocked(awaitTranscript).mockClear().mockResolvedValueOnce('$saved-meeting');
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Stop transcription' }));
  });
  await screen.findByText('Transcript saved');
  expect(confirm).toHaveBeenCalledExactlyOnceWith(
    t.mx,
    roomId,
    { callId: 'meeting-1', rowEventId: null },
    expect.any(AbortSignal)
  );
  expect(t.host.notifySaved).toHaveBeenCalledExactlyOnceWith('native-1', {
    roomId,
    destinationLabel: 'Project',
    eventId: '$saved-meeting',
  });

  const lateOfferId = t.host.setWatcherConfig.mock.lastCall?.[0].offerId;
  if (!lateOfferId) throw new Error('Expected the last automatic offer ID');
  fireEvent.click(toggle);
  await screen.findByText('Off');
  expect(t.host.setWatcherConfig).toHaveBeenLastCalledWith(
    expect.objectContaining({ enabled: false })
  );
  await act(async () => t.consent(lateOfferId, 'native-late'));
  expect(t.host.stop).toHaveBeenCalledWith('native-late', true);
  expect(writes()).toEqual([
    ['POST', startPath],
    ['POST', `${API}/calls/meeting-1/speech`],
    ['POST', `${API}/calls/meeting-1/leave`],
  ]);
  expect(t.host.requestManualPrompt).not.toHaveBeenCalled();
});

const publish = (mx: MatrixClient, apiOrigin: string) => {
  const event = new MatrixEvent({
    type: 'io.mindroom.server',
    room_id: roomId,
    sender: agent,
    state_key: agent,
    content: { api_origin: apiOrigin },
  });
  Object.assign(mx.getRoom(roomId)!.currentState, {
    getStateEvents: (type: string) => (type === event.getType() ? [event] : []),
  });
};

it.each(['absent', 'empty'])(
  'verifies a Matrix-only room without waiting for /versions (configured trust: %s)',
  async (trust) => {
    const t = rig(trust === 'empty' ? { mindroom: { computers: { trustedApiUrls: [] } } } : {});
    publish(t.mx, publishedOrigin);
    const versions = vi.mocked(fetch).mockImplementation(() => new Promise<Response>(() => {}));
    let loaded!: () => void;
    const loadMembers = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          loaded = resolve;
        })
    );
    Object.assign(t.mx.getRoom(roomId)!, {
      membersLoaded: () => false,
      loadMembersIfNeeded: loadMembers,
    });
    const start = await screen.findByRole('button', { name: 'Start' });
    vi.useFakeTimers();
    fireEvent.click(start);
    expect(loadMembers).toHaveBeenCalledOnce();
    expect(t.hellos).toHaveLength(0);
    expect(t.host.requestManualPrompt).not.toHaveBeenCalled();
    await act(async () => loaded());
    expect(t.host.requestManualPrompt).toHaveBeenCalledOnce();
    expect(versions).not.toHaveBeenCalled();
    expect(t.requests.map(({ method, path }) => [method, path])).toEqual([
      ['GET', `${API}/destination`],
    ]);
  }
);

const fakeVerificationClock = () => {
  vi.useFakeTimers();
  // Native AbortSignal timeouts do not use Vitest's fake clock.
  return vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(new DOMException('Timed out', 'TimeoutError')), ms);
    return deadline.signal;
  });
};

it.each(['Matrix-only', 'hybrid'] as const)(
  'waits for slow Matrix verification both before and after consent (%s)',
  async (route) => {
    const hybrid = route === 'hybrid';
    const t = rig(hybrid ? hostnameConfig : undefined);
    const stalledBody = vi.fn(
      (signal: AbortSignal | null | undefined) =>
        new Response(
          new ReadableStream({
            start(controller) {
              signal?.addEventListener('abort', () => controller.error(signal.reason), {
                once: true,
              });
            },
          })
        )
    );
    if (hybrid) {
      publish(t.mx, publishedOrigin);
      directRequests(t.mx, { current: 'bound' }, publishedOrigin);
      const request = vi.mocked(fetch).getMockImplementation()!;
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === '/api/client-sessions/health') {
          await new Promise<void>((resolve) => setTimeout(resolve, 1_900));
          return Response.json({ status: 'ok', service: 'mindroom' });
        }
        if (path === `${API}/destination`) return stalledBody(init?.signal);
        return request(input, init);
      });
    }
    const start = await screen.findByRole('button', { name: 'Start' });
    const timeout = fakeVerificationClock();
    const hello = t.onHello.getMockImplementation()!;
    const http = t.onHttp.getMockImplementation()!;
    t.onHello.mockImplementation((...args) => {
      setTimeout(() => hello(...args), hybrid ? 14_500 : 13_000);
    });
    t.onHttp.mockImplementationOnce((...args) => {
      // On hybrid, the cold probe and direct attempt run before both Matrix stages.
      setTimeout(() => http(...args), hybrid ? 29_500 : 18_000);
    });
    try {
      fireEvent.click(start);
      await act(() => vi.advanceTimersByTimeAsync(hybrid ? 14_000 : 12_000));
      const directTimedOut = stalledBody.mock.lastCall?.[0]?.aborted;
      if (hybrid) expect(stalledBody).toHaveBeenCalledOnce();
      else expect(t.hellos.length).toBeGreaterThan(0);
      expect(t.host.setWatcherConfig).not.toHaveBeenCalled();
      expect(t.host.requestManualPrompt).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTimeAsync(hybrid ? 46_000 : 19_100));
      expect(t.requests.map(({ method, path }) => [method, path])).toEqual([
        ['GET', `${API}/destination`],
      ]);
      expect(t.host.requestManualPrompt).toHaveBeenCalledOnce();
      if (hybrid) expect(directTimedOut).toBe(true);

      t.onHttp.mockImplementationOnce((...args) => {
        setTimeout(() => http(...args), 18_000);
      });
      act(t.consent);
      act(t.speech);
      await act(() => vi.advanceTimersByTimeAsync(12_100));
      expect(t.requests.map(({ method, path }) => [method, path])).toEqual([
        ['GET', `${API}/destination`],
        ['GET', `${API}/destination`],
      ]);
      await act(() => vi.advanceTimersByTimeAsync(6_000));
      expect(t.requests.slice(2).map(({ method, path }) => [method, path])).toEqual([
        ['POST', startPath],
        ['POST', `${API}/calls/meeting-1/speech`],
      ]);
      expect(t.host.stop).not.toHaveBeenCalled();
      if (hybrid) expect(stalledBody).toHaveBeenCalledOnce();
    } finally {
      timeout.mockRestore();
    }
  }
);

it('stops without admitting a call when the pinned Matrix read does not answer', async () => {
  const t = rig();
  await t.start();
  const timeout = fakeVerificationClock();
  t.onHttp.mockImplementationOnce(() => undefined);
  try {
    act(t.consent);
    act(t.speech);
    await act(() => vi.advanceTimersByTimeAsync(29_900));
    expect(t.host.stop).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(t.host.stop).toHaveBeenCalledExactlyOnceWith('native-1');
    expect(t.requests.map(({ method, path }) => [method, path])).toEqual([
      ['GET', `${API}/destination`],
      ['GET', `${API}/destination`],
    ]);
  } finally {
    timeout.mockRestore();
  }
});

const directRequests = (
  mx: MatrixClient,
  binding: { current: 'bound' | 'unbound' | 'unavailable' },
  origin = configuredOrigin
) => {
  vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ access_token: 'openid-ticket' });
  const requests: string[] = [];
  const versions = vi.fn(() =>
    binding.current === 'unavailable'
      ? new Response(null, { status: 503 })
      : Response.json({
          versions: [],
          unstable_features: { 'io.mindroom.openid_audience': binding.current === 'bound' },
        })
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/versions')) return versions();
      requests.push(url.href);
      if (url.origin !== origin) throw new Error(`Unexpected origin: ${url.origin}`);
      if (url.pathname === '/api/client-sessions')
        return Response.json({ session_token: 'session', expires_at: Date.now() / 1000 + 3600 });
      if (url.pathname === `${API}/destination`)
        return Response.json({
          id: url.searchParams.get('roomId'),
          label: 'Project',
          isPersonalAssistant: false,
        });
      if (url.pathname === startPath)
        return Response.json({
          call: { id: 'meeting-1', roomId, source: 'external', endedAt: null },
        });
      if (url.pathname === `${API}/calls/meeting-1/speech`) return Response.json({ line: null });
      throw new Error(`Unexpected path: ${url.pathname}`);
    })
  );
  return { requests, versions };
};

it('accepts a slow HTTPS destination when no Matrix peer answers', async () => {
  const t = rig(hostnameConfig);
  publish(t.mx, publishedOrigin);
  const { requests } = directRequests(t.mx, { current: 'bound' }, publishedOrigin);
  const request = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === '/api/client-sessions/health')
      return Response.json({ status: 'ok', service: 'mindroom' });
    if (path === `${API}/destination`)
      await new Promise<void>((resolve) => setTimeout(resolve, 9_000));
    return request(input, init);
  });
  t.onHello.mockImplementation(() => undefined);
  const start = await screen.findByRole('button', { name: 'Start' });
  const timeout = fakeVerificationClock();
  try {
    fireEvent.click(start);
    await act(() => vi.advanceTimersByTimeAsync(8_500));
    expect(t.host.setWatcherConfig).not.toHaveBeenCalled();
    expect(t.host.requestManualPrompt).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(t.host.requestManualPrompt).toHaveBeenCalledOnce();
    expect(t.hellos).toHaveLength(0);
    expect(t.requests).toHaveLength(0);
    expect(requests.map((url) => new URL(url).pathname)).toEqual([
      '/api/client-sessions',
      `${API}/destination`,
    ]);
  } finally {
    timeout.mockRestore();
  }
});

it.each([
  ['manual', 'bound'],
  ['manual', 'unavailable'],
  ['chooser', 'bound'],
  ['watcher', 'bound'],
] as const)(
  'refuses the competing room origin in %s preflight when binding is %s',
  async (entry, binding) => {
    const t = rig(guardedConfig, entry === 'watcher' || (entry === 'chooser' && 'chooser'));
    publish(t.mx, publishedOrigin);
    const { requests, versions } = directRequests(t.mx, { current: binding });
    const action = await screen.findByRole('button', {
      name: entry === 'chooser' ? 'Choose' : 'Start',
    });
    if (entry !== 'watcher') fireEvent.click(action);
    await waitFor(() => {
      if (entry === 'watcher')
        expect(
          versions.mock.calls.length || t.host.setWatcherConfig.mock.calls.length
        ).toBeTruthy();
      else
        expect(
          screen.queryByText('destinationsUnavailable') ||
            t.host.requestManualPrompt.mock.calls.length
        ).toBeTruthy();
    });
    expect(requests).toEqual([]);
    expect(t.requests).toEqual([]);
    expect(t.host.setWatcherConfig).not.toHaveBeenCalled();
    expect(t.host.requestManualPrompt).not.toHaveBeenCalled();
  }
);

it.each(['consent', 'speech'] as const)(
  'rejects a newly competing publication before %s dispatch',
  async (phase) => {
    const t = rig(guardedConfig);
    publish(t.mx, configuredOrigin);
    const { requests, versions } = directRequests(t.mx, { current: 'bound' });
    await t.start();
    if (phase === 'speech') {
      act(t.consent);
      await waitFor(() =>
        expect(requests.some((url) => new URL(url).pathname === startPath)).toBe(true)
      );
    }
    const before = [...requests];
    publish(t.mx, publishedOrigin);
    act(phase === 'consent' ? t.consent : t.speech);
    await waitFor(() => expect(t.host.stop).toHaveBeenCalledWith('native-1'));
    expect(requests).toEqual(before);
    expect(t.requests).toEqual([]);
    expect(versions).not.toHaveBeenCalled();
  }
);

it.each([
  ['the configured origin', configuredOrigin, 'bound'],
  ['an untrusted origin', 'https://untrusted.example.org', 'unavailable'],
  ['a competing origin without bound tokens', publishedOrigin, 'unbound'],
] as const)('keeps capture on the guarded deployment with %s', async (_name, origin, binding) => {
  const t = rig(guardedConfig);
  publish(t.mx, origin);
  const { requests, versions } = directRequests(t.mx, { current: binding });
  await t.start();
  act(t.consent);
  await waitFor(() =>
    expect(requests.some((url) => new URL(url).pathname === startPath)).toBe(true)
  );
  act(t.speech);
  await waitFor(() =>
    expect(new URL(requests.at(-1)!).pathname).toBe(`${API}/calls/meeting-1/speech`)
  );
  expect(requests.every((url) => new URL(url).origin === configuredOrigin)).toBe(true);
  if (origin !== publishedOrigin) expect(versions).not.toHaveBeenCalled();
});

it('rejects held consent when the competing origin can now win room routing', async () => {
  const t = rig(guardedConfig);
  publish(t.mx, publishedOrigin);
  const binding = { current: 'unbound' } as { current: 'unbound' | 'bound' };
  const { requests } = directRequests(t.mx, binding);
  await t.start();
  const before = [...requests];
  binding.current = 'bound';
  act(t.consent);
  await waitFor(() => expect(t.host.stop).toHaveBeenCalledWith('native-1'));
  expect(requests).toEqual(before);
});

it.each(['stable', 'changed', 'allowlist only'] as const)(
  'uses the trusted published direct room, never the bare configured deployment (%s)',
  async (policy) => {
    const t = rig(
      policy === 'allowlist only'
        ? { mindroom: { computers: { trustedApiUrls: [publishedOrigin] } } }
        : hostnameConfig
    );
    const room = t.mx.getRoom(roomId)!;
    const advertised = new MatrixEvent({
      type: 'io.mindroom.server',
      room_id: roomId,
      sender: agent,
      state_key: agent,
      content: { api_origin: publishedOrigin },
    });
    Object.assign(room.currentState, {
      getStateEvents: (type: string) => (type === 'io.mindroom.server' ? [advertised] : []),
    });
    vi.spyOn(t.mx.http, 'authedRequest').mockResolvedValue({ access_token: 'bound-ticket' });
    const reads: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL | string) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/versions'))
          return Response.json({
            versions: [],
            unstable_features: { 'io.mindroom.openid_audience': true },
          });
        if (url.origin !== publishedOrigin) throw new Error(`Unexpected origin: ${url.origin}`);
        if (url.pathname === '/api/client-sessions/health')
          return Response.json({ status: 'ok', service: 'mindroom' });
        reads.push(url.pathname);
        if (url.pathname === '/api/client-sessions')
          return Response.json({
            session_token: 'room-token',
            expires_at: Date.now() / 1000 + 3600,
          });
        if (url.pathname === startPath)
          return Response.json({
            call: { id: 'meeting-1', roomId, source: 'external', endedAt: null },
          });
        if (url.pathname === `${API}/calls/meeting-1/speech`) return Response.json({ line: null });
        if (url.pathname === `${API}/calls/meeting-1/leave`) return Response.json({});
        return Response.json({
          id: url.searchParams.get('roomId'),
          label: 'Project',
          isPersonalAssistant: false,
        });
      })
    );
    await t.start();
    expect(t.hellos).toHaveLength(0);
    expect(reads).toEqual(['/api/client-sessions', `${API}/destination`]);
    if (policy === 'changed') {
      // A newly authorized deployment is not a replacement for the room pin.
      t.app.rerender(t.tree({ ...hostnameConfig, homeserverList: [t.session.baseUrl] }));
      act(t.consent);
      await waitFor(() => expect(t.host.stop).toHaveBeenCalledWith('native-1'));
      expect(reads).toHaveLength(2);
    } else {
      act(t.consent);
      await waitFor(() => expect(reads).toHaveLength(4));
      act(t.speech);
      await waitFor(() => expect(reads).toHaveLength(5));
      act(t.stop);
      await waitFor(() => expect(reads).toHaveLength(6));
      expect(reads.slice(2)).toEqual([
        `${API}/destination`,
        startPath,
        `${API}/calls/meeting-1/speech`,
        `${API}/calls/meeting-1/leave`,
      ]);
    }
    expect(t.requests).toHaveLength(0);
  }
);

it('does not treat a bare configured origin as a manual route without a room agent', async () => {
  const t = rig(hostnameConfig);
  t.members.delete(agent);
  fireEvent.click(await screen.findByRole('button', { name: 'Start' }));
  await screen.findByText('destinationsUnavailable');
  expect(t.host.requestManualPrompt).not.toHaveBeenCalled();
  expect(t.requests).toHaveLength(0);
  expect(t.hellos).toHaveLength(0);
  expect(vi.mocked(fetch).mock.calls.every(([input]) => String(input).endsWith('/versions'))).toBe(
    true
  );
});

it.each(['leave', 'encrypt', 'remove', 'reset'] as const)(
  'reactively disarms the only automatic destination on %s',
  async (change) => {
    const t = rig(guardedConfig, true);
    const { requests } = directRequests(t.mx, { current: 'unbound' });
    const room = t.mx.getRoom(roomId)!;
    const state = new RoomState(roomId);
    const timeline = {} as ReturnType<typeof room.getUnfilteredTimelineSet>;
    Object.assign(room, { getUnfilteredTimelineSet: () => timeline });
    await waitFor(() =>
      expect(t.host.setWatcherConfig).toHaveBeenLastCalledWith(
        expect.objectContaining({ enabled: true })
      )
    );
    const before = requests.length;
    const removed = t.mx.listenerCount(ClientEvent.DeleteRoom);
    await act(async () => {
      t.mx.emit(
        RoomEvent.MyMembership,
        new Room(otherRoomId, t.mx, t.mx.getSafeUserId()),
        'leave',
        'join'
      );
      t.mx.emit(
        RoomStateEvent.Events,
        new MatrixEvent({ type: 'm.room.name', room_id: roomId }),
        state,
        null
      );
    });
    expect(t.host.setWatcherConfig).toHaveBeenCalledOnce();
    expect(requests).toHaveLength(before);
    act(() => {
      if (change === 'leave') {
        vi.spyOn(room, 'getMyMembership').mockReturnValue('leave');
        t.mx.emit(RoomEvent.MyMembership, room, 'leave', 'join');
      } else if (change === 'encrypt') {
        vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
        t.mx.emit(
          RoomStateEvent.Events,
          new MatrixEvent({ type: 'm.room.encryption', room_id: roomId, state_key: '' }),
          state,
          null
        );
      } else if (change === 'reset') {
        t.mx.emit(RoomEvent.TimelineReset, room, timeline, true);
        vi.spyOn(room, 'getMyMembership').mockReturnValue('leave');
      } else {
        vi.mocked(t.mx.getRoom).mockReturnValue(null);
        t.mx.emit(ClientEvent.DeleteRoom, roomId);
      }
    });
    await waitFor(() =>
      expect(t.host.setWatcherConfig).toHaveBeenLastCalledWith({
        enabled: false,
        destinations: [],
        defaultDestinationId: null,
      })
    );
    expect(requests).toHaveLength(before);
    t.app.unmount();
    expect(t.mx.listenerCount(ClientEvent.DeleteRoom)).toBe(removed - 1);
  }
);

it('keeps a verified automatic destination when a different offered room is removed', async () => {
  const t = rig(guardedConfig, 'multiple');
  directRequests(t.mx, { current: 'unbound' });
  const other = t.mx.getRoom(otherRoomId);
  await waitFor(() =>
    expect(t.host.setWatcherConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        destinations: expect.arrayContaining([
          expect.objectContaining({ id: roomId }),
          expect.objectContaining({ id: otherRoomId }),
        ]),
      })
    )
  );
  act(() => {
    vi.mocked(t.mx.getRoom).mockImplementation((id) => (id === otherRoomId ? other : null));
    t.mx.emit(ClientEvent.DeleteRoom, roomId);
  });
  await waitFor(() =>
    expect(t.host.setWatcherConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        destinations: [{ id: otherRoomId, label: 'Project', personal: false }],
      })
    )
  );
  expect(t.host.setWatcherConfig.mock.calls.map(([config]) => config.enabled)).toEqual([
    true,
    true,
  ]);
  expect(t.host.stop).not.toHaveBeenCalled();
});

it('does not arm an opted-in watcher on an independent room route', async () => {
  const t = rig(hostnameConfig, true);
  await screen.findByRole('button', { name: 'Start' });
  expect(t.requests).toHaveLength(0);
  expect(t.hellos).toHaveLength(0);
  expect(t.host.setWatcherConfig).not.toHaveBeenCalled();
  act(t.consent);
  await waitFor(() => expect(t.host.stop).toHaveBeenCalledWith('native-1', true));
  expect(t.requests).toHaveLength(0);
});

it.each(['room arrival', 'initial sync'] as const)(
  'arms the saved Matrix-only destination after %s and disarms when its routing agent leaves',
  async (wake) => {
    const t = rig(undefined, false, <LocalStatus />, true);
    const room = t.matrixRoom;
    const preference = getMeetingDetectionAtom(t.sessionId);
    const saved = { enabled: true, roomId };
    await waitFor(() => expect(screen.getByTestId('local-status').textContent).toBe('roomMissing'));
    expect(t.requests).toEqual([]);
    expect(t.store.get(preference)).toEqual(saved);
    act(() => {
      vi.mocked(t.mx.getRoom).mockReturnValue(room);
      if (wake === 'room arrival') t.mx.emit(ClientEvent.Room, room);
      else t.mx.emit(ClientEvent.Sync, SyncState.Prepared, null);
    });
    await waitFor(() => expect(screen.getByTestId('local-status').textContent).toBe('ready'));
    expect(t.requests.map((request) => request.path)).toEqual([`${API}/destination`]);
    expect(t.host.setWatcherConfig.mock.lastCall?.[0]).toMatchObject({
      enabled: true,
      destinations: [{ id: roomId, personal: false }],
      defaultDestinationId: null,
    });
    expect(t.host.requestManualPrompt).not.toHaveBeenCalled();
    act(() => {
      t.members.delete(agent);
      t.mx.emit(
        RoomMemberEvent.Membership,
        new MatrixEvent({}),
        new RoomMember(roomId, agent),
        'join'
      );
    });
    await waitFor(() => expect(t.host.setWatcherConfig.mock.lastCall?.[0].enabled).toBe(false));
    expect(t.host.subscribe).toHaveBeenCalledOnce();
  }
);

it('releases the old local offer before observing the next account, without roaming the choice', async () => {
  const t = rig(undefined, false, <LocalStatus />);
  const preference = getMeetingDetectionAtom(t.sessionId);
  act(() => t.store.set(preference, { enabled: true, roomId }));
  await waitFor(() => expect(screen.getByTestId('local-status').textContent).toBe('ready'));
  const nextSession = { ...t.session, userId: '@bob:example.org' };
  putSession(nextSession);
  const next = createClient(nextSession);
  let released!: () => void;
  t.host.setWatcherConfig.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        released = () => resolve(status());
      })
  );
  t.app.rerender(
    <ClientConfigProvider value={{}}>
      <MatrixClientProvider value={next}>
        <Provider store={t.store}>
          <MeetingCaptureOwner />
          <LocalStatus />
        </Provider>
      </MatrixClientProvider>
    </ClientConfigProvider>
  );
  expect(t.host.setWatcherConfig.mock.lastCall?.[0].enabled).toBe(false);
  expect(t.host.subscribe).toHaveBeenCalledOnce();
  await act(async () => released());
  await waitFor(() => expect(screen.getByTestId('local-status').textContent).toBe('off'));
  expect(t.host.subscribe).toHaveBeenCalledTimes(2);
  expect(t.store.get(preference)).toEqual({ enabled: true, roomId });
});

it.each(['publication', 'deployment'] as const)(
  'rechecks an armed SDK offer after %s changes without replacing the owner',
  async (change) => {
    const t = rig(guardedConfig, true);
    directRequests(t.mx, { current: 'bound' });
    await waitFor(() => expect(t.host.setWatcherConfig.mock.lastCall?.[0].enabled).toBe(true));
    if (change === 'deployment') t.app.rerender(t.tree({}));
    else {
      act(() => {
        publish(t.mx, publishedOrigin);
        const event = t.mx.getRoom(roomId)!.currentState.getStateEvents('io.mindroom.server')[0]!;
        t.mx.emit(RoomStateEvent.Events, event, new RoomState(roomId), null);
      });
    }
    await waitFor(() => expect(t.host.setWatcherConfig.mock.lastCall?.[0].enabled).toBe(false));
    expect(t.host.subscribe).toHaveBeenCalledOnce();
    expect(t.host.stop).not.toHaveBeenCalled();
  }
);

it.each(['leave', 'encrypt'] as const)(
  'stops an idle capture immediately on room %s',
  async (change) => {
    const t = rig();
    await t.start();
    act(t.consent);
    await waitFor(() => expect(t.requests).toHaveLength(3));

    const room = t.mx.getRoom(roomId)!;
    const state = new RoomState(roomId);
    if (change === 'leave') vi.spyOn(room, 'getMyMembership').mockReturnValue('leave');
    else vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    await act(async () => {
      t.mx.emit(ClientEvent.DeleteRoom, otherRoomId);
      t.mx.emit(
        RoomStateEvent.Events,
        new MatrixEvent({ type: 'm.room.name', room_id: roomId }),
        state,
        null
      );
    });
    expect(t.host.stop).not.toHaveBeenCalled();

    await act(async () => {
      if (change === 'leave') t.mx.emit(RoomEvent.MyMembership, room, 'leave', 'join');
      else
        t.mx.emit(
          RoomStateEvent.Events,
          new MatrixEvent({ type: 'm.room.encryption', room_id: roomId, state_key: '' }),
          state,
          null
        );
    });
    expect(t.host.stop).toHaveBeenCalledExactlyOnceWith('native-1');
    expect(screen.getByText('destinationChanged')).toBeTruthy();
    expect(t.requests).toHaveLength(3); // No speech, heartbeat or leave needed to detect the change.
  }
);

it('does not send speech or leave after room policy changes mid-recording', async () => {
  const t = rig(hostnameConfig);
  await t.start();
  act(t.consent);
  await waitFor(() => expect(t.requests).toHaveLength(3));
  t.app.rerender(
    t.tree({ ...hostnameConfig, mindroom: { computers: { apiUrl: 'https://new.example.org' } } })
  );
  act(() =>
    t.emit({
      type: 'audio-stretch',
      sessionId: 'native-1',
      source: 'self',
      startedAtMs: t.startedAtMs,
      durationMs: 1,
      wav: new Uint8Array(76),
    })
  );
  await waitFor(() => expect(t.host.stop).toHaveBeenCalledWith('native-1'));
  expect(t.requests).toHaveLength(3);
  expect(t.host.notifySaved).not.toHaveBeenCalled();
});

it('keeps an explicit deployment on its guarded direct path', async () => {
  const origin = 'https://deployment.example.org';
  const t = rig({
    homeserverList: ['https://example.org'],
    mindroom: { computers: { apiUrl: origin } },
  });
  t.members.delete(agent);
  vi.spyOn(t.mx.http, 'authedRequest').mockResolvedValue({ access_token: 'openid-ticket' });
  const fetch = vi.fn(async (input: URL | string) => {
    const url = new URL(input);
    if (url.origin !== origin) throw new Error(`Unexpected origin: ${url.origin}`);
    if (url.pathname === '/api/client-sessions')
      return Response.json({
        session_token: 'client-session',
        expires_at: Date.now() / 1000 + 3600,
      });
    if (url.pathname === `${API}/destination`)
      return Response.json({ id: roomId, label: 'Project', isPersonalAssistant: true });
    if (url.pathname === startPath)
      return Response.json({
        call: { id: 'meeting-1', roomId, source: 'external', endedAt: null },
      });
    throw new Error(`Unexpected path: ${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetch);
  await t.start();
  expect(t.host.setWatcherConfig).toHaveBeenLastCalledWith({
    offerId: expect.any(String),
    enabled: false,
    destinations: [{ id: roomId, personal: true, label: 'Project' }],
    defaultDestinationId: roomId,
  });
  act(t.consent);
  await waitFor(() =>
    expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      '/api/client-sessions',
      `${API}/destination`,
      `${API}/destination`,
      startPath,
    ])
  );
  expect(t.hellos).toHaveLength(0);
});
