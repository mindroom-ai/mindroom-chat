// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import type {
  MeetingCaptureEvent,
  MeetingCaptureHost,
  MeetingCaptureStatus,
} from '../../lib/meetingCaptureTypes';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { putSession, SESSION_STORE_KEY } from '../../matrix/session/sessions';
import { encodeBase64 } from '../../matrix/matrixHttpEncoding';
import { P4_RESPONSE } from '../../matrix/matrixHttp.testFixtures';
import { agent, roomId, setup } from '../../matrix/matrixHttpTransport.testHarness';
import { afterEach, expect, it, vi } from 'vitest';
import MeetingCaptureOwner from './MeetingCaptureOwner';
import { useMeetingCapture } from './meetingCaptureState';

const navigation = vi.hoisted(() => ({ room: '' }));
vi.mock('../../navigation/useSelectedRoom', () => ({ useSelectedRoom: () => navigation.room }));
vi.mock('../../navigation/useRoomNavigate', () => ({ useRoomNavigate: () => ({}) }));
vi.mock('../window/callWindowState', () => ({ useCallViewFloats: () => false }));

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
});

function Start() {
  const { controller, state } = useMeetingCapture();
  return controller && state?.status?.supported ? (
    <button type="button" onClick={() => void controller.start(roomId)}>
      Start
    </button>
  ) : null;
}

function rig(config?: ClientConfig) {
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
  vi.spyOn(mx, 'getRoom').mockImplementation((id) => (id === roomId ? matrixRoom : null));
  vi.spyOn(mx, 'getDeviceId').mockReturnValue('chat-device');
  const session = {
    baseUrl: mx.getHomeserverUrl(),
    userId: mx.getSafeUserId(),
    deviceId: 'chat-device',
    accessToken: 'matrix-token',
  };
  putSession(session);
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
    setWatcherConfig: vi.fn(async () => status()),
    requestManualPrompt: vi.fn(async () => undefined),
    stop: vi.fn(async (sessionId: string) =>
      emit({ type: 'session-ended', sessionId, reason: 'user-stop' })
    ),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    openPermissionSettings: vi.fn(async () => undefined),
    notifySaved: vi.fn(async () => undefined),
  } satisfies MeetingCaptureHost;
  vi.stubGlobal('mindroomDesktop', { meetingCapture: host });
  t.onHttp.mockImplementation((request) => {
    const body =
      request.path === `${API}/destination`
        ? { id: roomId, label: 'Project', isPersonalAssistant: false }
        : request.path === startPath
          ? { call: { id: 'meeting-1', roomId, source: 'external', endedAt: null } }
          : { line: null };
    t.reply(request, {
      ...P4_RESPONSE,
      body_b64: encodeBase64(new TextEncoder().encode(JSON.stringify(body))),
    });
  });
  const tree = (config: ClientConfig = {}) => (
    <ClientConfigProvider value={config}>
      <MatrixClientProvider value={mx}>
        <MeetingCaptureOwner />
        <Start />
      </MatrixClientProvider>
    </ClientConfigProvider>
  );
  const app = render(tree(config));
  const start = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Start' }));
    await waitFor(() => expect(host.requestManualPrompt).toHaveBeenCalledOnce());
  };
  const startedAtMs = Date.now();
  const consent = () =>
    emit({
      type: 'session-started',
      session: {
        sessionId: 'native-1',
        destinationId: roomId,
        appName: 'Test',
        bundleId: 'test.app',
        pid: 1,
        startedAtMs,
        paused: false,
      },
    });
  return { ...t, app, tree, host, session, start, consent, emit, startedAtMs };
}

it('preflights stock manual capture on the room route and stays there on navigation and through leave', async () => {
  navigation.room = roomId;
  const t = rig();
  await t.start();
  expect(t.requests).toMatchObject([
    {
      method: 'GET',
      path: `${API}/destination`,
      query: new URLSearchParams({ roomId }).toString(),
    },
  ]);
  expect(t.host.setWatcherConfig).toHaveBeenLastCalledWith({
    enabled: false,
    destinations: [{ id: roomId, personal: false, label: 'Project' }],
    defaultDestinationId: null,
  });
  navigation.room = '!other:example.org';
  t.app.rerender(t.tree());
  const interval = vi.spyOn(globalThis, 'setInterval');
  try {
    act(t.consent);
    await waitFor(() => expect(t.requests).toHaveLength(3));
    const heartbeat = interval.mock.calls.find(([, delay]) => delay === 30_000)?.[0];
    if (typeof heartbeat !== 'function') throw new Error('Expected the external heartbeat');
    act(() => {
      heartbeat();
    });
    await waitFor(() => expect(t.requests).toHaveLength(4));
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
    await waitFor(() => expect(t.requests).toHaveLength(5));
    act(() => t.emit({ type: 'session-ended', sessionId: 'native-1', reason: 'user-stop' }));
    await waitFor(() => expect(t.requests).toHaveLength(6));
  } finally {
    interval.mockRestore();
  }
  expect(t.requests.slice(1).map(({ method, path }) => [method, path])).toEqual([
    ['GET', `${API}/destination`],
    ['POST', startPath],
    ['POST', startPath],
    ['POST', `${API}/calls/meeting-1/speech`],
    ['POST', `${API}/calls/meeting-1/leave`],
  ]);
  expect(t.hellos).toHaveLength(1);
  expect(t.host.subscribe).toHaveBeenCalledOnce();
});

it.each(['agent', 'account', 'deployment'] as const)(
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

it('keeps an explicit deployment on its guarded direct path', async () => {
  const origin = 'https://deployment.example.org';
  const t = rig({
    homeserverList: ['https://example.org'],
    mindroom: { computers: { apiUrl: origin } },
  });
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
