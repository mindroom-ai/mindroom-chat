// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  ClientEvent,
  ConnectionError,
  HTTPError,
  MatrixError,
  RoomStateEvent,
  SyncState,
  TokenRefreshError,
  TokenRefreshLogoutError,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { CryptoEvent } from 'matrix-js-sdk/lib/crypto-api';
import { DisconnectReason } from 'livekit-client';
import { MatrixRTCSessionEvent } from 'matrix-js-sdk/lib/matrixrtc';
import type {
  CopilotCaptureBridge,
  CopilotStop,
  DesktopBridge,
  DesktopResult,
} from '../lib/desktopBridge';
import type { LiveDesktopBridge, LiveEvent } from '../lib/liveDesktop';
import { untilAborted } from '../lib/mindroomRequestError';
import { RoomCall, type RoomCallOptions } from './RoomCall';
import { getLivekitServiceUrl, requestSfuGrant } from './rtcFocus';
import {
  rememberCallForResume,
  RESUME_WINDOW_MS,
  takeCallResume,
  withdrawOwnMemberships,
} from './callResume';
import { sendCallKey, sendScreenConsent } from './callKeyProvider';
import { defined } from '../../test/utils/defined';
import * as deepTrace from '../diagnostics/deepTrace';

/** What the fake LiveKit modules and the device lock record, shared with the module mocks. */
const fakes = vi.hoisted(() => ({
  rooms: [] as unknown[],
  workers: [] as Array<{ terminate: () => void }>,
  browserSupported: true,
  /** The next `connect` of a media room; resolves (connected) unless a test replaces it. */
  connect: undefined as undefined | ((room: unknown) => Promise<void>),
  /** Turning frame encryption on; resolves unless a test replaces it. */
  encryption: undefined as undefined | (() => Promise<void>),
  releases: [] as Array<() => void>,
  serviceUrl: 'https://rtc.calls.test',
  /** Every key set on a media key provider: index and media identity. */
  keys: [] as Array<{ keyIndex: number; identity: string; key: Uint8Array }>,
  nativeScreenShareAvailable: false,
  agentPublisher: {
    start: vi.fn<(options: { shareId: string }) => Promise<{ trackSid: string }>>(),
    ready: vi.fn(async (_options: { shareId: string; trackSid: string }) => undefined),
    heartbeat: vi.fn(async (_options: { shareId: string }) => undefined),
    stop: vi.fn(async (_options: { shareId: string }) => undefined),
    addListener:
      vi.fn<
        (
          fn: (event: { shareId: string; state: 'approved' | 'stopped' }) => void
        ) => Promise<{ remove: () => void }>
      >(),
  },
  nativeScreenListener: undefined as
    | ((event: {
        generation: number;
        state: 'broadcasting' | 'stopped';
        reason?: string;
        detail?: string;
      }) => void)
    | undefined,
  nativePlugin: {
    start: vi.fn(async () => ({ generation: 1 })),
    setKey: vi.fn(async () => undefined),
    updateAllowedParticipants: vi.fn(async () => undefined),
    heartbeat: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    addListener: vi.fn(
      async (
        _event: 'stateChange',
        cb: (event: {
          generation: number;
          state: 'broadcasting' | 'stopped';
          reason?: string;
          detail?: string;
        }) => void
      ) => {
        fakes.nativeScreenListener = cb;
        return { remove: vi.fn() };
      }
    ),
  },
}));

const appState = vi.hoisted(() => new EventTarget());
vi.mock('@capacitor/app', () => ({
  App: {
    addListener: async (_event: string, callback: (state: { isActive: boolean }) => void) => {
      const listener = (event: Event) =>
        callback((event as CustomEvent<{ isActive: boolean }>).detail);
      appState.addEventListener('change', listener);
      return {
        remove: () => {
          appState.removeEventListener('change', listener);
          return Promise.resolve();
        },
      };
    },
    getState: async () => ({ isActive: true }),
  },
}));

const setAppActive = (isActive: boolean) =>
  appState.dispatchEvent(new CustomEvent('change', { detail: { isActive } }));

const inputTrack = (id: string, readyState: MediaStreamTrackState = 'live') =>
  Object.assign(new EventTarget(), { id, readyState, muted: false });

/** LiveKit keeps the publication and swaps the media track inside it on restart. */
const inputPublication = (source: string, mediaStreamTrack = inputTrack(`${source}-default`)) => ({
  source,
  isMuted: false,
  async mute() {
    this.isMuted = true;
  },
  track: Object.assign(new EventEmitter(), { mediaStreamTrack }),
});

vi.mock('livekit-client', async (importOriginal) => {
  const { BaseKeyProvider } = await importOriginal<typeof import('livekit-client')>();
  const { EventEmitter: Emitter } = await import('node:events');
  class FakeMediaRoom extends Emitter {
    state = 'disconnected';

    canPlaybackAudio = true;

    remoteParticipants = new Map();

    private publications = new Map<string, ReturnType<typeof inputPublication>>();

    localParticipant = {
      isScreenShareEnabled: false,
      isSpeaking: false,
      isMicrophoneEnabled: false,
      getTrackPublication: vi.fn((source: string) => this.publications.get(source)),
      trackPublications: this.publications,
      setMicrophoneEnabled: vi.fn(async (on: boolean) => this.toggleInput('microphone', on)),
      setCameraEnabled: vi.fn(async (on: boolean) => this.toggleInput('camera', on)),
      setScreenShareEnabled: vi.fn(async (on: boolean) => {
        this.localParticipant.isScreenShareEnabled = on;
        if (on) {
          this.publications.set('screen_share', inputPublication('screen_share'));
        } else {
          this.publications.delete('screen_share');
        }
      }),
      setTrackSubscriptionPermissions: vi.fn(),
    };

    private toggleInput(source: string, on: boolean) {
      const publication =
        this.publications.get(source) ?? (on ? inputPublication(source) : undefined);
      if (publication) {
        publication.isMuted = !on;
        this.publications.set(source, publication);
      }
      return publication;
    }

    constructor(readonly options: unknown) {
      super();
      fakes.rooms.push(this);
    }

    setE2EEEnabled = vi.fn(async () => {
      await (fakes.encryption?.() ?? Promise.resolve());
    });

    connect = vi.fn(async () => {
      await (fakes.connect?.(this) ?? Promise.resolve());
      this.state = 'connected';
    });

    disconnect = vi.fn(async () => {
      this.state = 'disconnected';
    });

    dispose = vi.fn(async () => undefined);

    switchActiveDevice = vi.fn(async () => true);

    startAudio = vi.fn(async () => undefined);
  }
  return {
    BaseKeyProvider,
    DataPacket_Kind: { RELIABLE: 0, LOSSY: 1 },
    Encryption_Type: { GCM: 1, NONE: 0 },
    ConnectionState: {
      Connected: 'connected',
      Disconnected: 'disconnected',
      Reconnecting: 'reconnecting',
      SignalReconnecting: 'signalReconnecting',
    },
    DisconnectReason: {
      UNKNOWN_REASON: 0,
      CLIENT_INITIATED: 1,
      DUPLICATE_IDENTITY: 2,
      SERVER_SHUTDOWN: 3,
      PARTICIPANT_REMOVED: 4,
      ROOM_DELETED: 5,
      STATE_MISMATCH: 6,
      JOIN_FAILURE: 7,
      MIGRATION: 8,
      SIGNAL_CLOSE: 9,
      ROOM_CLOSED: 10,
      USER_UNAVAILABLE: 11,
      USER_REJECTED: 12,
      SIP_TRUNK_FAILURE: 13,
      CONNECTION_TIMEOUT: 14,
      MEDIA_FAILURE: 15,
      AGENT_ERROR: 16,
    },
    // Event names are only keys here; the fake room emits them by the same name.
    RoomEvent: new Proxy({}, { get: (_target, key) => key }),
    Track: {
      Kind: { Audio: 'audio', Video: 'video' },
      Source: {
        Camera: 'camera',
        Microphone: 'microphone',
        ScreenShare: 'screen_share',
        ScreenShareAudio: 'screen_share_audio',
        Unknown: 'unknown',
      },
    },
    TrackEvent: { Restarted: 'restarted' },
    Room: FakeMediaRoom,
    isBrowserSupported: () => fakes.browserSupported,
    isE2EESupported: () => true,
  };
});

vi.mock('livekit-client/e2ee-worker?worker', async () => {
  return {
    default: class {
      terminate = vi.fn();

      constructor() {
        fakes.workers.push(this);
      }
    },
  };
});

vi.mock('./callKeyProvider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./callKeyProvider')>()),
  MatrixRtcKeyProvider: class {
    keys: Array<{ keyIndex: number; identity: string; key: Uint8Array }> = [];

    setParticipantKey = async (key: Uint8Array, keyIndex: number, identity: string) => {
      const entry = { key, keyIndex, identity };
      this.keys.push(entry);
      fakes.keys.push(entry);
    };
  },
  sendScreenConsent: vi.fn(async () => undefined),
  sendCallKey: vi.fn(async () => undefined),
}));

vi.mock('./rtcFocus', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('./rtcFocus')>()),
    getLivekitServiceUrl: vi.fn(async () => fakes.serviceUrl),
    requestSfuGrant: vi.fn(async () => ({ url: 'wss://sfu.calls.test', jwt: 'jwt' })),
  };
});

vi.mock('./callResume', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('./callResume')>()),
    withdrawOwnMemberships: vi.fn(async () => undefined),
  };
});

vi.mock('./nativeScreenShare', () => ({
  isNativeScreenShareAvailable: () => fakes.nativeScreenShareAvailable,
  nativeAgentScreenShare: fakes.agentPublisher,
  nativeScreenShare: {
    start: (...args: unknown[]) => fakes.nativePlugin.start(...(args as [])),
    setKey: (...args: unknown[]) => fakes.nativePlugin.setKey(...(args as [])),
    updateAllowedParticipants: (...args: unknown[]) =>
      fakes.nativePlugin.updateAllowedParticipants(...(args as [])),
    heartbeat: (...args: unknown[]) => fakes.nativePlugin.heartbeat(...(args as [])),
    stop: (...args: unknown[]) => fakes.nativePlugin.stop(...(args as [])),
    addListener: (...args: unknown[]) =>
      fakes.nativePlugin.addListener(...(args as ['stateChange', never])),
  },
}));

const ME = '@me:calls.test';
const DEVICE = 'MYDEVICE';
const ROOM_ID = '!call:calls.test';

type FakeMembership = {
  userId: string;
  deviceId: string;
  transports: unknown[];
  isExpired: () => boolean;
  createdTs: () => number;
  applicationData?: Record<string, unknown>;
};

const membership = (
  userId: string,
  deviceId: string,
  createdTs = 1,
  applicationData?: Record<string, unknown>
): FakeMembership => ({
  userId,
  deviceId,
  transports: [{ type: 'livekit', livekit_service_url: fakes.serviceUrl }],
  isExpired: () => false,
  createdTs: () => createdTs,
  ...(applicationData ? { applicationData } : {}),
});

/** A MatrixRTC session of one room: its memberships, and whether this device joined it. */
class FakeSession extends EventEmitter {
  memberships: FakeMembership[] = [];

  joined = false;

  isJoined = () => this.joined;

  join = vi.fn((_identity: unknown, ..._rest: unknown[]) => {
    this.joined = true;
  });

  leave = vi.fn(async () => {
    this.joined = false;
    return true;
  });

  setMemberships(next: FakeMembership[]) {
    this.memberships = next;
    this.emit(MatrixRTCSessionEvent.MembershipsChanged, [], next);
  }
}

type FakeKeyProvider = {
  keys: Array<{ keyIndex: number; identity: string; key: Uint8Array }>;
};

type FakeMediaRoom = EventEmitter & {
  state: string;
  options: { encryption?: { keyProvider?: FakeKeyProvider; worker?: unknown } };
  connect: Mock;
  disconnect: Mock;
  dispose: Mock;
  setE2EEEnabled: Mock;
  remoteParticipants: Map<string, unknown>;
  localParticipant: {
    getTrackPublication: Mock;
    trackPublications: Map<string, unknown>;
    setMicrophoneEnabled: Mock;
    setCameraEnabled: Mock;
    setScreenShareEnabled: Mock;
    setTrackSubscriptionPermissions: Mock;
  };
  switchActiveDevice: Mock;
};

const mediaRooms = () => fakes.rooms as FakeMediaRoom[];

/** A promise and the functions that settle it, for steps a test holds open. */
const pending = <T = void>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/** Lets every queued promise step run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const setup = ({
  agentUserId,
  encrypted = false,
  grant,
  video,
  microphone,
  devices,
  notify,
  stateEvents,
}: {
  encrypted?: boolean;
  agentUserId?: string;
  grant?: RoomCallOptions['grant'];
  video?: boolean;
  microphone?: boolean;
  devices?: RoomCallOptions['devices'];
  notify?: RoomCallOptions['notify'];
  stateEvents?: Record<string, Record<string, unknown>>;
} = {}) => {
  const session = new FakeSession();
  const mx = {
    matrixRTC: { getRoomSession: () => session },
    getSafeUserId: () => ME,
    getUserId: () => ME,
    getDeviceId: () => DEVICE,
    getSyncState: () => 'SYNCING',
    on: vi.fn(),
    off: vi.fn(),
    sendStateEvent: vi.fn(async () => ({ event_id: '$state' })),
    getOpenIdToken: vi.fn(async () => ({
      access_token: 'openid',
      token_type: 'Bearer',
      matrix_server_name: 'calls.test',
      expires_in: 3600,
    })),
  } as unknown as MatrixClient;
  const room = {
    roomId: ROOM_ID,
    getVersion: () => '11',
    hasEncryptionStateEvent: () => encrypted,
    getJoinedMemberCount: () => 2,
    ...(stateEvents
      ? {
          currentState: {
            getStateEvents: (type: string, key?: string) => {
              if (type !== 'org.matrix.msc3401.call.member' || key === undefined) return null;
              const content = stateEvents[key];
              return content ? { getContent: () => content } : null;
            },
          },
        }
      : {}),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as Room;
  // The device lock `startCall` took before making the call.
  const releaseDeviceLock = vi.fn();
  fakes.releases.push(releaseDeviceLock);
  const call = new RoomCall({
    mx,
    room,
    releaseDeviceLock,
    grant,
    video,
    microphone,
    devices,
    notify,
    agentUserId,
  });
  return { call, session, mx, room };
};

beforeEach(() => {
  fakes.rooms.length = 0;
  fakes.workers.length = 0;
  fakes.releases.length = 0;
  fakes.browserSupported = true;
  fakes.connect = undefined;
  fakes.encryption = undefined;
  fakes.keys.length = 0;
  fakes.nativeScreenShareAvailable = false;
  fakes.nativeScreenListener = undefined;
  Object.values(fakes.nativePlugin).forEach((fn) => fn.mockClear());
  vi.mocked(getLivekitServiceUrl).mockClear();
  vi.mocked(requestSfuGrant).mockReset();
  vi.mocked(requestSfuGrant).mockResolvedValue({ url: 'wss://sfu.calls.test', jwt: 'jwt' });
  vi.mocked(withdrawOwnMemberships).mockClear();
  vi.mocked(sendCallKey).mockReset();
  vi.mocked(sendCallKey).mockResolvedValue(undefined);
});

const setVisibility = (state: DocumentVisibilityState) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
  document.dispatchEvent(new Event('visibilitychange'));
};

afterEach(() => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  document.body.innerHTML = '';
});

describe('RoomCall leave', () => {
  it('releases the encryption worker and the device lock when LiveKit fails to disconnect', async () => {
    const { call } = setup({ encrypted: true });
    await call.join();
    const media = defined(mediaRooms()[0], 'the LiveKit room');
    media.disconnect.mockRejectedValueOnce(new Error('leave message not sent'));

    await expect(call.leave()).resolves.toBeUndefined();

    expect(defined(fakes.workers[0], 'the encryption worker').terminate).toHaveBeenCalledTimes(1);
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
    expect(call.getState().phase).toBe('ended');
  });
});

describe('RoomCall join, left early', () => {
  it('stops in the wait for its leftover membership and asks for no grant', async () => {
    const { call, session } = setup();
    session.memberships = [membership(ME, DEVICE)];

    const joining = call.join();
    await settle();
    expect(withdrawOwnMemberships).toHaveBeenCalledTimes(1);
    const leaving = call.leave();
    session.setMemberships([]);
    await joining;
    await leaving;

    expect(requestSfuGrant).not.toHaveBeenCalled();
    expect(mediaRooms()).toHaveLength(0);
    expect(session.join).not.toHaveBeenCalled();
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
    expect(call.getState().phase).toBe('ended');
  });

  it('stops while the grant is on the way and opens no media connection', async () => {
    const { call, session } = setup();
    const grant = pending<{ url: string; jwt: string }>();
    vi.mocked(requestSfuGrant).mockReturnValueOnce(grant.promise);

    const joining = call.join();
    await settle();
    expect(requestSfuGrant).toHaveBeenCalledTimes(1);
    await call.leave();
    grant.resolve({ url: 'wss://sfu.calls.test', jwt: 'jwt' });
    await joining;

    expect(mediaRooms()).toHaveLength(0);
    expect(session.join).not.toHaveBeenCalled();
    expect(call.getState().phase).toBe('ended');
  });
});

describe('RoomCall join, call service', () => {
  it('refuses a call that runs on a backend a room member named, before asking for a token', async () => {
    const { call, session, mx } = setup();
    session.memberships = [
      {
        ...membership('@other:calls.test', 'OTHER'),
        transports: [{ type: 'livekit', livekit_service_url: 'https://rtc.attacker.test' }],
      },
    ];

    await call.join();

    expect(mx.getOpenIdToken).not.toHaveBeenCalled();
    expect(requestSfuGrant).not.toHaveBeenCalled();
    expect(session.join).not.toHaveBeenCalled();
    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'untrustedService' });
  });

  it("joins a running call on this deployment's backend", async () => {
    const { call, session } = setup();
    session.memberships = [membership('@other:calls.test', 'OTHER')];

    await call.join();

    expect(requestSfuGrant).toHaveBeenCalledWith(
      fakes.serviceUrl,
      expect.objectContaining({ roomId: ROOM_ID })
    );
    expect(call.getState().phase).toBe('connected');
  });
});

/** The one LiveKit room a join made. */
const onlyMediaRoom = () => {
  expect(mediaRooms()).toHaveLength(1);
  return defined(mediaRooms()[0], 'the LiveKit room');
};

describe('RoomCall join', () => {
  it('announces the membership once the call is granted, connects the media meanwhile, then opens the microphone', async () => {
    const connected = pending();
    fakes.connect = () => connected.promise;
    const { call, session } = setup();

    const joining = call.join();
    await vi.waitFor(() => expect(session.join).toHaveBeenCalledTimes(1));
    // The others hear of the call while the media still connects.
    const media = onlyMediaRoom();
    expect(media.connect).toHaveBeenCalledWith('wss://sfu.calls.test', 'jwt');
    expect(call.getState().phase).toBe('connecting');
    expect(media.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled();
    connected.resolve();
    await joining;

    expect(session.join).toHaveBeenCalledWith(
      { userId: ME, deviceId: DEVICE, memberId: `${ME}:${DEVICE}` },
      [{ type: 'livekit', livekit_service_url: fakes.serviceUrl, livekit_alias: ROOM_ID }],
      expect.objectContaining({ manageMediaKeys: false, callIntent: 'audio' })
    );
    expect(media.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true);
    expect(media.options.encryption).toBeUndefined();
    // The device lock stays held while the call runs.
    expect(fakes.releases[0]).not.toHaveBeenCalled();
    expect(call.getState().phase).toBe('connected');
    expect(call.getState().problem).toBeUndefined();
  });

  it('encrypts the media of an encrypted room and shares its keys over the session', async () => {
    const { call, session } = setup({ encrypted: true });

    await call.join();

    const media = onlyMediaRoom();
    expect(fakes.workers).toHaveLength(1);
    expect(media.options.encryption).toBeDefined();
    expect(media.setE2EEEnabled).toHaveBeenCalledWith(true);
    expect(session.join).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ manageMediaKeys: true })
    );
  });

  it('rings the other people for thirty seconds', async () => {
    const { call, session } = setup({ notify: 'ring' });

    await call.join();

    // The SDK would let an unanswered ring run for ninety seconds.
    expect(session.join).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ notificationType: 'ring', notificationLifetimeMs: 30_000 })
    );
  });

  it('fails for a browser without WebRTC, and lets the device lock go', async () => {
    fakes.browserSupported = false;
    const { call, session } = setup();

    await call.join();

    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'browser' });
    expect(session.join).not.toHaveBeenCalled();
    await settle();
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
  });

  it('fails when the deployment announces no backend, and lets the lock go', async () => {
    vi.mocked(getLivekitServiceUrl).mockResolvedValueOnce(undefined);
    const { call } = setup();

    await call.join();
    await settle();

    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'homeserver' });
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
  });

  it('fails when the backend refuses the grant, and opens no media connection', async () => {
    vi.mocked(requestSfuGrant).mockRejectedValueOnce(new Error('403'));
    const { call } = setup();

    await call.join();
    await settle();

    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'service' });
    expect(mediaRooms()).toHaveLength(0);
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
  });

  it('goes on without a microphone it cannot open and clears the warning after retrying it', async () => {
    fakes.connect = async (room) => {
      (room as FakeMediaRoom).localParticipant.setMicrophoneEnabled.mockRejectedValueOnce(
        new Error('NotAllowedError')
      );
    };
    const { call, mx } = setup();

    await call.join();

    expect(call.getState()).toMatchObject({
      phase: 'connected',
      problem: 'device',
      microphone: false,
    });
    rememberCallForResume(mx, { kind: 'room', call }, 1_000);
    expect(takeCallResume(mx, 1_500)).toMatchObject({ microphone: false });

    const media = onlyMediaRoom();
    // Staying muted does not resolve a failure to open the microphone.
    await call.setMicrophone(false);
    expect(call.getState().problem).toBe('device');

    const opened = pending<ReturnType<typeof inputPublication>>();
    media.localParticipant.setMicrophoneEnabled.mockReturnValueOnce(opened.promise);
    const retry = call.setMicrophone(true);
    expect(call.getState()).toMatchObject({ microphone: true, problem: 'device' });

    const publication = inputPublication('microphone', MIC_A);
    media.localParticipant.trackPublications.set('microphone', publication);
    opened.resolve(publication);
    await retry;
    expect(call.getState().problem).toBeUndefined();
  });

  it('keeps the warning until both the microphone and camera have recovered', async () => {
    const { call } = setup();
    await call.join();
    const { localParticipant } = onlyMediaRoom();
    await call.setMicrophone(false);
    localParticipant.setMicrophoneEnabled.mockRejectedValueOnce(new Error('NotReadableError'));
    localParticipant.setCameraEnabled.mockRejectedValueOnce(new Error('NotReadableError'));

    await call.setMicrophone(true);
    await call.setCamera(true);
    expect(call.getState()).toMatchObject({ microphone: false, camera: false, problem: 'device' });

    await call.setCamera(true);
    expect(call.getState()).toMatchObject({ camera: true, problem: 'device' });

    // LiveKit may finish waiting for a publication without getting one.
    localParticipant.setMicrophoneEnabled.mockResolvedValueOnce(undefined);
    await call.setMicrophone(true);
    expect(call.getState()).toMatchObject({ microphone: false, problem: 'device' });

    await call.setMicrophone(!call.getState().microphone);
    expect(call.getState().microphone).toBe(true);
    expect(call.getState().problem).toBeUndefined();
  });

  it('records a first microphone enable rejection even if a device pick settled first', async () => {
    const opening = pending();
    fakes.connect = async (room) => {
      (room as FakeMediaRoom).localParticipant.setMicrophoneEnabled.mockReturnValueOnce(
        opening.promise
      );
    };
    const { call } = setup();
    const joining = call.join();
    await settle();
    expect(onlyMediaRoom().localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true);
    await call.setDevice('audioinput', 'mic-b');

    opening.reject(new Error('NotReadableError'));
    await joining;
    expect(call.getState()).toMatchObject({ microphone: false, problem: 'device' });
  });

  it.each(['ended', 'OS-muted'] as const)(
    'keeps the mute action after enabling an existing %s microphone publication',
    async (condition) => {
      const { call } = setup({ microphone: false });
      await call.join();
      const { localParticipant } = onlyMediaRoom();
      const track = inputTrack('mic', condition === 'ended' ? 'ended' : 'live');
      track.muted = condition === 'OS-muted';
      const publication = inputPublication('microphone', track);
      localParticipant.trackPublications.set('microphone', publication);
      const displayed: boolean[] = [];
      const unsubscribe = call.subscribe(() => displayed.push(call.getState().microphone));

      // LiveKit unmute does not replace the native track if the publication is already unmuted.
      await call.setMicrophone(true);
      unsubscribe();
      expect(displayed).not.toContain(false);
      expect(call.getState()).toMatchObject({ microphone: true, problem: 'device' });

      await call.setMicrophone(!call.getState().microphone);
      expect(publication.isMuted).toBe(true);
      expect(call.getState().microphone).toBe(false);
    }
  );

  it('clears a camera capture warning when the same LiveKit track restarts', async () => {
    const { call } = setup();
    await call.join();
    const media = onlyMediaRoom();
    const publication = inputPublication('camera', inputTrack('ended', 'ended'));
    media.localParticipant.trackPublications.set('camera', publication);
    media.emit('LocalTrackPublished', publication);
    await call.setCamera(true);
    expect(call.getState().problem).toBe('device');

    publication.track.mediaStreamTrack = inputTrack('restarted');
    publication.track.emit('restarted');
    expect(call.getState().problem).toBeUndefined();
  });

  it('clears a capture failure on reconnect only if the microphone recovered', async () => {
    const { call } = setup({ microphone: false });
    await call.join();
    const media = onlyMediaRoom();
    media.localParticipant.setMicrophoneEnabled.mockRejectedValueOnce(
      new Error('NotReadableError')
    );
    await call.setMicrophone(true);

    media.emit('Reconnecting');
    media.emit('Reconnected');
    expect(call.getState()).toMatchObject({ phase: 'connected', problem: 'device' });
    media.emit('Reconnecting');
    media.localParticipant.trackPublications.set(
      'microphone',
      inputPublication('microphone', MIC_A)
    );
    media.emit('Reconnected');
    expect(call.getState()).toMatchObject({
      phase: 'connected',
      microphone: true,
      microphoneTrack: MIC_A,
      problem: undefined,
    });
    await call.setMicrophone(!call.getState().microphone);
    expect(media.localParticipant.setMicrophoneEnabled).toHaveBeenLastCalledWith(false);
    expect(call.getState()).toMatchObject({ microphone: false, microphoneTrack: undefined });
  });

  it.each(['live', 'OS-muted'] as const)(
    'mutes a late %s microphone publication after the user chose Off',
    async (condition) => {
      const { call } = setup({ microphone: false });
      await call.join();
      const media = onlyMediaRoom();
      media.localParticipant.setMicrophoneEnabled.mockRejectedValueOnce(
        new Error('NotReadableError')
      );
      await call.setMicrophone(true);
      await call.setMicrophone(false);

      const track = inputTrack('mic');
      track.muted = condition === 'OS-muted';
      const publication = inputPublication('microphone', track);
      media.emit('Reconnecting');
      media.localParticipant.trackPublications.set('microphone', publication);
      media.emit('Reconnected');
      await settle();
      expect(publication.isMuted).toBe(true);
      expect(call.getState()).toMatchObject({
        microphone: false,
        microphoneTrack: undefined,
        problem: condition === 'OS-muted' ? 'device' : undefined,
      });

      track.muted = false;
      track.dispatchEvent(new Event('unmute'));
      expect(publication.isMuted).toBe(true);
      await call.setMicrophone(!call.getState().microphone);
      expect(media.localParticipant.setMicrophoneEnabled).toHaveBeenLastCalledWith(true);
      expect(publication.isMuted).toBe(false);
      expect(call.getState()).toMatchObject({ microphone: true, problem: undefined });
    }
  );

  it('keeps the capture warning until a live native track emits unmute', async () => {
    const { call } = setup({ microphone: false });
    await call.join();
    const media = onlyMediaRoom();
    media.localParticipant.setMicrophoneEnabled.mockRejectedValueOnce(
      new Error('NotReadableError')
    );
    await call.setMicrophone(true);

    const track = inputTrack('os-muted');
    track.muted = true;
    const publication = inputPublication('microphone', track);
    media.localParticipant.trackPublications.set('microphone', publication);
    media.emit('LocalTrackPublished', publication);
    expect(call.getState()).toMatchObject({ microphone: true, problem: 'device' });

    track.muted = false;
    track.dispatchEvent(new Event('unmute'));
    expect(call.getState()).toMatchObject({ microphone: true, problem: undefined });
  });

  it('does not open the camera twice when the user turns it on during microphone setup', async () => {
    const opening = pending<ReturnType<typeof inputPublication>>();
    fakes.connect = async (room) => {
      (room as FakeMediaRoom).localParticipant.setMicrophoneEnabled.mockReturnValueOnce(
        opening.promise
      );
    };
    const { call } = setup();
    const joining = call.join();
    await settle();
    const { localParticipant } = onlyMediaRoom();
    expect(localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true);
    await call.setCamera(true);
    const publication = inputPublication('microphone', MIC_A);
    localParticipant.trackPublications.set('microphone', publication);
    opening.resolve(publication);
    await joining;
    expect(localParticipant.setCameraEnabled).toHaveBeenCalledTimes(1);
  });

  it('keeps a camera warning from join through mute and reconnect until the camera opens', async () => {
    fakes.connect = async (room) => {
      (room as FakeMediaRoom).localParticipant.setCameraEnabled.mockRejectedValueOnce(
        new Error('NotReadableError')
      );
    };
    const { call } = setup({ video: true });
    await call.join();
    expect(call.getState()).toMatchObject({ camera: false, problem: 'device' });

    await call.setCamera(false);
    expect(call.getState().problem).toBe('device');
    const media = onlyMediaRoom();
    media.emit('Reconnecting');
    expect(call.getState()).toMatchObject({ phase: 'reconnecting', problem: 'device' });
    media.emit('Reconnected');
    expect(call.getState()).toMatchObject({ phase: 'connected', problem: 'device' });

    await call.setCamera(true);
    expect(call.getState().camera).toBe(true);
    expect(call.getState().problem).toBeUndefined();
  });

  it('keeps a failed microphone pick visible while the previous microphone is live', async () => {
    const { call } = setup();
    await call.join();
    const media = onlyMediaRoom();
    const { switchActiveDevice } = media;
    expect(call.getState().microphoneTrack?.readyState).toBe('live');
    switchActiveDevice.mockResolvedValueOnce(false);
    await call.setDevice('audioinput', 'mic-b');
    expect(call.getState().problem).toBeUndefined();

    switchActiveDevice.mockRejectedValueOnce(new Error('NotReadableError'));
    await call.setDevice('audioinput', 'mic-b');
    media.emit('TrackUnmuted');
    expect(call.getState().problem).toBe('device');

    await call.setDevice('videoinput', 'camera-b');
    switchActiveDevice.mockResolvedValueOnce(false);
    await call.setDevice('audioinput', 'mic-b');
    expect(call.getState().problem).toBe('device');

    await call.setDevice('audioinput', 'mic-b');
    expect(call.getState().problem).toBeUndefined();
  });

  it('refreshes capture recovery after a device switch returns false', async () => {
    const { call } = setup({ microphone: false });
    await call.join();
    const { localParticipant, switchActiveDevice } = onlyMediaRoom();
    localParticipant.setMicrophoneEnabled.mockResolvedValueOnce(undefined);
    await call.setMicrophone(true);
    expect(call.getState().problem).toBe('device');

    switchActiveDevice.mockImplementationOnce(async () => {
      localParticipant.trackPublications.set('microphone', inputPublication('microphone'));
      return false;
    });
    await call.setDevice('audioinput', 'mic-b');
    expect(call.getState().problem).toBeUndefined();
  });

  it('keeps a camera capture warning when reselecting the camera while muted', async () => {
    const { call } = setup({ video: true });
    await call.join();
    const { localParticipant, switchActiveDevice } = onlyMediaRoom();
    await call.setCamera(false);
    localParticipant.setCameraEnabled.mockRejectedValueOnce(new Error('NotReadableError'));
    await call.setCamera(true);
    expect(call.getState()).toMatchObject({ camera: false, problem: 'device' });

    // A successful selection clears a selection failure, but not a capture failure.
    switchActiveDevice.mockRejectedValueOnce(new Error('Switch failed'));
    await call.setDevice('videoinput', 'camera-b');
    await call.setDevice('videoinput', 'camera-b');
    expect(call.getState()).toMatchObject({ camera: false, problem: 'device' });

    await call.setCamera(true);
    expect(call.getState().problem).toBeUndefined();
  });

  it('clears a failed speaker switch only after a successful speaker switch', async () => {
    const { call } = setup();
    await call.join();
    onlyMediaRoom().switchActiveDevice.mockRejectedValueOnce(new Error('Cannot set audio output'));
    await call.setDevice('audiooutput', 'speaker-b');
    expect(call.getState().problem).toBe('device');
    await call.setMicrophone(true);
    expect(call.getState().problem).toBe('device');
    await call.setDevice('audiooutput', 'speaker-a');
    expect(call.getState().problem).toBeUndefined();
  });

  it.each([
    ['audioinput', true],
    ['audioinput', false],
    ['audiooutput', true],
    ['audiooutput', false],
  ] as const)('uses the newer %s pick result (success: %s)', async (kind, newerSucceeds) => {
    const { call } = setup();
    await call.join();
    const { switchActiveDevice } = onlyMediaRoom();
    const older = pending<boolean>();
    switchActiveDevice.mockReturnValueOnce(older.promise);
    const first = call.setDevice(kind, 'device-a');
    if (!newerSucceeds) switchActiveDevice.mockRejectedValueOnce(new Error('Switch failed'));
    await call.setDevice(kind, 'device-b');

    if (newerSucceeds) older.reject(new Error('Stale switch failed'));
    else older.resolve(true);
    await first;
    expect(call.getState().problem).toBe(newerSucceeds ? undefined : 'device');
  });

  it('ignores a superseded mute failure but keeps the latest pick failure', async () => {
    const { call } = setup();
    await call.join();
    const { localParticipant, switchActiveDevice } = onlyMediaRoom();
    const muting = pending();
    const switching = pending<boolean>();
    localParticipant.setMicrophoneEnabled.mockReturnValueOnce(muting.promise);
    switchActiveDevice.mockReturnValueOnce(switching.promise);
    const mute = call.setMicrophone(false);
    const select = call.setDevice('audioinput', 'mic-b');
    await call.setMicrophone(true);

    muting.reject(new Error('Stale mute failed'));
    switching.reject(new Error('Switch failed'));
    await Promise.all([mute, select]);
    expect(call.getState()).toMatchObject({ microphone: true, problem: 'device' });
  });

  it('does not retry overlapping rejected mutes', async () => {
    const { call } = setup();
    await call.join();
    const { setMicrophoneEnabled } = onlyMediaRoom().localParticipant;
    const first = pending();
    const second = pending();
    const failure = new Error('Mute failed');
    setMicrophoneEnabled
      .mockClear()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      // Cap the rejections so a broken retry loop cannot hang the test run.
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(failure);
    const firstMute = call.setMicrophone(false);
    const secondMute = call.setMicrophone(false);
    first.reject(failure);
    second.reject(failure);
    await Promise.all([firstMute, secondMute]);

    expect(setMicrophoneEnabled).toHaveBeenCalledTimes(2);
  });

  it.each(['microphone', 'camera'] as const)(
    'shows the %s as on after a rejected mute but remembers the requested Off for reload',
    async (kind) => {
      const { call, mx } = setup({ video: true });
      await call.join();
      const { setMicrophoneEnabled, setCameraEnabled } = onlyMediaRoom().localParticipant;
      const mute = kind === 'microphone' ? setMicrophoneEnabled : setCameraEnabled;
      mute.mockRejectedValueOnce(new Error('Mute failed'));

      if (kind === 'microphone') await call.setMicrophone(false);
      else await call.setCamera(false);
      expect(call.getState()).toMatchObject({ microphone: true, camera: true, problem: undefined });

      rememberCallForResume(mx, { kind: 'room', call }, 1_000);
      expect(takeCallResume(mx, 1_500)).toMatchObject(
        kind === 'microphone'
          ? { microphone: false, camera: true }
          : { microphone: true, camera: false }
      );
    }
  );

  it.each([true, false])(
    'honors microphone Off when a superseded enable fails: %s',
    async (fails) => {
      const { call } = setup({ microphone: false });
      await call.join();
      const { localParticipant } = onlyMediaRoom();
      const opening = pending<ReturnType<typeof inputPublication>>();
      localParticipant.setMicrophoneEnabled.mockReturnValueOnce(opening.promise);
      const enable = call.setMicrophone(true);
      await call.setMicrophone(false);

      const publication = inputPublication('microphone', MIC_A);
      if (fails) {
        opening.reject(new Error('NotReadableError'));
      } else {
        localParticipant.trackPublications.set('microphone', publication);
        opening.resolve(publication);
      }
      await enable;
      if (!fails) expect(publication.isMuted).toBe(true);
      expect(call.getState().microphone).toBe(false);
      expect(call.getState().problem).toBe(fails ? 'device' : undefined);
    }
  );

  it('does not retry a rejected late mute when the OS unmutes the microphone', async () => {
    const { call } = setup({ microphone: false });
    await call.join();
    const { localParticipant } = onlyMediaRoom();
    const opening = pending();
    localParticipant.setMicrophoneEnabled.mockReturnValueOnce(opening.promise);
    const enable = call.setMicrophone(true);
    await call.setMicrophone(false);

    const track = inputTrack('os-muted');
    track.muted = true;
    const publication = inputPublication('microphone', track);
    const mute = vi.spyOn(publication, 'mute').mockRejectedValueOnce(new Error('Mute failed'));
    localParticipant.trackPublications.set('microphone', publication);
    opening.resolve();
    await enable;
    expect(call.getState().microphone).toBe(true);

    track.muted = false;
    track.dispatchEvent(new Event('unmute'));
    await settle();
    expect(mute).toHaveBeenCalledTimes(1);
    expect(call.getState().microphone).toBe(true);
  });

  it('records a superseded enable with no publication while the latest choice is On', async () => {
    const { call } = setup({ microphone: false });
    await call.join();
    const { localParticipant } = onlyMediaRoom();
    const first = pending<undefined>();
    const second = pending<ReturnType<typeof inputPublication>>();
    localParticipant.setMicrophoneEnabled
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const firstEnable = call.setMicrophone(true);
    const secondEnable = call.setMicrophone(true);
    first.resolve(undefined);
    await firstEnable;
    expect(call.getState().problem).toBe('device');

    const publication = inputPublication('microphone');
    localParticipant.trackPublications.set('microphone', publication);
    second.resolve(publication);
    await secondEnable;
    expect(call.getState()).toMatchObject({ microphone: true, problem: undefined });
  });

  it('does not update the call when a pending retry rejects after disconnect', async () => {
    const { call } = setup({ microphone: false });
    await call.join();
    const media = onlyMediaRoom();
    media.localParticipant.setMicrophoneEnabled.mockRejectedValueOnce(
      new Error('NotReadableError')
    );
    await call.setMicrophone(true);

    expect(call.getState().problem).toBe('device');
    const opened = pending<{ source: string }>();
    media.localParticipant.setMicrophoneEnabled.mockReturnValueOnce(opened.promise);
    const retry = call.setMicrophone(true);
    media.emit('Disconnected');
    const disconnected = call.getState();
    opened.reject(new Error('NotReadableError'));
    await retry;

    expect(disconnected).toMatchObject({ phase: 'failed', problem: 'connection' });
    expect(call.getState()).toBe(disconnected);
  });

  it('fails with the connection problem, and withdraws the membership, when the media drops while connecting', async () => {
    fakes.connect = async (room) => {
      (room as FakeMediaRoom).emit('Disconnected');
      throw new Error('Client initiated disconnect');
    };
    const { call, session } = setup();

    await call.join();
    await settle();

    // The connect that fails with it does not turn the problem into a refused service.
    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'connection' });
    expect(session.leave).toHaveBeenCalledTimes(1);
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
  });

  it('withdraws the membership when the media dropped although its connect went through', async () => {
    fakes.connect = async (room) => {
      (room as FakeMediaRoom).emit('Disconnected');
    };
    const { call, session } = setup();

    await call.join();

    expect(session.leave).toHaveBeenCalledTimes(1);
    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'connection' });
    expect(onlyMediaRoom().disconnect).toHaveBeenCalled();
  });

  it('fails with the service problem, and opens no media connection, when the membership cannot be made', async () => {
    const { call, session } = setup({ encrypted: true });
    session.join.mockImplementationOnce(() => {
      throw new Error('no such slot');
    });

    await expect(call.join()).resolves.toBeUndefined();
    await settle();

    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'service' });
    expect(mediaRooms()).toHaveLength(0);
    expect(fakes.workers).toHaveLength(0);
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
  });
});

describe('RoomCall join, left while connecting', () => {
  it('withdraws its membership when left during the connect', async () => {
    const connected = pending();
    fakes.connect = () => connected.promise;
    const { call, session } = setup();

    const joining = call.join();
    await settle();
    const leaving = call.leave();
    connected.reject(new Error('Client initiated disconnect'));
    await joining;
    await leaving;

    expect(onlyMediaRoom().disconnect).toHaveBeenCalled();
    expect(session.leave).toHaveBeenCalledTimes(1);
    expect(call.getState().phase).toBe('ended');
    expect(call.getState().problem).toBeUndefined();
  });

  it('does not connect after a leave while frame encryption was being set up', async () => {
    const encryptionOn = pending();
    fakes.encryption = () => encryptionOn.promise;
    const { call } = setup({ encrypted: true });

    const joining = call.join();
    await settle();
    await call.leave();
    encryptionOn.resolve();
    await joining;

    expect(onlyMediaRoom().connect).not.toHaveBeenCalled();
    expect(defined(fakes.workers[0], 'the encryption worker').terminate).toHaveBeenCalled();
    expect(call.getState().phase).toBe('ended');
  });
});

describe('RoomCall after joining', () => {
  it('fails with the connection problem when the media server drops this device', async () => {
    const { call, session } = setup();
    await call.join();

    onlyMediaRoom().emit('Disconnected');
    await settle();

    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'connection' });
    expect(session.leave).toHaveBeenCalledTimes(1);
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
  });

  it('fails with the connection problem when its membership cannot be kept', async () => {
    const { call, session } = setup();
    await call.join();

    session.emit(MatrixRTCSessionEvent.MembershipManagerError, new Error('state event refused'));
    await settle();

    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'connection' });
    expect(session.leave).toHaveBeenCalledTimes(1);
  });

  it('clears remote speaking and connected state when failing before teardown', async () => {
    const { call, session } = setup();
    await call.join();
    const media = onlyMediaRoom();
    const peerIdentity = '@peer:calls.test:PEERDEVICE';
    const remoteParticipant = {
      identity: peerIdentity,
      isSpeaking: true,
      isMicrophoneEnabled: true,
      audioTrackPublications: new Map(),
      getTrackPublication: () => undefined,
    };
    media.remoteParticipants.set(peerIdentity, remoteParticipant);
    session.setMemberships([membership(ME, DEVICE), membership('@peer:calls.test', 'PEERDEVICE')]);
    media.emit('ActiveSpeakersChanged', [remoteParticipant]);

    expect(call.getState().participants).toEqual([
      expect.objectContaining({ key: `${ME}:${DEVICE}`, connected: true, speaking: false }),
      expect.objectContaining({
        key: peerIdentity,
        connected: true,
        speaking: true,
        microphone: true,
      }),
    ]);

    media.disconnect.mockImplementationOnce(async () => {
      remoteParticipant.isSpeaking = false;
      media.remoteParticipants.clear();
      media.emit('ParticipantDisconnected', remoteParticipant);
      media.emit('ActiveSpeakersChanged', []);
      media.state = 'disconnected';
    });

    session.emit(MatrixRTCSessionEvent.MembershipManagerError, new Error('state event refused'));
    await settle();

    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'connection' });
    expect(call.getState().participants).toEqual([
      expect.objectContaining({ key: `${ME}:${DEVICE}`, connected: false, speaking: false }),
      expect.objectContaining({
        key: peerIdentity,
        connected: false,
        speaking: false,
        microphone: false,
      }),
    ]);
  });

  it('keeps a failed call failed when it is left, and lets go of everything once', async () => {
    const { call, session } = setup({ encrypted: true });
    await call.join();
    const media = onlyMediaRoom();

    media.emit('Disconnected');
    await call.leave();

    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'connection' });
    expect(media.disconnect).toHaveBeenCalledTimes(1);
    expect(session.leave).toHaveBeenCalledTimes(1);
    expect(defined(fakes.workers[0], 'the encryption worker').terminate).toHaveBeenCalledTimes(1);
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
  });

  it('ignores its own disconnect after a leave', async () => {
    const { call } = setup();
    await call.join();
    const media = onlyMediaRoom();
    // LiveKit sends its leave message first and only then reports the room disconnected.
    media.disconnect.mockImplementationOnce(async () => {
      await Promise.resolve();
      media.emit('Disconnected');
    });

    await call.leave();

    expect(call.getState().phase).toBe('ended');
    expect(call.getState().problem).toBeUndefined();
  });
});

const MIC_A = inputTrack('mic-a');
const MIC_B = inputTrack('mic-b');
const MIC_C = inputTrack('mic-c');

describe('RoomCall microphone track', () => {
  it('shows the microphone it publishes, none while muted, and tells its subscribers of each change', async () => {
    fakes.connect = async (room) => {
      (room as FakeMediaRoom).localParticipant.setMicrophoneEnabled.mockResolvedValueOnce(
        undefined
      );
    };
    const { call } = setup();
    await call.join();
    const media = onlyMediaRoom();
    const listener = vi.fn();
    call.subscribe(listener);
    expect(call.getState().microphoneTrack).toBeUndefined();

    const publication = inputPublication('microphone', MIC_A);
    media.localParticipant.trackPublications.set('microphone', publication);
    media.emit('LocalTrackPublished', publication);
    expect(call.getState().microphoneTrack).toBe(MIC_A);
    expect(listener).toHaveBeenCalled();

    publication.isMuted = true;
    media.emit('TrackMuted', publication);
    expect(call.getState().microphoneTrack).toBeUndefined();
    publication.isMuted = false;
    media.emit('TrackUnmuted', publication);
    expect(call.getState().microphoneTrack).toBe(MIC_A);

    // Another microphone: LiveKit keeps its track and swaps the media track inside it.
    publication.track.mediaStreamTrack = MIC_B;
    media.emit('ActiveDeviceChanged', 'audioinput', 'usb-mic');
    media.emit('ActiveDeviceChanged', 'videoinput', 'usb-camera');
    expect(call.getState()).toMatchObject({
      microphoneTrack: MIC_B,
      devices: { audioinput: 'usb-mic', videoinput: 'usb-camera' },
    });

    // The same microphone opened again (its track had ended) is a new media track too.
    publication.track.mediaStreamTrack = MIC_C;
    listener.mockClear();
    publication.track.emit('restarted');
    expect(call.getState().microphoneTrack).toBe(MIC_C);
    expect(listener).toHaveBeenCalled();

    media.localParticipant.trackPublications.delete('microphone');
    media.emit('LocalTrackUnpublished', publication);
    expect(call.getState().microphoneTrack).toBeUndefined();
    expect(publication.track.listenerCount('restarted')).toBe(0);
  });

  it('shows the new microphone once a switch this device asked for is done', async () => {
    const { call } = setup();
    await call.join();
    const media = onlyMediaRoom();
    const publication = inputPublication('microphone', MIC_A);
    media.localParticipant.trackPublications.set('microphone', publication);
    media.emit('LocalTrackPublished', publication);
    media.switchActiveDevice.mockImplementationOnce(async () => {
      publication.track.mediaStreamTrack = MIC_B;
      return true;
    });

    await call.setDevice('audioinput', 'usb-mic');

    expect(call.getState().microphoneTrack).toBe(MIC_B);
  });

  it.each(['restart', 'unpublish', 'leave'] as const)(
    'removes native mute and unmute listeners on %s',
    async (change) => {
      const { call } = setup();
      await call.join();
      const media = onlyMediaRoom();
      const track = inputTrack('original');
      const addListener = vi.spyOn(track, 'addEventListener');
      const removeListener = vi.spyOn(track, 'removeEventListener');
      const publication = inputPublication('microphone', track);
      media.localParticipant.trackPublications.set('microphone', publication);
      media.emit('LocalTrackPublished', publication);

      if (change === 'restart') {
        publication.track.mediaStreamTrack = inputTrack('restarted');
        publication.track.emit('restarted');
      } else if (change === 'unpublish') {
        media.localParticipant.trackPublications.delete('microphone');
        media.emit('LocalTrackUnpublished', publication);
      } else {
        await call.leave();
      }
      expect(addListener).toHaveBeenCalledWith('mute', expect.any(Function));
      expect(addListener).toHaveBeenCalledWith('unmute', expect.any(Function));
      expect(removeListener.mock.calls).toEqual(addListener.mock.calls);
    }
  );

  it('lets go of the microphone track when the call ends', async () => {
    const { call } = setup();
    await call.join();
    const media = onlyMediaRoom();
    const publication = inputPublication('microphone', MIC_A);
    media.localParticipant.trackPublications.set('microphone', publication);
    media.emit('LocalTrackPublished', publication);
    expect(publication.track.listenerCount('restarted')).toBe(1);

    await call.leave();

    expect(call.getState().microphoneTrack).toBeUndefined();
    expect(publication.track.listenerCount('restarted')).toBe(0);
  });

  it('exposes local and remote audioTrack on participants, with non-screen-share fallback', async () => {
    const { call, session } = setup();
    await call.join();
    const media = onlyMediaRoom();
    const localPub = inputPublication('microphone', MIC_A);
    media.localParticipant.trackPublications.set('microphone', localPub);
    media.emit('LocalTrackPublished', localPub);
    expect(call.getState().participants[0]?.audioTrack).toBe(MIC_A);

    localPub.isMuted = true;
    media.emit('TrackMuted', localPub);
    expect(call.getState().participants[0]?.audioTrack).toBeUndefined();

    // Remote microphone track, cleared while muted.
    const remoteMicTrack = inputTrack('remote-mic');
    const remoteMicPub = inputPublication('microphone', remoteMicTrack);
    const peer = {
      identity: OTHER_IDENTITY,
      isSpeaking: true,
      isMicrophoneEnabled: true,
      audioTrackPublications: new Map([['mic', remoteMicPub]]),
      getTrackPublication: (source: string) => (source === 'microphone' ? remoteMicPub : undefined),
    };
    media.remoteParticipants.set(OTHER_IDENTITY, peer);
    session.setMemberships([membership(ME, DEVICE), membership(OTHER, OTHER_DEVICE)]);
    expect(call.getState().participants[1]?.audioTrack).toBe(remoteMicTrack);

    remoteMicPub.isMuted = true;
    media.emit('TrackMuted', remoteMicPub);
    expect(call.getState().participants[1]?.audioTrack).toBeUndefined();

    // Agent publishing Track.Source.Unknown falls back to audioTrackPublications, skipping ScreenShareAudio.
    const screenAudioPub = inputPublication('screen_share_audio', inputTrack('screen-audio'));
    const agentAudioTrack = inputTrack('agent-voice');
    const agentAudioPub = inputPublication('unknown', agentAudioTrack);
    peer.getTrackPublication = () => undefined;
    peer.audioTrackPublications = new Map([
      ['screen', screenAudioPub],
      ['agent', agentAudioPub],
    ]);
    media.emit('TrackUnmuted', agentAudioPub);
    expect(call.getState().participants[1]?.audioTrack).toBe(agentAudioTrack);

    // ScreenShareAudio alone is excluded; missing audioTrackPublications is handled safely.
    peer.audioTrackPublications = new Map([['screen', screenAudioPub]]);
    media.emit('TrackMuted', agentAudioPub);
    expect(call.getState().participants[1]?.audioTrack).toBeUndefined();

    media.remoteParticipants.set(OTHER_IDENTITY, {
      identity: OTHER_IDENTITY,
      getTrackPublication: () => undefined,
    });
    media.emit('ActiveSpeakersChanged', []);
    expect(call.getState().participants[1]?.audioTrack).toBeUndefined();
  });
});

describe('RoomCall join, grant asked for ahead', () => {
  it('joins with the grant asked for while the call was prepared, without asking again', async () => {
    const early = pending<
      { serviceUrl: string; grant: { url: string; jwt: string } } | undefined
    >();
    const { call, session, mx } = setup({ grant: early.promise });

    const joining = call.join();
    await settle();
    // The join waits for that grant rather than asking for one of its own.
    expect(session.join).not.toHaveBeenCalled();
    early.resolve({
      serviceUrl: fakes.serviceUrl,
      grant: { url: 'wss://early.test', jwt: 'early' },
    });
    await joining;

    expect(mx.getOpenIdToken).not.toHaveBeenCalled();
    expect(requestSfuGrant).not.toHaveBeenCalled();
    expect(onlyMediaRoom().connect).toHaveBeenCalledWith('wss://early.test', 'early');
    expect(call.getState().phase).toBe('connected');
  });

  it('asks again when the early grant could not be had', async () => {
    const { call } = setup({ grant: Promise.resolve(undefined) });

    await call.join();

    expect(requestSfuGrant).toHaveBeenCalledTimes(1);
    expect(onlyMediaRoom().connect).toHaveBeenCalledWith('wss://sfu.calls.test', 'jwt');
  });

  it('asks again when the early grant is for another service', async () => {
    const { call } = setup({
      grant: Promise.resolve({
        serviceUrl: 'https://rtc.elsewhere.test',
        grant: { url: 'wss://elsewhere.test', jwt: 'elsewhere' },
      }),
    });

    await call.join();

    expect(requestSfuGrant).toHaveBeenCalledWith(fakes.serviceUrl, expect.anything());
    expect(onlyMediaRoom().connect).toHaveBeenCalledWith('wss://sfu.calls.test', 'jwt');
  });
});

const OTHER = '@agent:calls.test';
const OTHER_DEVICE = 'AGENTDEVICE';
const OTHER_IDENTITY = `${OTHER}:${OTHER_DEVICE}`;
const OWN_IDENTITY = `${ME}:${DEVICE}`;

/** The identity this call's join handed the session, which its own keys come back with. */
const joinedAs = (session: FakeSession) => defined(session.join.mock.calls[0], 'a join')[0];

const emitKey = (
  session: FakeSession,
  key: number,
  keyIndex: number,
  membership: unknown,
  identity: string
) =>
  session.emit(
    MatrixRTCSessionEvent.EncryptionKeyChanged,
    new Uint8Array([key]),
    keyIndex,
    membership,
    identity
  );

describe('RoomCall media keys', () => {
  it("uses only this call's own keys, not those an earlier call's key manager still makes", async () => {
    const { call, session } = setup({ encrypted: true });
    await call.join();
    fakes.keys.length = 0;

    // The key manager of a call this device left stays with the room's session and keeps
    // rotating its key for the identity it joined with then.
    emitKey(session, 9, 3, { userId: ME, deviceId: DEVICE, memberId: OWN_IDENTITY }, OWN_IDENTITY);
    emitKey(session, 1, 0, joinedAs(session), OWN_IDENTITY);
    await settle();

    expect(fakes.keys.map(({ keyIndex, identity }) => [keyIndex, identity])).toEqual([
      [0, OWN_IDENTITY],
    ]);
  });

  it('sets its own key again once the media connected', async () => {
    const connected = pending();
    fakes.connect = () => connected.promise;
    const { call, session } = setup({ encrypted: true });
    const joining = call.join();
    await vi.waitFor(() => expect(session.join).toHaveBeenCalled());
    emitKey(session, 1, 0, joinedAs(session), OWN_IDENTITY);
    emitKey(session, 5, 2, { userId: OTHER, deviceId: OTHER_DEVICE }, OTHER_IDENTITY);
    await settle();
    fakes.keys.length = 0;

    connected.resolve();
    await joining;
    await settle();

    expect(fakes.keys.map(({ keyIndex, identity }) => [keyIndex, identity])).toEqual([
      [0, OWN_IDENTITY],
    ]);
  });

  it('sends its own key once more to a device whose key arrived, once per membership and key', async () => {
    const { call, session, mx } = setup({ encrypted: true });
    await call.join();
    session.setMemberships([membership(ME, DEVICE), membership(OTHER, OTHER_DEVICE, 7)]);
    emitKey(session, 1, 0, joinedAs(session), OWN_IDENTITY);
    // Nothing goes before a key of theirs shows their Olm session works.
    expect(sendCallKey).not.toHaveBeenCalled();

    emitKey(session, 5, 0, { userId: OTHER, deviceId: OTHER_DEVICE }, OTHER_IDENTITY);
    emitKey(session, 6, 1, { userId: OTHER, deviceId: OTHER_DEVICE }, OTHER_IDENTITY);
    session.setMemberships([membership(ME, DEVICE), membership(OTHER, OTHER_DEVICE, 7)]);

    expect(sendCallKey).toHaveBeenCalledTimes(1);
    expect(sendCallKey).toHaveBeenCalledWith(mx, {
      roomId: ROOM_ID,
      key: new Uint8Array([1]),
      keyIndex: 0,
      memberId: OWN_IDENTITY,
      to: expect.objectContaining({ userId: OTHER, deviceId: OTHER_DEVICE }),
    });

    // A new own key, and the same device joining again, each get it once more.
    emitKey(session, 2, 1, joinedAs(session), OWN_IDENTITY);
    session.setMemberships([membership(ME, DEVICE), membership(OTHER, OTHER_DEVICE, 9)]);
    expect(vi.mocked(sendCallKey).mock.calls.map(([, sent]) => [sent.keyIndex])).toEqual([
      [0],
      [1],
      [1],
    ]);
  });

  it('sends its own key to a device whose media joined, waiting for its membership', async () => {
    const { call, session } = setup({ encrypted: true });
    await call.join();
    emitKey(session, 1, 0, joinedAs(session), OWN_IDENTITY);

    onlyMediaRoom().emit('ParticipantConnected', { identity: OTHER_IDENTITY });
    expect(sendCallKey).not.toHaveBeenCalled();
    session.setMemberships([membership(ME, DEVICE), membership(OTHER, OTHER_DEVICE)]);

    expect(sendCallKey).toHaveBeenCalledTimes(1);
  });

  it('tries a failed send twice more, and sends nothing after the call is left', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(sendCallKey).mockRejectedValue(new Error('no Olm session'));
      const { call, session } = setup({ encrypted: true });
      await call.join();
      session.setMemberships([membership(ME, DEVICE), membership(OTHER, OTHER_DEVICE)]);
      emitKey(session, 1, 0, joinedAs(session), OWN_IDENTITY);
      emitKey(session, 5, 0, { userId: OTHER, deviceId: OTHER_DEVICE }, OTHER_IDENTITY);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sendCallKey).toHaveBeenCalledTimes(3);

      await call.leave();
      emitKey(session, 7, 1, { userId: OTHER, deviceId: OTHER_DEVICE }, OTHER_IDENTITY);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sendCallKey).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends nothing in a call without encryption', async () => {
    const { call, session } = setup();
    await call.join();
    session.setMemberships([membership(ME, DEVICE), membership(OTHER, OTHER_DEVICE)]);
    onlyMediaRoom().emit('ParticipantConnected', { identity: OTHER_IDENTITY });

    expect(sendCallKey).not.toHaveBeenCalled();
  });
});

const CAROL = '@carol:calls.test';
const CAROL_DEVICE = 'CAROLDEVICE';
const CAROL_IDENTITY = `${CAROL}:${CAROL_DEVICE}`;

/** A remote audio track as LiveKit hands it over: each attach makes one more element. */
const remoteAudioTrack = () => {
  const track = {
    kind: 'audio',
    attachedElements: [] as HTMLMediaElement[],
    attach: () => {
      const element = document.createElement('audio');
      track.attachedElements.push(element);
      return element;
    },
    detach: () => track.attachedElements.splice(0),
  };
  return track;
};

/** A device on the media server that publishes one audio track, and its subscription to it. */
const remoteDevice = (media: FakeMediaRoom, identity: string, encrypted = true) => {
  const track = remoteAudioTrack();
  const publication = {
    trackSid: `TR_${identity}`,
    kind: 'audio',
    source: 'microphone',
    track,
    isEncrypted: encrypted,
  };
  const participant = {
    identity,
    trackPublications: new Map<string, { isEncrypted: boolean }>([
      [publication.trackSid, publication],
    ]),
    audioTrackPublications: new Map([[publication.trackSid, publication]]),
    getTrackPublication: () => undefined,
  };
  media.remoteParticipants.set(identity, participant);
  return {
    participant,
    subscribe: () => media.emit('TrackSubscribed', track, publication, participant),
  };
};

const playing = () => document.querySelectorAll('[data-call-audio] audio').length;

describe("RoomCall members' media", () => {
  it('plays the sound of a device only while it is a member of the call', async () => {
    const { call, session } = setup();
    await call.join();
    const media = onlyMediaRoom();

    // A device on the media server that is not in the call is not heard.
    remoteDevice(media, CAROL_IDENTITY).subscribe();
    expect(playing()).toBe(0);

    // A member's media that arrives before its membership plays once the membership does.
    remoteDevice(media, OTHER_IDENTITY).subscribe();
    expect(playing()).toBe(0);
    session.setMemberships([membership(ME, DEVICE), membership(OTHER, OTHER_DEVICE)]);
    expect(playing()).toBe(1);
    session.setMemberships([membership(ME, DEVICE), membership(OTHER, OTHER_DEVICE)]);
    expect(playing()).toBe(1);

    // Once its membership is gone (it left the call, or the room) it is not heard any more.
    session.setMemberships([membership(ME, DEVICE)]);
    expect(playing()).toBe(0);
  });

  it("plays a member's sound once when LiveKit reports its subscription after the membership found it", async () => {
    const { call, session } = setup();
    await call.join();
    // While its connection resumes, LiveKit sets the subscribed track and reports it only later.
    const device = remoteDevice(onlyMediaRoom(), OTHER_IDENTITY);
    session.setMemberships([membership(ME, DEVICE), membership(OTHER, OTHER_DEVICE)]);
    expect(playing()).toBe(1);

    device.subscribe();

    expect(playing()).toBe(1);
  });

  it("plays a member's sound as soon as it arrives", async () => {
    const { call, session } = setup();
    session.memberships = [membership(OTHER, OTHER_DEVICE)];
    await call.join();

    remoteDevice(onlyMediaRoom(), OTHER_IDENTITY).subscribe();

    expect(playing()).toBe(1);
  });

  it('lets only the members of the call receive its media, from before its microphone opens', async () => {
    let sentWhile: string | undefined;
    fakes.connect = async (room) => {
      const media = room as FakeMediaRoom;
      media.localParticipant.setTrackSubscriptionPermissions.mockImplementation(() => {
        sentWhile = media.state;
      });
    };
    const { call, session } = setup();
    session.memberships = [membership(OTHER, OTHER_DEVICE)];
    await call.join();
    const { localParticipant } = onlyMediaRoom();
    const permissions = localParticipant.setTrackSubscriptionPermissions;
    const allowed = (...identities: string[]) =>
      identities.map((participantIdentity) => ({ participantIdentity, allowAll: true }));

    expect(permissions).toHaveBeenLastCalledWith(false, allowed(OTHER_IDENTITY));
    expect(sentWhile).toBe('connected');
    expect(permissions.mock.invocationCallOrder.at(-1)).toBeLessThan(
      defined(localParticipant.setMicrophoneEnabled.mock.invocationCallOrder[0], 'the microphone')
    );

    session.setMemberships([membership(OTHER, OTHER_DEVICE), membership(CAROL, CAROL_DEVICE)]);
    expect(permissions).toHaveBeenLastCalledWith(false, allowed(OTHER_IDENTITY, CAROL_IDENTITY));
    session.setMemberships([membership(CAROL, CAROL_DEVICE)]);
    expect(permissions).toHaveBeenLastCalledWith(false, allowed(CAROL_IDENTITY));
  });
});

describe('RoomCall rejoin after background disconnect', () => {
  it('keeps the call reconnecting while hidden, then rejoins on visible with a fresh grant, one membership, and current inputs', async () => {
    const earlyGrant = Promise.resolve({
      serviceUrl: fakes.serviceUrl,
      grant: { url: 'wss://early.calls.test', jwt: 'early-jwt' },
    });
    const { call, session } = setup({ grant: earlyGrant, notify: 'ring', video: true });
    await call.join();
    const firstMedia = onlyMediaRoom();
    expect(requestSfuGrant).not.toHaveBeenCalled();
    expect(session.join).toHaveBeenCalledTimes(1);

    // Change mic choice before the drop; camera stays on.
    await call.setMicrophone(false);
    setVisibility('hidden');
    firstMedia.emit('Disconnected');
    await settle();

    // Still the active call in reconnecting, device lock held, waiting for visible.
    expect(call.getState()).toMatchObject({
      phase: 'reconnecting',
      microphone: false,
      camera: true,
    });
    expect(call.getState().problem).toBeUndefined();
    expect(fakes.releases[0]).not.toHaveBeenCalled();
    expect(session.leave).toHaveBeenCalledTimes(1);
    expect(requestSfuGrant).not.toHaveBeenCalled();
    expect(mediaRooms()).toHaveLength(1);

    // Returning to visible rejoins the same call with a fresh SFU grant and no second ring.
    vi.mocked(requestSfuGrant).mockResolvedValueOnce({
      url: 'wss://fresh.calls.test',
      jwt: 'fresh-jwt',
    });
    setVisibility('visible');
    await settle();

    expect(requestSfuGrant).toHaveBeenCalledTimes(1);
    expect(session.join).toHaveBeenCalledTimes(2);
    expect(session.join).toHaveBeenLastCalledWith(
      { userId: ME, deviceId: DEVICE, memberId: `${ME}:${DEVICE}` },
      [{ type: 'livekit', livekit_service_url: fakes.serviceUrl, livekit_alias: ROOM_ID }],
      expect.objectContaining({ notificationType: undefined, callIntent: 'video' })
    );
    // The old membership was left before joining again, so there is only one membership.
    expect(defined(session.leave.mock.invocationCallOrder[0], 'the leave')).toBeLessThan(
      defined(session.join.mock.invocationCallOrder[1], 'the rejoin')
    );
    expect(mediaRooms()).toHaveLength(2);
    const secondMedia = defined(mediaRooms()[1], 'the rejoined LiveKit room');
    expect(secondMedia.connect).toHaveBeenCalledWith('wss://fresh.calls.test', 'fresh-jwt');
    expect(secondMedia.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(false);
    expect(secondMedia.localParticipant.setCameraEnabled).toHaveBeenCalledWith(true);
    expect(call.getState()).toMatchObject({
      phase: 'connected',
      microphone: false,
      camera: true,
    });
    expect(fakes.releases[0]).not.toHaveBeenCalled();
  });

  it('rejoins immediately when Disconnected arrives just after the page becomes visible again', async () => {
    const { call, session } = setup();
    await call.join();
    const firstMedia = onlyMediaRoom();

    setVisibility('hidden');
    setVisibility('visible');
    firstMedia.emit('Disconnected');
    await settle();

    expect(mediaRooms()).toHaveLength(2);
    expect(session.join).toHaveBeenCalledTimes(2);
    expect(call.getState().phase).toBe('connected');
  });

  it('replaces the encryption worker and exchanges peer and fresh local keys on the rejoined provider', async () => {
    const { call, session, mx } = setup({ encrypted: true });
    await call.join();
    const firstMedia = onlyMediaRoom();
    const firstProvider = defined(firstMedia.options.encryption?.keyProvider, 'the first provider');
    const firstWorker = defined(fakes.workers[0], 'the first worker');

    setVisibility('hidden');
    firstMedia.emit('Disconnected');
    await settle();

    expect(firstWorker.terminate).toHaveBeenCalledTimes(1);
    setVisibility('visible');
    await settle();

    expect(fakes.workers).toHaveLength(2);
    const secondMedia = defined(mediaRooms()[1], 'the rejoined LiveKit room');
    const secondProvider = defined(
      secondMedia.options.encryption?.keyProvider,
      'the rejoined provider'
    );
    expect(secondProvider).not.toBe(firstProvider);
    expect(secondMedia.setE2EEEnabled).toHaveBeenCalledWith(true);
    expect(session.join).toHaveBeenLastCalledWith(
      expect.objectContaining({ deviceId: DEVICE }),
      expect.anything(),
      expect.objectContaining({ manageMediaKeys: true })
    );
    expect(call.getState().phase).toBe('connected');

    const rejoinedOwn = defined(session.join.mock.calls[1], 'the rejoin call')[0];
    session.setMemberships([membership(ME, DEVICE), membership(OTHER, OTHER_DEVICE, 10)]);
    emitKey(session, 9, 0, rejoinedOwn, OWN_IDENTITY);
    emitKey(session, 4, 2, { userId: OTHER, deviceId: OTHER_DEVICE }, OTHER_IDENTITY);
    await settle();

    expect(secondProvider.keys).toEqual([
      { key: new Uint8Array([9]), keyIndex: 0, identity: OWN_IDENTITY },
      { key: new Uint8Array([4]), keyIndex: 2, identity: OTHER_IDENTITY },
    ]);
    expect(firstProvider.keys).toEqual([]);
    expect(sendCallKey).toHaveBeenCalledWith(mx, {
      roomId: ROOM_ID,
      key: new Uint8Array([9]),
      keyIndex: 0,
      memberId: OWN_IDENTITY,
      to: expect.objectContaining({ userId: OTHER, deviceId: OTHER_DEVICE }),
    });
  });

  it('restores real inputs rather than replaying a failed camera enable request', async () => {
    const { call } = setup({ microphone: true, video: false });
    await call.join();
    const firstMedia = onlyMediaRoom();
    firstMedia.localParticipant.setCameraEnabled.mockRejectedValueOnce(new Error('no camera'));
    await call.setCamera(true);
    expect(call.getState().camera).toBe(false);

    setVisibility('hidden');
    firstMedia.emit('Disconnected');
    await settle();
    setVisibility('visible');
    await settle();

    const secondMedia = defined(mediaRooms()[1], 'the rejoined LiveKit room');
    expect(secondMedia.localParticipant.setCameraEnabled).not.toHaveBeenCalled();
    expect(secondMedia.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true);
    expect(call.getState()).toMatchObject({ phase: 'connected', microphone: true, camera: false });
  });

  it('waits for the old session leave to confirm before rejoining, and fails if leave is unconfirmed', async () => {
    const { call, session } = setup();
    await call.join();
    const firstLeave = pending<boolean>();
    session.leave.mockImplementationOnce(() => {
      session.joined = false;
      return firstLeave.promise;
    });

    setVisibility('hidden');
    onlyMediaRoom().emit('Disconnected');
    setVisibility('visible');
    await settle();

    // Must not start rejoining until the old membership manager confirms leave.
    expect(requestSfuGrant).toHaveBeenCalledTimes(1);
    expect(session.join).toHaveBeenCalledTimes(1);
    expect(call.getState().phase).toBe('reconnecting');

    firstLeave.resolve(true);
    await settle();
    expect(session.join).toHaveBeenCalledTimes(2);
    expect(call.getState().phase).toBe('connected');

    // An unconfirmed leave fails the call instead of joining over it.
    session.leave.mockResolvedValueOnce(false);
    setVisibility('hidden');
    defined(mediaRooms()[1], 'the second LiveKit room').emit('Disconnected');
    setVisibility('visible');
    await settle();
    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'connection' });
    expect(session.join).toHaveBeenCalledTimes(2);
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
  });

  it('awaits an in-flight background leave when the user leaves the call', async () => {
    const { call, session } = setup();
    await call.join();
    const firstLeave = pending<boolean>();
    session.leave.mockImplementationOnce(() => {
      session.joined = false;
      return firstLeave.promise;
    });

    setVisibility('hidden');
    onlyMediaRoom().emit('Disconnected');
    await settle();

    let ended = false;
    const leaving = call.leave().then(() => {
      ended = true;
    });
    await settle();
    expect(ended).toBe(false);

    firstLeave.resolve(true);
    await leaving;
    expect(ended).toBe(true);
    expect(call.getState().phase).toBe('ended');
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
  });

  it('fails immediately on terminal disconnect reasons even when the page was hidden', async () => {
    const { call, session } = setup();
    await call.join();

    setVisibility('hidden');
    onlyMediaRoom().emit('Disconnected', DisconnectReason.DUPLICATE_IDENTITY);
    await settle();

    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'connection' });
    expect(mediaRooms()).toHaveLength(1);
    expect(session.join).toHaveBeenCalledTimes(1);
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
  });

  it('rejoins after the media server shut down while the page was hidden', async () => {
    const { call, session } = setup();
    await call.join();

    setVisibility('hidden');
    onlyMediaRoom().emit('Disconnected', DisconnectReason.SERVER_SHUTDOWN);
    await settle();
    expect(call.getState()).toMatchObject({ phase: 'reconnecting', problem: undefined });

    setVisibility('visible');
    await settle();
    expect(mediaRooms()).toHaveLength(2);
    expect(session.join).toHaveBeenCalledTimes(2);
    expect(call.getState().phase).toBe('connected');
  });

  it('never reopens microphone or camera while hidden again during rejoin', async () => {
    const { call, session } = setup({ microphone: true, video: true });
    await call.join();

    setVisibility('hidden');
    onlyMediaRoom().emit('Disconnected');
    await settle();

    // Hide again while the fresh SFU grant is in flight: waits before joining.
    const grant = pending<{ url: string; jwt: string }>();
    vi.mocked(requestSfuGrant).mockReturnValueOnce(grant.promise);
    setVisibility('visible');
    await settle();
    setVisibility('hidden');
    grant.resolve({ url: 'wss://fresh.calls.test', jwt: 'fresh-jwt' });
    await settle();
    expect(session.join).toHaveBeenCalledTimes(1);
    expect(mediaRooms()).toHaveLength(1);

    // Visible again lets connect start; hide again during connect: waits before opening inputs.
    const connecting = pending();
    fakes.connect = () => connecting.promise;
    setVisibility('visible');
    await settle();
    expect(mediaRooms()).toHaveLength(2);
    const secondMedia = defined(mediaRooms()[1], 'the rejoined LiveKit room');
    setVisibility('hidden');
    connecting.resolve();
    await settle();
    // The rejoin is done once its media connected; only the inputs wait for the page.
    expect(call.getState().phase).toBe('connected');
    expect(secondMedia.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled();
    expect(secondMedia.localParticipant.setCameraEnabled).not.toHaveBeenCalled();

    setVisibility('visible');
    await settle();
    expect(call.getState().phase).toBe('connected');
    expect(secondMedia.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true);
    expect(secondMedia.localParticipant.setCameraEnabled).toHaveBeenCalledWith(true);
  });

  it('keeps a rejoined call whose page hid while it connected, past the deadline and through a second drop', async () => {
    vi.useFakeTimers();
    try {
      const { call, session } = setup();
      await call.join();
      const hideWhileConnecting = async () => {
        const connecting = pending();
        fakes.connect = () => connecting.promise;
        setVisibility('visible');
        await vi.advanceTimersByTimeAsync(0);
        setVisibility('hidden');
        connecting.resolve();
        await vi.advanceTimersByTimeAsync(0);
      };

      setVisibility('hidden');
      onlyMediaRoom().emit('Disconnected');
      await vi.advanceTimersByTimeAsync(0);
      await hideWhileConnecting();
      const secondMedia = defined(mediaRooms()[1], 'the rejoined LiveKit room');

      // The deadline ended with the connect: the connected call is not given up.
      await vi.advanceTimersByTimeAsync(RESUME_WINDOW_MS);
      expect(call.getState()).toMatchObject({ phase: 'connected', problem: undefined });
      expect(fakes.releases[0]).not.toHaveBeenCalled();

      // A drop in the background again is the next rejoin, not the end of the call.
      secondMedia.emit('Disconnected');
      await vi.advanceTimersByTimeAsync(0);
      expect(call.getState()).toMatchObject({ phase: 'reconnecting', problem: undefined });
      fakes.connect = undefined;
      setVisibility('visible');
      await vi.advanceTimersByTimeAsync(0);
      const thirdMedia = defined(mediaRooms()[2], 'the LiveKit room of the second rejoin');
      expect(call.getState().phase).toBe('connected');
      expect(session.join).toHaveBeenCalledTimes(3);
      expect(secondMedia.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled();
      expect(thirdMedia.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts nothing against the call when an input or device change of the dropped room settles late', async () => {
    const { call } = setup();
    await call.join();
    const firstMedia = onlyMediaRoom();
    const camera = pending();
    firstMedia.localParticipant.setCameraEnabled.mockImplementationOnce(() => camera.promise);
    const speaker = pending<boolean>();
    firstMedia.switchActiveDevice.mockImplementationOnce(() => speaker.promise);
    const toggling = call.setCamera(true);
    const switching = call.setDevice('audiooutput', 'speaker-2');

    setVisibility('hidden');
    firstMedia.emit('Disconnected');
    await settle();
    camera.reject(new Error('room closed'));
    speaker.reject(new Error('room closed'));
    await Promise.all([toggling, switching]);

    expect(call.getState()).toMatchObject({
      phase: 'reconnecting',
      camera: true,
      problem: undefined,
    });
    setVisibility('visible');
    await settle();
    const secondMedia = defined(mediaRooms()[1], 'the rejoined LiveKit room');
    expect(secondMedia.localParticipant.setCameraEnabled).toHaveBeenCalledWith(true);
    expect(call.getState()).toMatchObject({ phase: 'connected', camera: true, problem: undefined });
  });

  it('keeps the camera closed when the page hides during the microphone restore, until it shows again', async () => {
    vi.useFakeTimers();
    try {
      const { call } = setup({ microphone: true, video: true });
      await call.join();

      setVisibility('hidden');
      onlyMediaRoom().emit('Disconnected');
      await vi.advanceTimersByTimeAsync(0);

      const microphone = pending();
      fakes.connect = async (room) => {
        const { localParticipant } = room as FakeMediaRoom;
        localParticipant.setMicrophoneEnabled.mockImplementationOnce(() => microphone.promise);
      };
      setVisibility('visible');
      await vi.advanceTimersByTimeAsync(0);
      const secondMedia = defined(mediaRooms()[1], 'the rejoined LiveKit room');
      expect(call.getState().phase).toBe('connected');
      expect(secondMedia.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true);

      setVisibility('hidden');
      microphone.resolve();
      // The rejoin's deadline ended when its media connected: the call stays, without a camera.
      await vi.advanceTimersByTimeAsync(RESUME_WINDOW_MS);
      expect(secondMedia.localParticipant.setCameraEnabled).not.toHaveBeenCalled();
      expect(call.getState()).toMatchObject({ phase: 'connected', camera: true });
      expect(fakes.releases[0]).not.toHaveBeenCalled();

      setVisibility('visible');
      await vi.advanceTimersByTimeAsync(0);
      expect(secondMedia.localParticipant.setCameraEnabled).toHaveBeenCalledTimes(1);
      expect(secondMedia.localParticipant.setCameraEnabled).toHaveBeenCalledWith(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens no camera on a room that dropped, or after the camera was turned off, while it waited for the page', async () => {
    const { call } = setup({ microphone: true, video: true });
    await call.join();
    const hideDuringMicrophoneRestore = async () => {
      const microphone = pending();
      fakes.connect = async (room) => {
        const { localParticipant } = room as FakeMediaRoom;
        localParticipant.setMicrophoneEnabled.mockImplementationOnce(() => microphone.promise);
      };
      setVisibility('visible');
      await settle();
      setVisibility('hidden');
      microphone.resolve();
      await settle();
    };

    setVisibility('hidden');
    onlyMediaRoom().emit('Disconnected');
    await settle();
    await hideDuringMicrophoneRestore();
    const secondMedia = defined(mediaRooms()[1], 'the rejoined LiveKit room');

    // The rejoined room drops in the background too: the camera opens on the next room only.
    secondMedia.emit('Disconnected');
    await settle();
    await hideDuringMicrophoneRestore();
    const thirdMedia = defined(mediaRooms()[2], 'the LiveKit room of the second rejoin');
    expect(secondMedia.localParticipant.setCameraEnabled).not.toHaveBeenCalled();

    await call.setCamera(false);
    setVisibility('visible');
    await settle();
    expect(secondMedia.localParticipant.setCameraEnabled).not.toHaveBeenCalled();
    expect(thirdMedia.localParticipant.setCameraEnabled.mock.calls).toEqual([[false]]);
    expect(call.getState()).toMatchObject({ phase: 'connected', camera: false });
  });

  it('fails without a second join when the old membership manager reports an error, then a finished leave', async () => {
    const { call, session } = setup();
    await call.join();
    const firstLeave = pending<boolean>();
    session.leave.mockImplementationOnce(() => {
      session.joined = false;
      return firstLeave.promise;
    });

    setVisibility('hidden');
    onlyMediaRoom().emit('Disconnected');
    setVisibility('visible');
    await settle();
    expect(call.getState().phase).toBe('reconnecting');

    // The SDK reports the manager's error first and then resolves the leave with `true`.
    session.emit(MatrixRTCSessionEvent.MembershipManagerError, new Error('leave event refused'));
    firstLeave.resolve(true);
    await settle();

    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'connection' });
    expect(session.join).toHaveBeenCalledTimes(1);
    expect(mediaRooms()).toHaveLength(1);
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
  });

  it('fails without a second join while the session still lists the old membership', async () => {
    vi.useFakeTimers();
    try {
      const { call, session } = setup();
      await call.join();
      session.memberships = [membership(ME, DEVICE)];

      setVisibility('hidden');
      onlyMediaRoom().emit('Disconnected');
      setVisibility('visible');
      // The leave was confirmed: nothing is withdrawn again, the listing only has to follow.
      await vi.advanceTimersByTimeAsync(RESUME_WINDOW_MS - 1_000);
      expect(withdrawOwnMemberships).not.toHaveBeenCalled();
      expect(call.getState().phase).toBe('reconnecting');

      await vi.advanceTimersByTimeAsync(1_000);
      expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'connection' });
      expect(session.join).toHaveBeenCalledTimes(1);
      expect(mediaRooms()).toHaveLength(1);
      expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ends the wait for the old membership to go when the user hangs up', async () => {
    vi.useFakeTimers();
    try {
      const { call, session } = setup();
      await call.join();
      session.memberships = [membership(ME, DEVICE)];

      setVisibility('hidden');
      onlyMediaRoom().emit('Disconnected');
      setVisibility('visible');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(call.getState().phase).toBe('reconnecting');

      await call.leave();
      expect(call.getState()).toMatchObject({ phase: 'ended', problem: undefined });
      expect(session.listenerCount(MatrixRTCSessionEvent.MembershipsChanged)).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(session.join).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejoins once the session drops the old membership, also later than the leftover wait of a first join', async () => {
    vi.useFakeTimers();
    try {
      const { call, session } = setup();
      await call.join();
      session.memberships = [membership(ME, DEVICE)];

      setVisibility('hidden');
      onlyMediaRoom().emit('Disconnected');
      setVisibility('visible');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(session.join).toHaveBeenCalledTimes(1);

      session.setMemberships([]);
      await vi.advanceTimersByTimeAsync(0);
      expect(withdrawOwnMemberships).not.toHaveBeenCalled();
      expect(session.join).toHaveBeenCalledTimes(2);
      expect(call.getState().phase).toBe('connected');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores late events from the retired room after rejoining', async () => {
    const { call, session } = setup();
    await call.join();
    const firstMedia = onlyMediaRoom();
    // LiveKit has listeners of its own on the room, which the call leaves there.
    const liveKitCleanup = vi.fn();
    firstMedia.once('Disconnected', liveKitCleanup);
    const liveKitListener = vi.fn();
    firstMedia.on('TrackSubscribed', liveKitListener);

    setVisibility('hidden');
    firstMedia.emit('Disconnected');
    await settle();
    expect(firstMedia.dispose).toHaveBeenCalledTimes(1);
    expect(liveKitCleanup).toHaveBeenCalledTimes(1);
    expect(firstMedia.eventNames()).toEqual(['TrackSubscribed']);
    expect(firstMedia.listeners('TrackSubscribed')).toEqual([liveKitListener]);

    setVisibility('visible');
    await settle();
    expect(call.getState().phase).toBe('connected');
    const currentTrack = call.getState().microphoneTrack;

    session.setMemberships([membership(ME, DEVICE), membership(OTHER, OTHER_DEVICE)]);
    remoteDevice(firstMedia, OTHER_IDENTITY).subscribe();
    firstMedia.emit('LocalTrackPublished', inputPublication('microphone', inputTrack('stale-mic')));
    firstMedia.emit('Disconnected');
    await settle();

    expect(playing()).toBe(0);
    expect(call.getState().microphoneTrack).toBe(currentTrack);
    expect(call.getState().phase).toBe('connected');
    expect(call.getState().problem).toBeUndefined();
  });

  it('honors input toggles made while reconnecting once the rejoin connects', async () => {
    const { call } = setup({ microphone: true, video: false });
    await call.join();

    setVisibility('hidden');
    onlyMediaRoom().emit('Disconnected');
    await settle();

    await call.setMicrophone(false);
    await call.setCamera(true);
    setVisibility('visible');
    await settle();

    const secondMedia = defined(mediaRooms()[1], 'the rejoined LiveKit room');
    expect(secondMedia.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(false);
    expect(secondMedia.localParticipant.setCameraEnabled).toHaveBeenCalledWith(true);
    expect(call.getState()).toMatchObject({ phase: 'connected', microphone: false, camera: true });
  });

  it('fails with the connection problem when staying hidden for RESUME_WINDOW_MS after Disconnected', async () => {
    vi.useFakeTimers();
    try {
      const { call, session } = setup();
      await call.join();

      setVisibility('hidden');
      await vi.advanceTimersByTimeAsync(30_000);
      onlyMediaRoom().emit('Disconnected');
      await vi.advanceTimersByTimeAsync(RESUME_WINDOW_MS - 1_000);
      expect(call.getState().phase).toBe('reconnecting');
      expect(fakes.releases[0]).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'connection' });
      expect(fakes.releases[0]).toHaveBeenCalledTimes(1);

      // Coming back later does not rejoin a call that already gave up.
      setVisibility('visible');
      await vi.advanceTimersByTimeAsync(0);
      expect(mediaRooms()).toHaveLength(1);
      expect(session.join).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails and releases the lock when a rejoin grant stalls past RESUME_WINDOW_MS after becoming visible', async () => {
    vi.useFakeTimers();
    try {
      const { call, session } = setup();
      await call.join();

      setVisibility('hidden');
      onlyMediaRoom().emit('Disconnected');
      await vi.advanceTimersByTimeAsync(30_000);

      const stalledGrant = pending<{ url: string; jwt: string }>();
      vi.mocked(requestSfuGrant).mockReturnValueOnce(stalledGrant.promise);
      setVisibility('visible');
      await vi.advanceTimersByTimeAsync(RESUME_WINDOW_MS - 31_000);
      expect(call.getState().phase).toBe('reconnecting');
      expect(fakes.releases[0]).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'connection' });
      expect(fakes.releases[0]).toHaveBeenCalledTimes(1);

      // Settling the stalled grant after expiry does not open a room or membership.
      stalledGrant.resolve({ url: 'wss://late.calls.test', jwt: 'late-jwt' });
      await vi.advanceTimersByTimeAsync(0);
      expect(mediaRooms()).toHaveLength(1);
      expect(session.join).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails with the connection problem when the rejoin grant or media connect fails', async () => {
    const { call, session } = setup();
    await call.join();

    setVisibility('hidden');
    onlyMediaRoom().emit('Disconnected');
    await settle();
    expect(call.getState().phase).toBe('reconnecting');

    vi.mocked(requestSfuGrant).mockRejectedValueOnce(new Error('sfu unreachable'));
    setVisibility('visible');
    await settle();

    expect(requestSfuGrant).toHaveBeenCalledTimes(2);
    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'connection' });
    expect(session.join).toHaveBeenCalledTimes(1);
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
  });

  it('fails with the connection problem if the rejoin itself disconnects during connect', async () => {
    const { call, session } = setup();
    await call.join();

    setVisibility('hidden');
    onlyMediaRoom().emit('Disconnected');
    await settle();

    fakes.connect = async (room) => {
      (room as FakeMediaRoom).emit('Disconnected');
      throw new Error('dropped during rejoin');
    };
    setVisibility('visible');
    await settle();

    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'connection' });
    expect(session.leave).toHaveBeenCalledTimes(2);
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
  });

  it('ends normally when the user leaves while reconnecting', async () => {
    const { call, session } = setup();
    await call.join();

    setVisibility('hidden');
    onlyMediaRoom().emit('Disconnected');
    await settle();
    expect(call.getState().phase).toBe('reconnecting');

    await call.leave();
    expect(call.getState().phase).toBe('ended');
    expect(call.getState().problem).toBeUndefined();
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);

    // Becoming visible after leaving does not start a rejoin.
    setVisibility('visible');
    await settle();
    expect(mediaRooms()).toHaveLength(1);
    expect(session.join).toHaveBeenCalledTimes(1);
  });

  it('stops cleanly when the user leaves while a rejoin is in flight', async () => {
    const { call, session } = setup();
    await call.join();

    setVisibility('hidden');
    onlyMediaRoom().emit('Disconnected');
    await settle();

    const grant = pending<{ url: string; jwt: string }>();
    vi.mocked(requestSfuGrant).mockReturnValueOnce(grant.promise);
    setVisibility('visible');
    await settle();
    expect(requestSfuGrant).toHaveBeenCalledTimes(2);

    await call.leave();
    grant.resolve({ url: 'wss://fresh.calls.test', jwt: 'fresh-jwt' });
    await settle();

    expect(call.getState().phase).toBe('ended');
    expect(call.getState().problem).toBeUndefined();
    expect(mediaRooms()).toHaveLength(1);
    expect(session.join).toHaveBeenCalledTimes(1);
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
  });

  it('fails immediately on a drop long after the page came back from the background', async () => {
    vi.useFakeTimers();
    try {
      const { call, session } = setup();
      await call.join();

      setVisibility('hidden');
      setVisibility('visible');
      await vi.advanceTimersByTimeAsync(61_000);
      onlyMediaRoom().emit('Disconnected');
      await vi.advanceTimersByTimeAsync(0);

      expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'connection' });
      expect(session.join).toHaveBeenCalledTimes(1);
      expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps failing immediately when Disconnected happens while the page stayed visible', async () => {
    const { call, session } = setup();
    await call.join();
    const media = onlyMediaRoom();

    // Even after an earlier brief background switch that LiveKit itself reconnected from.
    setVisibility('hidden');
    setVisibility('visible');
    media.emit('Reconnecting');
    media.emit('Reconnected');

    media.emit('Disconnected');
    await settle();

    expect(call.getState()).toMatchObject({ phase: 'failed', problem: 'connection' });
    expect(mediaRooms()).toHaveLength(1);
    expect(session.join).toHaveBeenCalledTimes(1);
    expect(fakes.releases[0]).toHaveBeenCalledTimes(1);
  });
});

describe('RoomCall iOS background screen share, track ended, and dead-device warnings', () => {
  const IPHONE = { userAgent: 'iPhone OS 18_0', platform: 'iPhone', maxTouchPoints: 5 };
  const DESKTOP = { userAgent: 'Macintosh', platform: 'MacIntel', maxTouchPoints: 0 };
  type FakePub = ReturnType<typeof inputPublication>;
  const pubOf = (media: FakeMediaRoom, source: string) =>
    defined(media.localParticipant.trackPublications.get(source) as FakePub | undefined, source);
  const endTrack = (pub: FakePub) => {
    pub.track.mediaStreamTrack.readyState = 'ended';
    pub.track.mediaStreamTrack.dispatchEvent(new Event('ended'));
  };
  const joinCall = async (opts?: Parameters<typeof setup>[0]) => {
    const res = setup(opts);
    await res.call.join();
    return { ...res, media: onlyMediaRoom() };
  };
  const shareState = (call: RoomCall) => ({
    on: call.getState().screenShare,
    notice: !!call.getState().screenShareStoppedInBackground,
  });

  afterEach(() => vi.unstubAllGlobals());

  it('mutes then unpublishes iOS share on hide, keeps notice on picker cancel, clears on share or leave', async () => {
    vi.stubGlobal('navigator', IPHONE);
    const { call, media } = await joinCall();
    await call.setScreenShare(true);
    const order: string[] = [];
    const muting = pending<void>();
    vi.spyOn(pubOf(media, 'screen_share'), 'mute').mockImplementationOnce(async () => {
      await muting.promise;
      order.push('mute');
    });
    const base = media.localParticipant.setScreenShareEnabled.getMockImplementation();
    media.localParticipant.setScreenShareEnabled.mockImplementationOnce(async (on: boolean) => {
      order.push(on ? 'publish' : 'unpublish');
      return base?.(on);
    });
    setVisibility('hidden');
    await settle();
    expect(order).toEqual([]);
    muting.resolve();
    await settle();
    expect(order).toEqual(['mute', 'unpublish']);
    expect(shareState(call)).toEqual({ on: false, notice: true });

    // Visible does not auto-restart; picker cancel keeps the notice until a share starts.
    setVisibility('visible');
    media.localParticipant.setScreenShareEnabled.mockRejectedValueOnce(new Error('NotAllowed'));
    await call.setScreenShare(true);
    expect(shareState(call)).toEqual({ on: false, notice: true });
    await call.setScreenShare(true);
    expect(shareState(call)).toEqual({ on: true, notice: false });
    setVisibility('hidden');
    await settle();
    await call.leave();
    expect(shareState(call).notice).toBe(false);
  });

  it('stops a pending iOS share that hid in flight, and leaves desktop sharing alone', async () => {
    vi.stubGlobal('navigator', IPHONE);
    const { call, media } = await joinCall();
    const base = media.localParticipant.setScreenShareEnabled.getMockImplementation();
    const starting = pending<void>();
    media.localParticipant.setScreenShareEnabled.mockImplementationOnce(async () => {
      await starting.promise;
      return base?.(true);
    });
    const sharePromise = call.setScreenShare(true);
    setVisibility('hidden');
    setVisibility('visible');
    starting.resolve();
    await sharePromise;
    await settle();
    expect(shareState(call)).toEqual({ on: false, notice: true });

    vi.stubGlobal('navigator', DESKTOP);
    await call.setScreenShare(true);
    setVisibility('hidden');
    await settle();
    expect(shareState(call)).toEqual({ on: true, notice: false });
  });

  it('clears a remote screen tile when TrackUnsubscribed fires before publication.track clears', async () => {
    const { call, session } = setup();
    session.memberships.push(membership('@bob:calls.test', 'BOBDEV'));
    await call.join();
    const media = onlyMediaRoom();
    const screenTrack = { kind: 'video', detach: () => [] };
    const screenPub: { isMuted: boolean; track?: typeof screenTrack } = {
      isMuted: false,
      track: screenTrack,
    };
    media.remoteParticipants.set('@bob:calls.test:BOBDEV', {
      identity: '@bob:calls.test:BOBDEV',
      isSpeaking: false,
      isMicrophoneEnabled: true,
      audioTrackPublications: new Map(),
      getTrackPublication: (source: string) => (source === 'screen_share' ? screenPub : undefined),
    });
    media.emit('ParticipantConnected', { identity: '@bob:calls.test:BOBDEV' });
    expect(call.getState().participants[1]?.screen).toBe(screenTrack);
    media.emit('TrackUnsubscribed', screenTrack);
    screenPub.track = undefined;
    await Promise.resolve();
    expect(call.getState().participants[1]?.screen).toBeUndefined();
  });

  it('warns on ended mic/camera, keeps notice on failed retry, clears on recovery, ignores user off', async () => {
    const { call, media } = await joinCall({ microphone: true, video: true });
    const micPub = pubOf(media, 'microphone');
    endTrack(micPub);
    endTrack(pubOf(media, 'camera'));
    expect(call.getState()).toMatchObject({
      microphone: false,
      camera: false,
      microphoneTrack: undefined,
      microphoneStopped: true,
      cameraStopped: true,
    });
    expect(call.getState().participants[0]?.video).toBeUndefined();

    const muteSpy = vi.spyOn(micPub, 'mute');
    media.localParticipant.setMicrophoneEnabled.mockRejectedValueOnce(new Error('NotFoundError'));
    await call.setMicrophone(true);
    expect(muteSpy).toHaveBeenCalledOnce();
    expect(call.getState()).toMatchObject({ microphone: false, microphoneStopped: true });
    media.localParticipant.setMicrophoneEnabled.mockImplementationOnce(async () => {
      micPub.isMuted = false;
      micPub.track.mediaStreamTrack = inputTrack('mic-recovered');
      return micPub;
    });
    await call.setMicrophone(true);
    expect(call.getState()).toMatchObject({ microphone: true, microphoneStopped: false });

    await call.setMicrophone(false);
    endTrack(micPub);
    expect(call.getState().microphoneStopped).toBeFalsy();
  });

  it('dismisses a stopped-input notice without blocking LiveKit auto-recovery', async () => {
    const { call, media } = await joinCall({ microphone: true });
    const pub = pubOf(media, 'microphone');
    endTrack(pub);
    call.dismissStoppedInput('microphone');
    expect(call.getState()).toMatchObject({ microphone: false, microphoneStopped: false });
    pub.track.mediaStreamTrack = inputTrack('mic-auto-recovered');
    media.emit('LocalTrackPublished', pub);
    expect(pub.isMuted).toBe(false);
    expect(call.getState()).toMatchObject({ microphone: true, microphoneStopped: false });
  });

  it('keeps an existing dead-mic warning across #770 rejoin without false warnings on teardown', async () => {
    const { call, session, media } = await joinCall({ microphone: true, video: true });
    setVisibility('hidden');
    endTrack(pubOf(media, 'microphone'));
    media.emit('Disconnected');
    await settle();
    endTrack(pubOf(media, 'camera'));
    expect(call.getState()).toMatchObject({ phase: 'reconnecting', microphoneStopped: true });
    expect(call.getState().cameraStopped).toBeFalsy();

    setVisibility('visible');
    session.setMemberships([]);
    await settle();
    await settle();
    expect(call.getState()).toMatchObject({
      phase: 'connected',
      microphone: false,
      microphoneStopped: true,
    });
    await call.setMicrophone(true);
    expect(call.getState()).toMatchObject({ microphone: true, microphoneStopped: false });
  });
});

describe('RoomCall native whole-phone screen share and companion folding', () => {
  const IPHONE = { userAgent: 'iPhone OS 18_0', platform: 'iPhone', maxTouchPoints: 5 };

  afterEach(() => vi.unstubAllGlobals());

  it('raises delayedLeaveEventDelayMs to 60s without overriding restart interval only when native screen share is available', async () => {
    const desktop = setup();
    await desktop.call.join();
    const desktopOpts = desktop.session.join.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(desktopOpts.delayedLeaveEventDelayMs).toBeUndefined();
    expect(desktopOpts.delayedLeaveEventRestartMs).toBeUndefined();
    await desktop.call.leave();

    fakes.nativeScreenShareAvailable = true;
    const ios = setup();
    await ios.call.join();
    const iosOpts = ios.session.join.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(iosOpts.delayedLeaveEventDelayMs).toBe(60_000);
    expect(iosOpts.delayedLeaveEventRestartMs).toBeUndefined();
    await ios.call.leave();
  });

  it('folds screen-only companions onto their primary participant without hiding real second devices', async () => {
    const { call, session } = setup();
    session.memberships.push(
      membership(ME, `${DEVICE}-screen`, 2, {
        'chat.mindroom.screen_only': true,
        'chat.mindroom.screen_parent_device_id': DEVICE,
      }),
      membership('@bob:example.com', 'BOB_PHONE', 3),
      membership('@bob:example.com', 'BOB_PHONE-screen', 4, {
        'chat.mindroom.screen_only': true,
        'chat.mindroom.screen_parent_device_id': 'BOB_PHONE',
      }),
      membership('@bob:example.com', 'BOB_LAPTOP', 5)
    );
    await call.join();
    const media = onlyMediaRoom();
    const myScreenTrack = { kind: 'video', id: 'my-screen', detach: () => [] };
    const bobScreenTrack = { kind: 'video', id: 'bob-screen', detach: () => [] };
    const remoteWithScreen = (identity: string, screenTrack?: unknown) => ({
      identity,
      isSpeaking: false,
      isMicrophoneEnabled: true,
      audioTrackPublications: new Map(),
      getTrackPublication: (source: string) =>
        source === 'screen_share' && screenTrack
          ? { isMuted: false, track: screenTrack }
          : undefined,
    });
    media.remoteParticipants.set(
      `${ME}:${DEVICE}-screen`,
      remoteWithScreen(`${ME}:${DEVICE}-screen`, myScreenTrack)
    );
    media.remoteParticipants.set(
      '@bob:example.com:BOB_PHONE',
      remoteWithScreen('@bob:example.com:BOB_PHONE')
    );
    media.remoteParticipants.set(
      '@bob:example.com:BOB_PHONE-screen',
      remoteWithScreen('@bob:example.com:BOB_PHONE-screen', bobScreenTrack)
    );
    media.remoteParticipants.set(
      '@bob:example.com:BOB_LAPTOP',
      remoteWithScreen('@bob:example.com:BOB_LAPTOP')
    );
    media.emit('ParticipantConnected', { identity: '@bob:example.com:BOB_PHONE-screen' });

    const participants = call.getState().participants;
    expect(participants.map((p) => p.key)).toEqual([
      `${ME}:${DEVICE}`,
      '@bob:example.com:BOB_PHONE',
      '@bob:example.com:BOB_LAPTOP',
    ]);
    expect(participants[0]?.local).toBe(true);
    expect(participants[0]?.screen).toBe(myScreenTrack);
    expect(participants[1]?.screen).toBe(bobScreenTrack);
    expect(participants[2]?.screen).toBeUndefined();

    // When a primary flickers out, unmatched companions keep screenParentDeviceId (explicit or inferred).
    session.setMemberships([
      membership('@bob:example.com', 'BOB_PHONE-screen', 4, {
        'chat.mindroom.screen_only': true,
        'chat.mindroom.screen_parent_device_id': 'BOB_PHONE',
      }),
      membership('@carol:example.com', 'CAROL_PHONE-screen', 6, {
        'chat.mindroom.screen_only': true,
      }),
    ]);
    const afterFlicker = call.getState().participants;
    expect(afterFlicker.find((p) => p.key === '@bob:example.com:BOB_PHONE-screen')).toMatchObject({
      screen: bobScreenTrack,
      screenParentDeviceId: 'BOB_PHONE',
    });
    expect(
      afterFlicker.find((p) => p.key === '@carol:example.com:CAROL_PHONE-screen')
    ).toMatchObject({ screenParentDeviceId: 'CAROL_PHONE' });
  });

  it('skips resending primary media keys to screen-only companion memberships', async () => {
    const { call, session } = setup({ encrypted: true });
    session.memberships.push(
      membership('@bob:example.com', 'BOB_PHONE', 3),
      membership('@bob:example.com', 'BOB_PHONE-screen', 4, {
        'chat.mindroom.screen_only': true,
        'chat.mindroom.screen_parent_device_id': 'BOB_PHONE',
      })
    );
    await call.join();
    const ownMembership = session.join.mock.calls[0]?.[0];
    session.emit(
      MatrixRTCSessionEvent.EncryptionKeyChanged,
      new Uint8Array(32),
      0,
      ownMembership,
      `${ME}:${DEVICE}`
    );
    const media = onlyMediaRoom();
    media.emit('ParticipantConnected', { identity: '@bob:example.com:BOB_PHONE' });
    media.emit('ParticipantConnected', { identity: '@bob:example.com:BOB_PHONE-screen' });
    await settle();

    expect(sendCallKey).toHaveBeenCalledTimes(1);
    expect(sendCallKey).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        to: expect.objectContaining({ userId: '@bob:example.com', deviceId: 'BOB_PHONE' }),
      })
    );
  });

  it('keeps native whole-phone screen share running in background on iOS and stops cleanly via setScreenShare(false) or leave()', async () => {
    vi.stubGlobal('navigator', IPHONE);
    fakes.nativeScreenShareAvailable = true;
    const { call, mx } = setup({ encrypted: true });
    await call.join();

    await call.setNativeScreenShare(true);
    fakes.nativeScreenListener?.({ generation: 1, state: 'broadcasting' });
    await settle();

    expect(call.getState()).toMatchObject({ screenShare: true, nativeScreenShare: true });

    // Backgrounding on iOS must NOT stop active native whole-phone sharing.
    setVisibility('hidden');
    await settle();
    expect(call.getState()).toMatchObject({
      screenShare: true,
      nativeScreenShare: true,
    });
    expect(call.getState().screenShareStoppedInBackground).toBeFalsy();
    expect(fakes.nativePlugin.stop).not.toHaveBeenCalled();

    // Returning to foreground immediately refreshes the native heartbeat lease.
    setVisibility('visible');
    await settle();
    expect(fakes.nativePlugin.heartbeat).toHaveBeenCalledWith({ generation: 1 });

    // setScreenShare(false) stops active native share and withdraws companion membership.
    await call.setScreenShare(false);
    await settle();
    expect(call.getState()).toMatchObject({ screenShare: false, nativeScreenShare: false });
    expect(fakes.nativePlugin.stop).toHaveBeenCalledTimes(1);
    expect(mx.sendStateEvent).toHaveBeenLastCalledWith(
      ROOM_ID,
      'org.matrix.msc3401.call.member',
      {},
      `_${ME}_${DEVICE}-screen_m.call`
    );

    // Starting again and calling leave() stops native share during teardown.
    await call.setNativeScreenShare(true);
    fakes.nativeScreenListener?.({ generation: 1, state: 'broadcasting' });
    await settle();
    expect(call.getState().nativeScreenShare).toBe(true);
    await call.leave();
    expect(fakes.nativePlugin.stop).toHaveBeenCalledTimes(2);
    expect(call.getState().nativeScreenShare).toBe(false);
  });

  it.each(['grant', 'picker'])(
    'switches to app sharing while native sharing waits for %s',
    async (stage) => {
      vi.stubGlobal('navigator', IPHONE);
      fakes.nativeScreenShareAvailable = true;
      const { call, mx } = setup();
      await call.join();
      const grant = pending<Awaited<ReturnType<typeof requestSfuGrant>>>();
      if (stage === 'grant') vi.mocked(requestSfuGrant).mockReturnValueOnce(grant.promise);
      const nativeStart = call.setNativeScreenShare(true);
      if (stage === 'picker') await nativeStart;
      else await settle();
      expect(call.getState()).toMatchObject({
        screenShare: false,
        nativeScreenShareStatus: 'connecting',
      });

      const stop = pending<undefined>();
      fakes.nativePlugin.stop.mockReturnValueOnce(stop.promise);
      const appStart = call.setScreenShare(true);
      const pickerOpened = onlyMediaRoom().localParticipant.setScreenShareEnabled.mock.calls.length;
      fakes.nativeScreenListener?.({ generation: 1, state: 'broadcasting' });
      grant.resolve({ url: 'wss://sfu.calls.test', jwt: 'jwt' });
      stop.resolve(undefined);
      try {
        await Promise.all([appStart, nativeStart]);
        expect(pickerOpened).toBe(1);
        expect(fakes.nativePlugin.stop).toHaveBeenCalledTimes(1);
        expect(fakes.nativePlugin.start).toHaveBeenCalledTimes(stage === 'picker' ? 1 : 0);
        expect(mx.sendStateEvent).not.toHaveBeenCalled();
        expect(call.getState()).toMatchObject({ screenShare: true, nativeScreenShare: false });
      } finally {
        await call.leave();
      }
    }
  );

  it('surfaces typed native screen-share statuses and forwards picker sheet strings', async () => {
    vi.stubGlobal('navigator', IPHONE);
    fakes.nativeScreenShareAvailable = true;
    const { call } = setup({ encrypted: true });
    await call.join();
    const sheetStrings = {
      title: 'Share entire screen',
      body: 'Body',
      caption: 'Caption',
      cancel: 'Cancel',
    };

    // Connecting status appears on start, sheet strings reach plugin.start, and broadcasting clears it.
    await call.setNativeScreenShare(true, sheetStrings);
    expect(fakes.nativePlugin.start).toHaveBeenCalledWith(
      expect.objectContaining({ strings: sheetStrings })
    );
    expect(call.getState().nativeScreenShareStatus).toBe('connecting');
    fakes.nativeScreenListener?.({ generation: 1, state: 'broadcasting' });
    await settle();
    expect(call.getState().nativeScreenShare).toBe(true);
    expect(call.getState().nativeScreenShareStatus).toBeUndefined();

    // User stop, picker cancellation, and intentional system stop clear status without an error.
    await call.setNativeScreenShare(false);
    await settle();
    expect(call.getState().nativeScreenShareStatus).toBeUndefined();

    await call.setNativeScreenShare(true);
    expect(call.getState().nativeScreenShareStatus).toBe('connecting');
    fakes.nativeScreenListener?.({ generation: 1, state: 'stopped', reason: 'cancelled' });
    await settle();
    expect(call.getState().nativeScreenShare).toBe(false);
    expect(call.getState().nativeScreenShareStatus).toBeUndefined();

    await call.setNativeScreenShare(true);
    fakes.nativeScreenListener?.({ generation: 1, state: 'broadcasting' });
    await settle();
    expect(call.getState().nativeScreenShare).toBe(true);
    fakes.nativeScreenListener?.({ generation: 1, state: 'stopped', reason: 'system' });
    await settle();
    expect(call.getState().nativeScreenShare).toBe(false);
    expect(call.getState().nativeScreenShareStatus).toBeUndefined();

    // Start rejection, publish failure, and permissions failure map to 'failed' and can be dismissed.
    fakes.nativePlugin.start.mockRejectedValueOnce(new Error('TLS handshake failed'));
    await call.setNativeScreenShare(true);
    expect(call.getState().nativeScreenShareStatus).toBe('failed');
    call.dismissNativeScreenShareStatus();
    expect(call.getState().nativeScreenShareStatus).toBeUndefined();

    await call.setNativeScreenShare(true);
    fakes.nativeScreenListener?.({
      generation: 1,
      state: 'stopped',
      reason: 'publish_failed',
      detail: 'Broadcast socket closed',
    });
    await settle();
    expect(call.getState().nativeScreenShareStatus).toBe('failed');

    await call.setNativeScreenShare(true);
    fakes.nativeScreenListener?.({
      generation: 1,
      state: 'stopped',
      reason: 'permissions_failed',
    });
    await settle();
    expect(call.getState().nativeScreenShareStatus).toBe('failed');

    // Picker timeout maps to 'picker_timeout', and unexpected stops map to 'stopped'.
    await call.setNativeScreenShare(true);
    fakes.nativeScreenListener?.({ generation: 1, state: 'stopped', reason: 'picker_timeout' });
    await settle();
    expect(call.getState().nativeScreenShareStatus).toBe('picker_timeout');

    await call.setNativeScreenShare(true);
    fakes.nativeScreenListener?.({ generation: 1, state: 'broadcasting' });
    await settle();
    fakes.nativeScreenListener?.({
      generation: 1,
      state: 'stopped',
      reason: 'disconnected',
      detail: 'Network lost',
    });
    await settle();
    expect(call.getState().nativeScreenShareStatus).toBe('stopped');
  });

  it('withdraws a lingering companion state event on leave() even after native screen share already stopped offline', async () => {
    vi.stubGlobal('navigator', IPHONE);
    fakes.nativeScreenShareAvailable = true;
    const companionKey = `_${ME}_${DEVICE}-screen_m.call`;
    const { call, mx } = setup({
      encrypted: true,
      stateEvents: {
        [companionKey]: { application: 'm.call', device_id: `${DEVICE}-screen` },
      },
    });
    await call.join();

    await call.setNativeScreenShare(true);
    fakes.nativeScreenListener?.({ generation: 1, state: 'broadcasting' });
    await settle();

    // Native lease expires while offline so its own withdrawal fails, leaving room state stale.
    vi.mocked(mx.sendStateEvent).mockRejectedValueOnce(new Error('offline'));
    fakes.nativeScreenListener?.({ generation: 1, state: 'stopped', reason: 'lease_expired' });
    await settle();
    expect(call.getState()).toMatchObject({
      nativeScreenShare: false,
      nativeScreenShareStatus: 'stopped',
    });

    // Hanging up withdraws the lingering companion state event immediately.
    vi.mocked(mx.sendStateEvent).mockClear();
    await call.leave();
    expect(mx.sendStateEvent).toHaveBeenCalledWith(
      ROOM_ID,
      'org.matrix.msc3401.call.member',
      {},
      companionKey
    );

    // An already-empty companion state event does not trigger a redundant withdrawal.
    const empty = setup({ stateEvents: { [companionKey]: {} } });
    await empty.call.join();
    vi.mocked(empty.mx.sendStateEvent).mockClear();
    await empty.call.leave();
    expect(empty.mx.sendStateEvent).not.toHaveBeenCalled();
  });
});

const installShareKey = (session: FakeSession) => {
  emitKey(session, 7, 0, joinedAs(session), OWN_IDENTITY);
  return settle();
};

describe('opt-in live desktop relay', () => {
  const agentUserId = '@mindroom_assistant:calls.test:8448';
  const agentDeviceId = 'BOT';
  const identity = `${agentUserId}:${agentDeviceId}`;
  const shareId = '91fcb8ce-9461-4dec-b981-cf5647474aa0';
  const share = { shareId, trackSid: 'TR_1', agentUserId, agentDeviceId };
  const topic = 'mindroom.desktop.live.v1';
  const packet = 'YWJj';
  const envelope = { v: 1, share_id: shareId, packet };
  const payload = new TextEncoder().encode(JSON.stringify(envelope));

  async function liveCall() {
    const { call, session, mx } = setup({ encrypted: true, agentUserId });
    Object.assign(mx, { getHomeserverUrl: () => 'https://calls.test' });
    await call.join();
    const media = defined(mediaRooms()[0], 'media');
    const publication = {
      ...inputPublication('screen_share'),
      trackSid: share.trackSid,
      trackName: `mindroom.screen.v1:${shareId}`,
      isEncrypted: true,
    };
    const publishData = vi.fn(async () => undefined);
    Object.assign(media, { isE2EEEnabled: true });
    Object.assign(media.localParticipant, {
      identity: call.identity,
      isScreenShareEnabled: true,
      isE2EEEnabled: true,
      publishData,
    });
    media.localParticipant.trackPublications.set('screen_share', publication);
    const { participant: peer } = remoteDevice(media, identity);
    Object.assign(media.localParticipant.getTrackPublication('microphone'), { isEncrypted: true });
    await installShareKey(session);
    session.setMemberships([membership(ME, DEVICE), membership(agentUserId, agentDeviceId)]);
    // The publisher exposes this only after the authenticated track becomes healthy.
    const changeShare = (copilotShare?: typeof share) =>
      (call as unknown as { update: (changes: object) => void }).update({
        copilotShare,
        visualSource: copilotShare && 'window',
      });
    changeShare(share);
    let receive: ((event: LiveEvent) => void) | undefined;
    const request = vi
      .fn<LiveDesktopBridge['request']>()
      .mockResolvedValue({ ok: true, value: undefined });
    const listen = (listener: typeof receive) => {
      receive = listener;
      return () => {
        receive = undefined;
      };
    };
    vi.stubGlobal('mindroomDesktop', { liveDesktop: { request, listen } });
    const emit = (data = payload, from = peer, kind = 0, channel = topic, crypto = 1) =>
      media.emit('DataReceived', data, from, kind, channel, crypto, from.identity);
    return {
      call,
      session,
      media,
      peer,
      request,
      changeShare,
      publication,
      publishData,
      emit,
      host: (event: LiveEvent) => receive?.(event),
    };
  }

  afterEach(() => vi.unstubAllGlobals());

  it('requires opt-in and routes the exact reliable encrypted peer both ways, never broadcasting', async () => {
    const { call, peer, request, emit, host, publishData, media } = await liveCall();
    emit();
    expect(request).not.toHaveBeenCalled();
    call.setLiveDesktop(true);
    await settle();
    expect(request).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: 'open',
        ...share,
        userId: ME,
        deviceId: DEVICE,
        roomId: ROOM_ID,
      })
    );
    expect(call.getState().liveDesktop?.state).toBe('on');
    emit(payload, peer, 0, 'other');
    emit(payload, { ...peer });
    emit(payload, peer, 1);
    emit(payload, peer, 0, topic, 0);
    media.emit('DataReceived', payload, peer, 0, topic, 1, 'wrong');
    for (const obj of [
      { ...envelope, v: true },
      { ...envelope, share_id: 'foreign' },
      { ...envelope, packet: 'bad!' },
      { ...envelope, packet: 'x'.repeat(12004) },
      { ...envelope, action: 'click' },
    ])
      emit(new TextEncoder().encode(JSON.stringify(obj)));
    emit(new Uint8Array(12801));
    emit(new Uint8Array([255]));
    expect(request).toHaveBeenCalledTimes(1);
    emit();
    expect(request).toHaveBeenLastCalledWith({ kind: 'packet', shareId, packet });
    host({ shareId, packet });
    await settle();
    expect(publishData).toHaveBeenCalledExactlyOnceWith(payload, {
      destinationIdentities: [identity],
      reliable: true,
      topic,
    });
    expect(request).toHaveBeenLastCalledWith({ kind: 'ack', shareId });
    call.setLiveDesktop(false);
    expect(call.getState().liveDesktop?.state).toBe('stopping');
    emit();
    host({ shareId, packet });
    expect(request).toHaveBeenLastCalledWith({ kind: 'stop', shareId });
    expect(publishData).toHaveBeenCalledTimes(1);
    expect(media.disconnect).not.toHaveBeenCalled();
    await settle();
    expect(call.getState().liveDesktop?.state).toBe('stopped');
    await call.leave();
  });

  it('allows another click after preflight denial, not after an attempted prompt', async () => {
    const { call, request } = await liveCall();
    request.mockResolvedValueOnce({ ok: false, code: 'LIVE_NOT_STARTED' });
    call.setLiveDesktop(true);
    await settle();
    expect(call.getState().liveDesktop).toBeUndefined();
    expect(request).toHaveBeenCalledOnce();
    request.mockResolvedValueOnce({ ok: false, code: 'LIVE_UNAVAILABLE' });
    call.setLiveDesktop(true);
    await settle();
    call.setLiveDesktop(true);
    expect(request.mock.calls.map(([msg]) => msg.kind)).toEqual(['open', 'open', 'stop']);
    await call.leave();
  });

  it.each([true, false])('reports the actual Stop result after capture ends: %s', async (ok) => {
    const { call, changeShare, request, emit } = await liveCall();
    call.setLiveDesktop(true);
    await settle();
    const wait = pending<DesktopResult<void>>();
    request.mockReturnValueOnce(wait.promise);
    changeShare();
    emit();
    expect(request).toHaveBeenLastCalledWith({ kind: 'stop', shareId });
    const pendingState = call.getState().liveDesktop?.state;
    wait.resolve(ok ? { ok, value: undefined } : { ok, code: 'LIVE_UNAVAILABLE' });
    await settle();
    expect(call.getState().liveDesktop).toEqual({ shareId, state: ok ? 'stopped' : 'unconfirmed' });
    expect(pendingState).toBe('stopping');
    await call.leave();
  });

  it('accepts confirmed helper close without a Stop RPC or revival from delayed open', async () => {
    const { call, request, host } = await liveCall();
    const wait = pending<DesktopResult<void>>();
    request.mockReturnValueOnce(wait.promise);
    call.setLiveDesktop(true);
    host({ shareId, closed: true });
    expect(call.getState().liveDesktop?.state).toBe('stopped');
    wait.resolve({ ok: true, value: undefined });
    await settle();
    expect(call.getState().liveDesktop?.state).toBe('stopped');
    expect(request.mock.calls.map(([msg]) => msg.kind)).toEqual(['open']);
    await call.leave();
  });

  it.each(['denied', 'rejected', 'replaced'])('fences an unconfirmed Stop: %s', async (why) => {
    const { call, request, emit, changeShare, publication } = await liveCall();
    call.setLiveDesktop(true);
    await settle();
    const wait = pending<DesktopResult<void>>();
    request.mockReturnValueOnce(wait.promise);
    call.setLiveDesktop(false);
    emit();
    call.setLiveDesktop(true);
    if (why === 'rejected') wait.reject(new Error('disconnected'));
    if (why === 'denied') wait.resolve({ ok: false, code: 'LIVE_UNAVAILABLE' });
    if (why === 'replaced') {
      publication.trackName = 'mindroom.screen.v1:another';
      changeShare({ ...share, shareId: 'another' });
      call.setLiveDesktop(true);
      wait.resolve({ ok: true, value: undefined });
    }
    await settle();
    expect(request).toHaveBeenCalledTimes(why === 'replaced' ? 3 : 2);
    expect(call.getState().liveDesktop?.state).toBe(why === 'replaced' ? 'on' : 'unconfirmed');
    await call.leave();
  });

  it.each(['member', 'share', 'mute', 'reconnect', 'detach', 'send failure', 'leave'])(
    'stops without automatic retry on %s and fences delayed open',
    async (reason) => {
      const { call, request, changeShare, media, session, emit, publication, host, publishData } =
        await liveCall();
      const wait = pending<DesktopResult<void>>();
      request.mockReturnValueOnce(wait.promise);
      call.setLiveDesktop(true);
      if (reason === 'member')
        session.setMemberships([...session.memberships, membership(ME, 'other')]);
      if (reason === 'share') changeShare();
      if (reason === 'mute') {
        publication.isMuted = true;
        media.emit('TrackMuted', publication);
      }
      if (reason === 'reconnect') media.emit('Reconnecting');
      if (reason === 'detach') host({ shareId });
      if (reason === 'send failure') {
        publishData.mockRejectedValueOnce(new Error('transport down'));
        host({ shareId, packet });
        await settle();
      }
      if (reason === 'leave') await call.leave();
      wait.resolve({ ok: true, value: undefined });
      await settle();
      emit();
      expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'packet' }));
      expect(request).toHaveBeenLastCalledWith({ kind: 'stop', shareId });
      expect(call.getState().liveDesktop?.state).not.toBe('on');
      if (reason !== 'leave') expect(media.disconnect).not.toHaveBeenCalled();
      await call.leave();
    }
  );
});

describe('agent-only screen publishing', () => {
  const shareId = '94bf7b48-db00-484f-8a87-aba2dfb928bf';
  const encryptionEvent = 'ParticipantEncryptionStatusChanged';
  const mode = 'openai_live_video' as const;
  const hint = { 'io.mindroom.native_video': true };
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.mocked(sendScreenConsent).mockReset().mockResolvedValue(undefined);
    Reflect.deleteProperty(window, 'mindroomDesktop');
    Reflect.deleteProperty(HTMLCanvasElement.prototype, 'captureStream');
  });

  async function fixture(
    encrypted = true,
    liveDesktop?: LiveDesktopBridge,
    peerAtJoin = true,
    devices?: RoomCallOptions['devices']
  ) {
    const { call, mx, session, room } = setup({ encrypted, agentUserId: OTHER, devices });
    const events = new EventEmitter();
    const signed = vi.fn(async () => ({ signedByOwner: true }));
    const getIdentityKey = vi.fn(() => 'signed-key');
    const refreshDeviceIdentityKey = vi.fn(
      async (_user: string, _device: string, _signal: AbortSignal): Promise<string | undefined> =>
        getIdentityKey()
    );
    Object.assign(mx, {
      clientRunning: true,
      getHomeserverUrl: () => 'https://calls.test',
      getRoom: () => room,
      on: events.on.bind(events),
      off: events.off.bind(events),
      getCrypto: () => ({
        getDeviceVerificationStatus: signed,
        refreshDeviceIdentityKey,
        getUserDeviceInfo: async () =>
          new Map([[OTHER, new Map([[OTHER_DEVICE, { getIdentityKey }]])]]),
      }),
    });
    const envelope = {
      sender: OTHER,
      senderDevice: OTHER_DEVICE,
      senderCurve25519KeyBase64: 'signed-key',
    };
    const ack = (
      content = {},
      encryption: object | null = envelope,
      sender = OTHER,
      type = 'io.mindroom.screen_share_ack.v1'
    ) => {
      events.emit(ClientEvent.ReceivedToDeviceMessage, {
        message: {
          type,
          sender,
          content: {
            v: 1,
            room_id: ROOM_ID,
            device_id: OTHER_DEVICE,
            share_id: shareId,
            track_sid: 'TR_screen',
            active: true,
            ...content,
          },
        },
        encryptionInfo: encryption,
      });
    };
    const liveReply = (type: 'ready' | 'ack', content = {}, encryption: object | null = envelope) =>
      ack({ v: 2, mode, ...content }, encryption, OTHER, `io.mindroom.screen_share_${type}.v2`);
    const roomEvents = new EventEmitter();
    const rules = vi.fn<() => unknown>(() => ({ join_rule: 'invite' }));
    Object.assign(room, {
      on: roomEvents.on.bind(roomEvents),
      off: roomEvents.off.bind(roomEvents),
      isCallRoom: () => true,
      getMember: (userId: string) => ({ userId, membership: 'join' }),
      getMyMembership: () => 'join',
      currentState: {
        getStateEvents: (type: string, key: string) => {
          if (key !== '') return null;
          if (type === 'm.room.join_rules') {
            const content = rules();
            return content === undefined ? null : { getContent: () => content };
          }
          if (type !== 'io.mindroom.agent_call') return null;
          return {
            getSender: () => ME,
            getContent: () => ({ version: 1, creator_user_id: ME, agent_user_id: OTHER }),
          };
        },
      },
    });
    await call.join();
    const media = defined(mediaRooms().at(-1), 'the LiveKit room');
    Object.assign(media, { isE2EEEnabled: encrypted });
    const { participant } = remoteDevice(media, OTHER_IDENTITY, encrypted);
    const mic = Object.assign(media.localParticipant.getTrackPublication('microphone'), {
      kind: 'audio',
      isEncrypted: encrypted,
    });
    const pair = [membership(ME, DEVICE), membership(OTHER, OTHER_DEVICE)];
    if (peerAtJoin) session.setMemberships(pair);
    const track = Object.assign(inputTrack('safe-video'), { stop: vi.fn(), requestFrame: vi.fn() });
    const ctx = { drawImage: vi.fn(), fillRect: vi.fn() };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      ctx as unknown as CanvasRenderingContext2D
    );
    const captureStream = vi.fn(() => ({ getVideoTracks: () => [track] }));
    Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', {
      configurable: true,
      value: captureStream,
    });
    const bitmap = { width: 800, height: 640, close: vi.fn() };
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => bitmap)
    );
    const publication = {
      source: 'screen_share',
      isEncrypted: encrypted,
      isMuted: false,
      trackSid: 'TR_screen',
      trackName: `mindroom.screen.v1:${shareId}`,
      track: Object.assign(new EventEmitter(), { mediaStreamTrack: track }),
    };
    const publishTrack = vi.fn(async (_track: typeof track, _options: { name: string }) => {
      media.localParticipant.trackPublications.set('screen_share', publication);
      Object.assign(media.localParticipant, { isScreenShareEnabled: true });
      media.emit('LocalTrackPublished', publication);
      return publication;
    });
    const unpublishTrack = vi.fn(async () => {
      media.localParticipant.trackPublications.delete('screen_share');
      Object.assign(media.localParticipant, { isScreenShareEnabled: false });
      media.emit('LocalTrackUnpublished', publication);
    });
    Object.assign(media.localParticipant, {
      identity: OWN_IDENTITY,
      isE2EEEnabled: encrypted,
      publishTrack,
      unpublishTrack,
    });
    const capture = {
      start: vi.fn(async () => ({ ok: true, value: shareId })),
      ready: vi
        .fn<CopilotCaptureBridge['ready']>()
        .mockResolvedValue({ ok: true, value: { mode: 'stills', kind: 'window' } }),
      frame: vi.fn(async () => ({ ok: true, value: btoa('synthetic image') })),
      stop: vi.fn(async () => ({ ok: true })),
      onStop: vi.fn((_fn: (id: string, reason: CopilotStop) => void) => vi.fn()),
    };
    Object.assign(window, {
      mindroomDesktop: { copilotCapture: capture, liveDesktop, onShellEvent: () => vi.fn() },
    });
    return {
      call,
      session,
      mx,
      media,
      pair,
      participant,
      mic,
      ack,
      liveReply,
      events,
      roomEvents,
      rules,
      envelope,
      getIdentityKey,
      refreshDeviceIdentityKey,
      signed,
      track,
      ctx,
      publication,
      publishTrack,
      unpublishTrack,
      capture,
    };
  }

  async function iosFixture(encrypted: boolean) {
    const f = await fixture(encrypted);
    Reflect.deleteProperty(window, 'mindroomDesktop');
    vi.stubGlobal('navigator', {
      userAgent: 'iPhone OS 18_0',
      platform: 'iPhone',
      maxTouchPoints: 5,
      mediaDevices: {
        getUserMedia: vi.fn(),
        getSupportedConstraints: () => ({ facingMode: true }),
      },
    });
    fakes.nativeScreenShareAvailable = true;
    const plugin = fakes.agentPublisher;
    Object.values(plugin).forEach((fn) => fn.mockClear());
    plugin.addListener.mockResolvedValue({ remove: vi.fn() });
    const published = pending<{ trackSid: string }>();
    plugin.start.mockReturnValue(published.promise);
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(shareId);
    if (encrypted) await installShareKey(f.session);
    f.session.setMemberships([
      membership(ME, DEVICE),
      membership(OTHER, OTHER_DEVICE, 1, {
        ...hint,
        'io.mindroom.native_ios_screen': true,
        'io.mindroom.native_camera': true,
      }),
    ]);
    const event = (state: 'approved' | 'stopped', id = shareId) =>
      plugin.addListener.mock.lastCall?.[0]({ shareId: id, state });
    const addSender = (track = true) => {
      const { participant } = remoteDevice(f.media, `${OWN_IDENTITY}-ios-${shareId}`, encrypted);
      participant.trackPublications.clear();
      f.media.emit('ParticipantConnected', participant);
      if (track) {
        const publication = {
          kind: 'video',
          source: 'screen_share',
          isEncrypted: encrypted,
          isMuted: false,
          trackSid: 'TR_screen',
          trackName: `mindroom.screen.v1:${shareId}`,
        };
        participant.trackPublications.set('TR_screen', publication);
        f.media.emit('TrackPublished', publication, participant);
      }
      return participant;
    };
    return {
      ...f,
      plugin,
      published,
      event,
      addSender,
      confirm: { type: 'click', isTrusted: true } as Event,
    };
  }

  it.each(['ios_app', 'ios_screen'] as const)(
    'admits only its own %s publisher and honors Ready, first sample, visibility and system Stop',
    async (source) => {
      const { call, confirm, plugin, published, event, liveReply, addSender, session, media } =
        await iosFixture(false);
      const before = media.listenerCount(encryptionEvent);
      expect(call.getState().agentScreenAvailable).toBe(true);
      const sharing = call.startAgentScreenShare(source, confirm);
      await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledOnce());
      expect(plugin.start).toHaveBeenCalledWith(
        expect.objectContaining({
          shareId,
          source,
          identity: `${OWN_IDENTITY}-ios-${shareId}`,
          parentIdentity: OWN_IDENTITY,
          agentIdentity: OTHER_IDENTITY,
          encrypted: false,
        })
      );
      expect(requestSfuGrant).toHaveBeenLastCalledWith(
        fakes.serviceUrl,
        expect.objectContaining({ deviceId: `${DEVICE}-ios-${shareId}` })
      );
      addSender();
      event('approved');
      expect(sendScreenConsent).not.toHaveBeenCalled();
      published.resolve({ trackSid: 'TR_screen' });
      await sharing;
      expect(sendScreenConsent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          active: true,
          source,
          shareId,
          trackSid: 'TR_screen',
          mediaE2EE: false,
        }),
        expect.any(Function)
      );
      liveReply('ready', { source: 'camera' });
      liveReply('ready', { source }, null);
      liveReply('ack', { source });
      await settle();
      expect(plugin.ready).not.toHaveBeenCalled();
      expect(call.getState().copilotShare).toBeUndefined();
      liveReply('ready', { source });
      await settle();
      expect(plugin.ready).toHaveBeenCalledExactlyOnceWith({ shareId, trackSid: 'TR_screen' });
      expect(call.getState().copilotShare).toBeUndefined();
      liveReply('ack', { source });
      await settle();
      expect(call.getState().screenShare).toBe(true);
      try {
        setVisibility('hidden');
        expect(call.getState().screenShare).toBe(source === 'ios_screen');
        if (source === 'ios_screen') {
          expect(plugin.stop).not.toHaveBeenCalled();
          event('stopped', 'a-stale-grant');
          expect(call.getState().screenShare).toBe(true);
          event('stopped');
        }
        expect(call.getState().screenShare).toBe(false);
        expect(media.listenerCount(encryptionEvent)).toBe(before);
        expect(call.getState().microphone).toBe(true);
        expect(media.localParticipant.setScreenShareEnabled).not.toHaveBeenCalled();
        expect(media.disconnect).not.toHaveBeenCalled();
        expect(session.memberships).toHaveLength(2);
        expect(session.join).toHaveBeenCalledOnce();
        expect(sendScreenConsent).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({ active: false, source, shareId })
        );
      } finally {
        setVisibility('visible');
        await call.leave();
      }
    }
  );

  it.each(['ios_app', 'ios_screen'] as const)(
    'withholds fresh private visuals until the unpublished %s publisher releases',
    async (source) => {
      const { call, confirm, plugin, published, event } = await iosFixture(false);
      const released = pending<undefined>();
      plugin.stop.mockReturnValueOnce(released.promise);
      expect(call.getState().agentCameraAvailable).toBe(true);
      const sharing = call.startAgentScreenShare(source, confirm);
      await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledOnce());
      const listener = await plugin.addListener.mock.results[0]?.value;
      const freshId = '30a269e0-2eb2-4c75-8383-deb43c7d4ad7';
      const freshConfirm = { type: 'click', isTrusted: true } as Event;
      const nextPublished = pending<{ trackSid: string }>();
      try {
        if (source === 'ios_app') call.stopAgentVisualShare();
        else {
          event('approved');
          event('stopped');
        }
        expect(plugin.stop).toHaveBeenCalledExactlyOnceWith({ shareId });
        expect(listener?.remove).toHaveBeenCalledOnce();
        expect(call.getState().visualSource).toBeUndefined();
        expect(call.getState().agentScreenAvailable).toBe(false);
        expect(call.getState().agentCameraAvailable).toBe(false);
        await call.startAgentScreenShare(source, freshConfirm);
        published.resolve({ trackSid: 'TR_retired' });
        await sharing;
        expect(sendScreenConsent).not.toHaveBeenCalled();
        expect(plugin.start).toHaveBeenCalledOnce();
        expect(call.getState().agentScreenAvailable).toBe(false);

        released.resolve(undefined);
        await vi.waitFor(() => expect(call.getState().agentScreenAvailable).toBe(true));
        expect(call.getState().agentCameraAvailable).toBe(true);
        expect(plugin.start).toHaveBeenCalledOnce();
        vi.spyOn(crypto, 'randomUUID').mockReturnValue(freshId);
        plugin.start.mockReturnValueOnce(nextPublished.promise);
        const next = call.startAgentScreenShare(source, freshConfirm);
        await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledTimes(2));
        expect(plugin.start).toHaveBeenLastCalledWith(
          expect.objectContaining({ shareId: freshId })
        );
        expect(call.getState().visualSource).toBe(source);
        call.stopAgentVisualShare();
        expect(plugin.stop).toHaveBeenLastCalledWith({ shareId: freshId });
        nextPublished.resolve({ trackSid: 'TR_second' });
        await next;
      } finally {
        released.resolve(undefined);
        published.resolve({ trackSid: 'TR_retired' });
        nextPublished.resolve({ trackSid: 'TR_second' });
        await call.leave();
      }
    }
  );

  it('does not wait for private publisher release on hangup but fences a new call', async () => {
    const first = await iosFixture(false);
    const released = pending<undefined>();
    first.plugin.stop.mockReturnValueOnce(released.promise);
    const sharing = first.call.startAgentScreenShare('ios_app', first.confirm);
    await vi.waitFor(() => expect(first.plugin.start).toHaveBeenCalledOnce());
    const hungUp = vi.fn();
    const leaving = first.call.leave().then(hungUp);
    let second: Awaited<ReturnType<typeof iosFixture>> | undefined;
    try {
      await vi.waitFor(() => expect(hungUp).toHaveBeenCalledOnce());
      expect(first.plugin.stop).toHaveBeenCalledExactlyOnceWith({ shareId });
      second = await iosFixture(false);
      expect(second.call.getState().agentScreenAvailable).toBe(false);
      expect(second.call.getState().agentCameraAvailable).toBe(false);
      released.resolve(undefined);
      await vi.waitFor(() => expect(second?.call.getState().agentScreenAvailable).toBe(true));
      expect(second.call.getState().agentCameraAvailable).toBe(true);
      expect(second.plugin.start).not.toHaveBeenCalled();
    } finally {
      released.resolve(undefined);
      first.published.resolve({ trackSid: 'TR_retired' });
      await sharing;
      await leaving;
      await second?.call.leave();
    }
  });

  it.each(['cancel', 'hidden', 'participant', 'track'] as const)(
    'revokes pending iOS approval on %s without reviving it from late callbacks',
    async (reason) => {
      const { call, confirm, plugin, published, event, liveReply, media, addSender } =
        await iosFixture(false);
      const before = media.listenerCount(encryptionEvent);
      const sharing = call.startAgentScreenShare('ios_screen', confirm);
      await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledOnce());
      if (reason === 'cancel') call.stopAgentVisualShare();
      if (reason === 'hidden') setVisibility('hidden');
      if (reason === 'participant') {
        const { participant } = remoteDevice(media, `${OWN_IDENTITY}-else`, false);
        media.emit('ParticipantConnected', participant);
      }
      if (reason === 'track') {
        const sender = addSender(false);
        const audio = {
          kind: 'audio',
          source: 'microphone',
          trackSid: 'TR_extra',
          isEncrypted: false,
        };
        sender.trackPublications.set('TR_extra', audio);
        media.emit('TrackPublished', audio, sender);
      }
      try {
        expect(plugin.stop).toHaveBeenCalledExactlyOnceWith({ shareId });
        event('approved');
        published.resolve({ trackSid: 'TR_screen' });
        liveReply('ready', { source: 'ios_screen' });
        await sharing;
        expect(sendScreenConsent).not.toHaveBeenCalled();
        expect(plugin.ready).not.toHaveBeenCalled();
        expect(call.getState().screenShare).toBe(false);
        expect(media.listenerCount(encryptionEvent)).toBe(before);
      } finally {
        setVisibility('visible');
        await call.leave();
      }
    }
  );

  it.each(['finish', 'stop'])(
    'fences a crossed Ack and native admission on %s',
    async (outcome) => {
      const { call, confirm, plugin, published, liveReply, addSender } = await iosFixture(false);
      const admitted = pending<undefined>();
      plugin.ready.mockReturnValueOnce(admitted.promise);
      const sharing = call.startAgentScreenShare('ios_app', confirm);
      await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledOnce());
      addSender();
      published.resolve({ trackSid: 'TR_screen' });
      await sharing;
      liveReply('ready', { source: 'ios_app' });
      await vi.waitFor(() => expect(plugin.ready).toHaveBeenCalledOnce());
      liveReply('ack', { source: 'ios_app' });
      await settle();
      expect(call.getState().copilotShare).toBeUndefined();
      if (outcome === 'stop') call.stopAgentVisualShare();
      admitted.resolve(undefined);
      await settle();
      expect(call.getState().copilotShare?.trackSid).toBe(
        outcome === 'stop' ? undefined : 'TR_screen'
      );
      if (outcome === 'stop') expect(plugin.stop).toHaveBeenCalledOnce();
      await call.leave();
    }
  );

  it('quietly clears a genuine native picker cancellation even without its event', async () => {
    const { call, confirm, plugin, published } = await iosFixture(false);
    const sharing = call.startAgentScreenShare('ios_screen', confirm);
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledOnce());
    published.reject(Object.assign(new Error('picker dismissed'), { code: 'PICKER_CANCELLED' }));
    await sharing;
    expect(call.getState().copilotStatus).toBeUndefined();
    expect(call.getState().copilotShare).toBeUndefined();
    expect(sendScreenConsent).not.toHaveBeenCalled();
    await call.leave();
  });

  it.each(['ready', 'unverified'])(
    'redelivers the pinned caller key after a roster lapse until %s',
    async (outcome) => {
      const { call, confirm, plugin, published, mx, session, addSender, liveReply, signed } =
        await iosFixture(true);
      vi.useFakeTimers();
      const active = [...session.memberships];
      emitKey(session, 47, 0, active[1], OTHER_IDENTITY);
      await vi.waitFor(() => expect(sendCallKey).toHaveBeenCalledOnce());
      session.setMemberships([]);
      expect(call.getState().agentScreenAvailable).toBe(false);
      session.setMemberships([membership(ME, DEVICE, 2), ...active.slice(1)]);
      expect(call.getState().agentScreenAvailable).toBe(true);
      expect(sendCallKey).toHaveBeenCalledOnce();

      const delivery = pending<undefined>();
      vi.mocked(sendCallKey).mockReturnValueOnce(delivery.promise);
      const sharing = call.startAgentScreenShare('ios_app', confirm);
      await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledOnce());
      addSender();
      published.resolve({ trackSid: 'TR_screen' });
      await vi.waitFor(() => expect(sendCallKey).toHaveBeenCalledTimes(2));
      expect(sendCallKey).toHaveBeenLastCalledWith(
        mx,
        expect.objectContaining({
          keyIndex: 0,
          memberId: OWN_IDENTITY,
          to: { userId: OTHER, deviceId: OTHER_DEVICE },
        }),
        expect.any(Function)
      );
      expect(sendScreenConsent).not.toHaveBeenCalled();
      delivery.resolve(undefined);
      await sharing;
      expect(sendScreenConsent).toHaveBeenCalledOnce();
      expect(vi.mocked(sendScreenConsent).mock.lastCall?.[1]).not.toHaveProperty('key');
      if (outcome === 'unverified') {
        signed.mockResolvedValue({ signedByOwner: false });
        await vi.advanceTimersByTimeAsync(2000);
        expect(sendCallKey).toHaveBeenCalledTimes(2);
        expect(plugin.stop).toHaveBeenCalledOnce();
      } else {
        const retry = pending<undefined>();
        vi.mocked(sendCallKey).mockReturnValueOnce(retry.promise);
        await vi.advanceTimersByTimeAsync(2000);
        expect(sendCallKey).toHaveBeenCalledTimes(3);
        const [, initial] = defined(vi.mocked(sendCallKey).mock.calls[1], 'initial grant key');
        const [, repeated, current] = defined(
          vi.mocked(sendCallKey).mock.calls[2],
          'retry grant key'
        );
        expect(repeated).toEqual(initial);
        expect(sendScreenConsent).toHaveBeenCalledOnce();
        liveReply('ready', { source: 'ios_app' });
        await vi.advanceTimersByTimeAsync(0);
        expect(current?.()).toBe(false);
        retry.reject(new Error('Ready crossed the guarded delivery'));
        await vi.advanceTimersByTimeAsync(2000);
        expect(sendCallKey).toHaveBeenCalledTimes(3);
        expect(sendScreenConsent).toHaveBeenCalledTimes(3);
        const consentRetry = pending<undefined>();
        vi.mocked(sendScreenConsent).mockReturnValueOnce(consentRetry.promise);
        await vi.advanceTimersByTimeAsync(2000);
        liveReply('ack', { source: 'ios_app' });
        await vi.advanceTimersByTimeAsync(0);
        consentRetry.reject(new Error('Ack crossed the consent retry'));
        await vi.advanceTimersByTimeAsync(0);
        expect(plugin.stop).not.toHaveBeenCalled();
        expect(call.getState().copilotShare?.trackSid).toBe('TR_screen');
      }
      await call.leave();
    }
  );

  it.each(['cancel', 'rotate'])(
    'does not send Start or Stop if the initial caller key delivery is interrupted by %s',
    async (loss) => {
      const { call, confirm, plugin, published, session, addSender } = await iosFixture(true);
      const delivery = pending<undefined>();
      vi.mocked(sendCallKey).mockReturnValueOnce(delivery.promise);
      const sharing = call.startAgentScreenShare('ios_app', confirm);
      await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledOnce());
      addSender();
      published.resolve({ trackSid: 'TR_screen' });
      await vi.waitFor(() => expect(sendCallKey).toHaveBeenCalledOnce());
      if (loss === 'cancel') call.stopAgentVisualShare();
      else emitKey(session, 99, 0, joinedAs(session), OWN_IDENTITY);
      expect(plugin.stop).toHaveBeenCalledOnce();
      delivery.resolve(undefined);
      await sharing;
      expect(sendScreenConsent).not.toHaveBeenCalled();
      await call.leave();
    }
  );

  it('removes the grant encryption listener when the native sender fails to start', async () => {
    const { call, confirm, plugin, published, media } = await iosFixture(true);
    const before = media.listenerCount(encryptionEvent);
    const sharing = call.startAgentScreenShare('ios_app', confirm);
    try {
      await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledOnce());
      published.reject(new Error('synthetic native start failure'));
      await sharing;
      expect(media.listenerCount(encryptionEvent)).toBe(before);
      expect(call.getState().copilotStatus).toBe('stopped');
    } finally {
      await call.leave();
    }
  });

  it('does not let a retired bridge callback or reply affect a fresh iOS grant', async () => {
    const { call, confirm, plugin, published, liveReply, session } = await iosFixture(false);
    const old = call.startAgentScreenShare('ios_screen', confirm);
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledOnce());
    const oldCallback = defined(plugin.addListener.mock.lastCall?.[0], 'old bridge listener');
    call.stopAgentVisualShare();
    await vi.waitFor(() => expect(call.getState().agentScreenAvailable).toBe(true));
    const id = 'd6a1ee66-cafe-44a3-8bc3-66458c6cc285';
    vi.mocked(crypto.randomUUID).mockReturnValue(id);
    const sharing = pending<{ trackSid: string }>();
    plugin.start.mockReturnValueOnce(sharing.promise);
    const fresh = call.startAgentScreenShare('ios_app', confirm);
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledTimes(2));
    oldCallback({ shareId, state: 'stopped' });
    published.resolve({ trackSid: 'TR_old' });
    await old;
    sharing.resolve({ trackSid: 'TR_next' });
    await fresh;
    liveReply('ready', { source: 'ios_screen', track_sid: 'TR_old' });
    await settle();
    expect(plugin.ready).not.toHaveBeenCalled();
    liveReply('ready', { source: 'ios_app', share_id: id, track_sid: 'TR_next' });
    await settle();
    expect(plugin.ready).toHaveBeenCalledExactlyOnceWith({ shareId: id, trackSid: 'TR_next' });
    expect(session.join).toHaveBeenCalledOnce();
    await call.leave();
  });

  it('expires the iOS share if native heartbeat authorization is lost', async () => {
    const { call, confirm, plugin, published } = await iosFixture(false);
    vi.useFakeTimers();
    const sharing = call.startAgentScreenShare('ios_app', confirm);
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledOnce());
    published.resolve({ trackSid: 'TR_screen' });
    await sharing;
    plugin.heartbeat.mockRejectedValueOnce(new Error('expired'));
    await vi.advanceTimersByTimeAsync(4000);
    expect(plugin.stop).toHaveBeenCalledExactlyOnceWith({ shareId });
    expect(sendScreenConsent).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ active: false, source: 'ios_app' })
    );
    expect(call.getState().microphone).toBe(true);
    await call.leave();
  });

  it('revokes an encrypted iOS grant when key bytes change at the same index', async () => {
    const { call, confirm, plugin, published, session, addSender, event } = await iosFixture(true);
    const sharing = call.startAgentScreenShare('ios_app', confirm);
    await vi.waitFor(() => expect(plugin.start).toHaveBeenCalledOnce());
    expect(plugin.start).toHaveBeenCalledWith(
      expect.objectContaining({
        encrypted: true,
        keyIndex: 0,
        keyBase64: expect.any(String),
      })
    );
    addSender();
    event('approved');
    published.resolve({ trackSid: 'TR_screen' });
    await sharing;
    expect(sendScreenConsent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        parentKeyIndex: 0,
        mediaE2EE: true,
        active: true,
      }),
      expect.any(Function)
    );
    emitKey(session, 99, 0, joinedAs(session), OWN_IDENTITY);
    expect(plugin.stop).toHaveBeenCalledExactlyOnceWith({ shareId });
    const stop = vi.mocked(sendScreenConsent).mock.lastCall?.[1];
    expect(stop).toMatchObject({ active: false });
    expect(stop).not.toHaveProperty('parentKeyIndex');
    await call.leave();
  });

  it.each([
    { encrypted: true, stopOn: 'device' },
    { encrypted: false, stopOn: 'tab' },
    { encrypted: true, stopOn: 'shell' },
  ])(
    'shares only verified camera frames and stops on $stopOn (media E2EE: $encrypted)',
    async ({ encrypted, stopOn }) => {
      const f = await fixture(encrypted);
      const { call, session, media, publication, track, ctx, capture, liveReply } = f;
      Reflect.deleteProperty(window, 'mindroomDesktop'); // The camera journey does not need a Mac.
      const onShellEvent = vi.fn<DesktopBridge['onShellEvent']>(() => vi.fn());
      if (stopOn === 'shell') Object.assign(window, { mindroomDesktop: { onShellEvent } });
      await call.setScreenShare(true);
      expect(call.getState().copilotStatus).toBe('unavailable');
      const first = syntheticCamera('user');
      const next = syntheticCamera('environment');
      const open = vi.fn().mockResolvedValueOnce(first.stream).mockResolvedValueOnce(next.stream);
      vi.stubGlobal('navigator', {
        mediaDevices: { getUserMedia: open, getSupportedConstraints: () => ({ facingMode: true }) },
      });
      vi.spyOn(crypto, 'randomUUID').mockReturnValue(shareId);
      vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
      vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(2);
      vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(1921);
      vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(1081);
      if (encrypted) await installShareKey(session);
      const announce = (capabilities: Record<string, unknown>) =>
        session.setMemberships([
          membership(ME, DEVICE),
          membership(OTHER, OTHER_DEVICE, 1, capabilities),
        ]);
      const confirm = { type: 'click', isTrusted: true } as Event;
      announce(hint);
      await call.startAgentCamera(confirm);
      expect(open).not.toHaveBeenCalled();
      announce({ ...hint, 'io.mindroom.native_camera': true });
      expect(call.getState().agentCameraAvailable).toBe(true);
      await call.startAgentCamera(new MouseEvent('click'));
      expect(open).not.toHaveBeenCalled();

      Object.assign(publication, { source: 'camera', trackName: `mindroom.camera.v1:${shareId}` });
      f.publishTrack.mockImplementationOnce(async () => {
        media.localParticipant.trackPublications.set('camera', publication);
        media.emit('LocalTrackPublished', publication);
        return publication;
      });
      await call.startAgentCamera(confirm);
      await call.setScreenShare(true);
      expect(capture.start).not.toHaveBeenCalled();
      expect(f.publishTrack).toHaveBeenCalledExactlyOnceWith(
        track,
        expect.objectContaining({
          source: 'camera',
          name: `mindroom.camera.v1:${shareId}`,
        })
      );
      expect(call.getState()).toMatchObject({
        copilotStatus: 'publishing',
        visualSource: 'camera',
        visualMode: mode,
        cameraPreview: first.stream,
      });
      expect(sendScreenConsent).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          mode,
          mediaE2EE: encrypted,
          active: true,
          source: 'camera',
        }),
        expect.any(Function)
      );
      liveReply('ready'); // A valid *screen* Ready is not a camera Ready.
      liveReply('ack', { source: 'camera' });
      await settle();
      expect(ctx.drawImage).not.toHaveBeenCalled();
      expect(track.requestFrame).not.toHaveBeenCalled();
      liveReply('ready', { source: 'camera' });
      await settle();
      expect(ctx.drawImage).toHaveBeenCalledExactlyOnceWith(
        expect.any(HTMLVideoElement),
        0,
        0,
        1278,
        720
      );
      expect(call.getState().copilotShare).toBeUndefined();
      liveReply('ack', { source: 'camera' });
      await settle();
      expect(call.getState().copilotShare?.trackSid).toBe(publication.trackSid);
      expect(call.getState().screenShare).toBe(false);
      expect(call.getResumeInputs().camera).toBe(false);
      await call.flipAgentCamera();
      await settle();
      expect(open).toHaveBeenLastCalledWith({
        audio: false,
        video: { facingMode: { exact: 'environment' } },
      });
      expect(first.track.stop).toHaveBeenCalledOnce();
      expect(call.getState().cameraPreview).toBe(next.stream);
      expect(f.publishTrack).toHaveBeenCalledOnce();
      expect(sendScreenConsent).toHaveBeenCalledOnce();

      if (stopOn === 'device') {
        next.track.dispatchEvent(new Event('ended'));
      } else if (stopOn === 'shell') {
        const emit = onShellEvent.mock.lastCall?.[0];
        expect(emit).toBeDefined();
        emit?.({ type: 'window-focus', focused: false });
        expect(call.getState().cameraPreview).toBe(next.stream);
        emit?.({ type: 'window-backgrounded' });
        emit?.({ type: 'window-focus', focused: true });
      } else {
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        document.dispatchEvent(new Event('visibilitychange'));
      }
      expect(next.track.stop).toHaveBeenCalledOnce();
      expect(track.stop).toHaveBeenCalledOnce();
      expect(f.unpublishTrack).toHaveBeenCalledOnce();
      expect(call.getState().copilotShare).toBeUndefined();
      expect(call.getState().cameraPreview).toBeUndefined();
      expect(sendScreenConsent).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          active: false,
          source: 'camera',
          shareId,
          trackSid: publication.trackSid,
        })
      );
      await settle();
      expect(open).toHaveBeenCalledTimes(2);
      expect(f.publishTrack).toHaveBeenCalledOnce();
      await call.leave();
    }
  );

  async function cameraFixture(devices?: RoomCallOptions['devices'], encrypted = false) {
    const f = await fixture(encrypted, undefined, true, devices);
    if (encrypted) await installShareKey(f.session);
    const { media, publication, session, publishTrack, unpublishTrack } = f;
    session.setMemberships([
      membership(ME, DEVICE),
      membership(OTHER, OTHER_DEVICE, 1, {
        ...hint,
        'io.mindroom.native_camera': true,
        'io.mindroom.native_ios_screen': true,
      }),
    ]);
    Object.assign(publication, { source: 'camera', trackName: `mindroom.camera.v1:${shareId}` });
    publishTrack.mockImplementation(async () => {
      media.localParticipant.trackPublications.set('camera', publication);
      media.emit('LocalTrackPublished', publication);
      // LiveKit also reports the generated canvas as its active video input.
      media.emit('ActiveDeviceChanged', 'videoinput', 'canvas-input');
      return publication;
    });
    unpublishTrack.mockImplementation(async () => {
      const retired = defined(
        media.localParticipant.trackPublications.get('camera'),
        'published camera'
      );
      media.localParticipant.trackPublications.delete('camera');
      media.emit('LocalTrackUnpublished', retired);
    });
    vi.spyOn(crypto, 'randomUUID').mockReturnValue(shareId);
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(2);
    vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(640);
    vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(480);
    return { ...f, confirm: { type: 'click', isTrusted: true } as Event };
  }

  async function nativeCameraFixture(encrypted = false) {
    const f = await cameraFixture(undefined, encrypted);
    Reflect.deleteProperty(window, 'mindroomDesktop');
    fakes.nativeScreenShareAvailable = true;
    const camera = syntheticCamera('environment');
    const open = vi.fn<() => Promise<typeof camera.stream>>().mockResolvedValueOnce(camera.stream);
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: open, getSupportedConstraints: () => ({ facingMode: true }) },
    });
    const canvases: (typeof f.track)[] = [];
    const newCanvas = () => {
      const track = Object.assign(inputTrack('safe-video'), {
        stop: vi.fn(),
        requestFrame: vi.fn(),
      });
      canvases.push(track);
      return { getVideoTracks: () => [track] } as unknown as MediaStream;
    };
    vi.spyOn(HTMLCanvasElement.prototype, 'captureStream').mockImplementation(newCanvas);
    let grants = 0;
    vi.mocked(crypto.randomUUID).mockImplementation(
      () => `94bf7b48-db00-484f-8a87-${String(++grants).padStart(12, '0')}`
    );
    const publish = async (track: typeof f.track, options: { name: string }) => {
      const pub = {
        ...f.publication,
        trackName: options.name,
        trackSid: `TR_${canvases.indexOf(track)}`,
        track: Object.assign(new EventEmitter(), { mediaStreamTrack: track }),
      };
      f.media.localParticipant.trackPublications.set('camera', pub);
      f.media.emit('LocalTrackPublished', pub);
      return pub;
    };
    f.publishTrack.mockImplementation(publish);
    const activeGrants = () =>
      vi
        .mocked(sendScreenConsent)
        .mock.calls.filter(([, c]) => c.active)
        .map(([, c]) => c);
    const grant = () => defined(activeGrants().at(-1), 'grant');
    const reply = (type: 'ready' | 'ack', active = true, tuple = grant()) =>
      f.liveReply(type, {
        source: 'camera',
        share_id: tuple.shareId,
        track_sid: tuple.trackSid,
        active,
      });
    const foreground = pending<boolean>();
    const requestFreshSync = vi.fn((signal: AbortSignal) =>
      untilAborted(foreground.promise, signal)
    );
    Object.assign(f.mx, { requestFreshSync });
    const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
    const acknowledge = async () => {
      reply('ready');
      await tick();
      reply('ack');
      await tick();
      expect(f.call.getState().copilotShare?.trackSid).toBe(grant().trackSid);
    };
    const mute = (input = camera) => {
      input.track.muted = true;
      input.track.dispatchEvent(new Event('mute'));
    };
    vi.useFakeTimers();
    return {
      ...f,
      camera,
      canvases,
      open,
      activeGrants,
      grant,
      reply,
      tick,
      acknowledge,
      mute,
      publish,
      foreground,
      requestFreshSync,
    };
  }

  async function acknowledgedNativeCamera(encrypted = false) {
    const f = await nativeCameraFixture(encrypted);
    await f.call.startAgentCamera(f.confirm, 'environment');
    await f.acknowledge();
    return f;
  }

  it('retires a muted native camera while inactive, then sends only fresh Ready/ACK-bound frames', async () => {
    const { call, camera, canvases, ctx, grant, open, publishTrack, reply, tick, mute } =
      await acknowledgedNativeCamera();
    const retired = await defined(publishTrack.mock.results[0], 'first publication').value;
    expect(retired.track.listenerCount('restarted')).toBe(1);
    const old = grant();
    const first = defined(canvases.at(-1), 'canvas');
    expect(first.requestFrame).toHaveBeenCalledOnce();
    setAppActive(false);
    mute();
    await tick(4500);
    expect(call.getState()).toMatchObject({ copilotStatus: 'camera-paused', microphone: true });
    expect(call.getState().copilotShare).toBeUndefined();
    expect(call.getState().cameraPreview).toBeUndefined();
    expect(camera.track.stop).toHaveBeenCalledOnce();
    expect(first.stop).toHaveBeenCalledOnce();
    expect(retired.track.listenerCount('restarted')).toBe(0);
    expect(first.requestFrame).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    expect(vi.mocked(sendScreenConsent).mock.lastCall?.[1]).toEqual({
      ...old,
      active: false,
    });

    const next = syntheticCamera('environment');
    open.mockResolvedValueOnce(next.stream);
    setAppActive(true);
    await tick(1000);
    const fresh = grant();
    expect(fresh.shareId).not.toBe(old.shareId);
    expect(fresh.trackSid).not.toBe(old.trackSid);
    expect(open).toHaveBeenLastCalledWith({
      audio: false,
      video: { facingMode: { exact: 'environment' } },
    });
    const second = defined(canvases.at(-1), 'fresh canvas');
    reply('ready', true, old);
    reply('ack', false, old);
    reply('ack'); // No fresh sample exists yet.
    await tick();
    expect(second.requestFrame).not.toHaveBeenCalled();
    expect(call.getState().copilotShare).toBeUndefined();
    reply('ready');
    await tick();
    expect(second.requestFrame).toHaveBeenCalledOnce();
    expect(ctx.drawImage).toHaveBeenCalledTimes(2);
    expect(call.getState().copilotShare).toBeUndefined();
    reply('ack');
    await tick();
    expect(call.getState().copilotShare?.trackSid).toBe(fresh.trackSid);
    expect(call.getState().cameraPreview).toBe(next.stream);
    const current = await defined(publishTrack.mock.results[1], 'fresh publication').value;
    expect(current.track.listenerCount('restarted')).toBe(1);
    await call.leave();
    expect(current.track.listenerCount('restarted')).toBe(0);
  });

  it.each(['resume', 'Stop'])(
    'does not block %s on a stalled revocation after backgrounding',
    async (action) => {
      const { call, foreground, grant, open, reply, tick, acknowledge, unpublishTrack } =
        await acknowledgedNativeCamera();
      const old = grant();
      const revocation = pending<void>();
      vi.mocked(sendScreenConsent).mockImplementationOnce((_mx, _consent, _current, signal) =>
        untilAborted(revocation.promise, signal)
      );
      const release = pending<void>();
      const unpublish = unpublishTrack.getMockImplementation();
      unpublishTrack.mockImplementationOnce(async () => {
        await release.promise;
        await unpublish?.();
      });
      setAppActive(false);
      setVisibility('hidden');
      await tick();
      expect(vi.mocked(sendScreenConsent).mock.lastCall?.[1]).toEqual({
        ...old,
        active: false,
      });
      expect(call.getState().copilotStatus).toBe('camera-paused');
      if (action === 'Stop') {
        call.stopAgentVisualShare();
        expect(call.getState().visualSource).toBeUndefined();
      } else open.mockResolvedValueOnce(syntheticCamera('environment').stream);

      setVisibility('visible');
      setAppActive(true);
      foreground.resolve(true);
      await tick(10_000);
      expect(open).toHaveBeenCalledOnce(); // The LiveKit release still fences a new capture.
      expect(call.getState().agentScreenAvailable).toBe(false);
      release.resolve();
      await tick(1000);
      if (action === 'Stop') {
        expect(open).toHaveBeenCalledOnce();
        expect(call.getState()).toMatchObject({
          agentCameraAvailable: true,
          agentScreenAvailable: true,
        });
      } else {
        expect(grant().shareId).not.toBe(old.shareId);
        await acknowledge();
      }
      revocation.resolve();
      reply('ack', false, old);
      await tick();
      if (action === 'Stop') expect(open).toHaveBeenCalledOnce();
      else expect(call.getState().copilotShare?.trackSid).toBe(grant().trackSid);
      await call.leave();
    }
  );

  it('cancels a stalled native camera Start before revoking its tuple and resuming', async () => {
    const { call, confirm, grant, open, reply, tick, acknowledge } = await nativeCameraFixture();
    const delivery = pending<void>();
    const send = vi.mocked(sendScreenConsent);
    send.mockImplementationOnce((_mx, _consent, _current, signal) =>
      untilAborted(delivery.promise, signal)
    );
    const starting = call.startAgentCamera(confirm, 'environment');
    await tick();
    const old = grant();
    const signal = send.mock.lastCall?.[3];
    expect(signal?.aborted).toBe(false);
    setAppActive(false);
    expect(signal?.aborted).toBe(true);
    await starting;
    expect(send.mock.calls.map(([, consent]) => consent)).toEqual([old, { ...old, active: false }]);

    open.mockResolvedValueOnce(syntheticCamera('environment').stream);
    setAppActive(true);
    await tick(1000);
    expect(grant().shareId).not.toBe(old.shareId);
    await acknowledge();
    delivery.resolve();
    reply('ack', false, old);
    await tick();
    expect(call.getState().copilotShare?.trackSid).toBe(grant().trackSid);
    await call.leave();
  });

  it.each(['recover', 'Stop'])('bounds a stalled undelivered Start (%s)', async (action) => {
    const {
      call,
      camera,
      canvases,
      confirm,
      activeGrants,
      grant,
      open,
      reply,
      tick,
      mute,
      acknowledge,
    } = await nativeCameraFixture();
    const send = vi.mocked(sendScreenConsent);
    const blocked = pending<void>();
    let reachable = false;
    send.mockImplementation((_mx, consent, _current, signal) =>
      consent.active && !reachable ? untilAborted(blocked.promise, signal) : Promise.resolve()
    );
    const starting = call.startAgentCamera(confirm, 'environment');
    await tick();
    const tuple = grant();
    const canvas = defined(canvases.at(-1), 'published canvas');
    const signal = send.mock.lastCall?.[3];
    await tick(17_001);
    expect(signal?.aborted).toBe(true);
    expect(call.getState().visualSource).toBe('camera');
    expect(canvas.requestFrame).not.toHaveBeenCalled();
    const pendingSend = send.mock.lastCall?.[3];
    expect(pendingSend?.aborted).toBe(false);
    if (action === 'Stop') {
      call.stopAgentVisualShare();
      expect(pendingSend?.aborted).toBe(true);
    }
    reachable = true;
    await starting;
    await tick(13_000);
    const starts = activeGrants();
    expect(starts.length).toBe(action === 'recover' ? 4 : 3);
    starts.forEach((start) => expect(start).toEqual(tuple));
    expect(canvas.requestFrame).not.toHaveBeenCalled();
    reply('ready');
    await tick();
    expect(canvas.requestFrame).toHaveBeenCalledTimes(action === 'recover' ? 1 : 0);
    expect(call.getState().copilotShare).toBeUndefined();
    reply('ack');
    await tick();
    blocked.resolve();
    if (action === 'recover') {
      expect(call.getState().copilotShare?.trackSid).toBe(tuple.trackSid);
      mute();
      expect(call.getState().copilotStatus).toBe('camera-paused');
      open
        .mockRejectedValueOnce(new DOMException('Busy', 'NotReadableError'))
        .mockResolvedValueOnce(syntheticCamera('environment').stream);
      await tick(2500);
      expect(grant().shareId).not.toBe(tuple.shareId);
      await acknowledge();
    } else {
      expect(call.getState().visualSource).toBeUndefined();
      expect(open).toHaveBeenCalledOnce();
    }
    expect(camera.track.stop).toHaveBeenCalledOnce();
    await call.leave();
  });

  it('honors Retry-After on an undelivered 503 before completing Ready and ACK', async () => {
    const { call, confirm, activeGrants, grant, tick, acknowledge } = await nativeCameraFixture();
    const send = vi.mocked(sendScreenConsent);
    send.mockRejectedValueOnce(new HTTPError('Busy', 503, new Headers({ 'Retry-After': '25' })));
    await call.startAgentCamera(confirm, 'environment');
    const tuple = grant();
    await tick(24_999);
    expect(call.getState().visualSource).toBe('camera');
    expect(activeGrants()).toHaveLength(1);
    await tick(1);
    expect(activeGrants()).toEqual([tuple, tuple]);
    await acknowledge();
    await call.leave();
  });

  it('starts the confirmation window on verified Ready even when delivery has not returned', async () => {
    const { call, canvases, confirm, reply, tick } = await nativeCameraFixture();
    const send = vi.mocked(sendScreenConsent);
    const blocked = pending<void>();
    send.mockImplementation((_mx, consent, _current, signal) =>
      consent.active ? untilAborted(blocked.promise, signal) : Promise.resolve()
    );
    const starting = call.startAgentCamera(confirm, 'environment');
    await tick(10_000);
    const canvas = defined(canvases.at(-1), 'published canvas');
    reply('ready');
    await tick();
    expect(canvas.requestFrame).toHaveBeenCalledOnce();
    expect(call.getState().copilotShare).toBeUndefined();
    await tick(14_000);
    reply('ready');
    await tick(999);
    expect(call.getState().visualSource).toBe('camera');
    await tick(1);
    expect(call.getState().copilotStatus).toBe('live-unconfirmed');
    expect(call.getState().visualSource).toBeUndefined();
    await starting;
    await call.leave();
  });

  it('does not treat an interrupted video play as a camera permission denial', async () => {
    const { call, confirm, open, tick, acknowledge } = await nativeCameraFixture();
    const playback = pending<void>();
    vi.mocked(HTMLMediaElement.prototype.play).mockReturnValueOnce(playback.promise);
    const starting = call.startAgentCamera(confirm, 'environment');
    await tick();
    setAppActive(false);
    playback.reject(new DOMException('Interrupted', 'NotAllowedError'));
    await starting;
    expect(call.getState().copilotStatus).toBe('camera-paused');
    open.mockResolvedValueOnce(syntheticCamera('environment').stream);
    setAppActive(true);
    await tick(1000);
    await acknowledge();
    await call.leave();
  });

  it('retires the old grant during a slow foreground lens flip', async () => {
    const { call, camera, canvases, grant, open, reply, tick, acknowledge } =
      await acknowledgedNativeCamera();
    const old = grant();
    const first = defined(canvases.at(-1), 'first canvas');
    const front = syntheticCamera('user');
    const acquisition = pending<typeof front.stream>();
    open.mockReturnValueOnce(acquisition.promise);
    const flip = call.flipAgentCamera();
    expect(call.getState().copilotStatus).toBe('publishing');
    expect(call.getState().copilotShare).toBeUndefined();
    expect(call.getState().cameraPreview).toBeUndefined();
    await tick(4500);
    reply('ack', false, old);
    expect(open).toHaveBeenCalledTimes(2);
    expect(call.getState().visualSource).toBe('camera');
    expect(call.getState().copilotShare).toBeUndefined();
    expect(call.getState().cameraPreview).toBeUndefined();
    expect(camera.track.stop).toHaveBeenCalledOnce();
    expect(first.stop).toHaveBeenCalledOnce();
    expect(first.requestFrame).toHaveBeenCalledOnce();
    expect(vi.mocked(sendScreenConsent).mock.lastCall?.[1]).toEqual({
      ...old,
      active: false,
    });

    acquisition.resolve(front.stream);
    await flip;
    await tick();
    expect(open).toHaveBeenLastCalledWith({
      audio: false,
      video: { facingMode: { exact: 'user' } },
    });
    expect(grant().shareId).not.toBe(old.shareId);
    expect(grant().trackSid).not.toBe(old.trackSid);
    const fresh = defined(canvases.at(-1), 'new canvas');
    reply('ready', true, old);
    reply('ack');
    await tick();
    expect(fresh.requestFrame).not.toHaveBeenCalled();
    expect(call.getState().copilotShare).toBeUndefined();
    await acknowledge();
    expect(fresh.requestFrame).toHaveBeenCalledOnce();
    expect(call.getState().cameraPreview).toBe(front.stream);
    await call.leave();
  });

  it('does not reopen on the old Matrix snapshot after foregrounding', async () => {
    const { call, events, foreground, open, publishTrack, roomEvents, rules, tick } =
      await acknowledgedNativeCamera();
    setAppActive(false);
    setVisibility('hidden');
    await tick(180_000);
    events.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing, {
      nextSyncToken: 'while-hidden',
    });
    open.mockResolvedValueOnce(syntheticCamera('environment').stream);
    setVisibility('visible');
    setAppActive(true);
    events.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing, {
      nextSyncToken: 'cached',
      fromCache: true,
    });
    events.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing, {
      nextSyncToken: 'catching-up',
      catchingUp: true,
    });
    events.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing, {
      nextSyncToken: 'buffered-before-return',
    });
    await tick(5000);
    expect(call.getState().copilotStatus).toBe('camera-paused');
    expect(open).toHaveBeenCalledOnce();
    expect(publishTrack).toHaveBeenCalledOnce();

    // The pending server sync applies room state before announcing its completed batch.
    rules.mockReturnValue({ join_rule: 'public' });
    roomEvents.emit(RoomStateEvent.Events);
    foreground.resolve(true);
    await tick(5000);
    expect(call.getState().visualSource).toBeUndefined();
    expect(open).toHaveBeenCalledOnce();
    expect(publishTrack).toHaveBeenCalledOnce();
    await call.leave();
  });

  it.each(['Stop', 'rehide'])('invalidates a requested foreground sync on %s', async (action) => {
    const { call, open, foreground, requestFreshSync, tick } = await acknowledgedNativeCamera();
    setVisibility('hidden');
    setAppActive(false);
    setVisibility('visible');
    expect(requestFreshSync).not.toHaveBeenCalled();
    setAppActive(true);
    expect(requestFreshSync).toHaveBeenCalledOnce();
    const [signal] = defined(requestFreshSync.mock.lastCall, 'freshness request');
    if (action === 'Stop') call.stopAgentVisualShare();
    else setVisibility('hidden');
    expect(signal.aborted).toBe(true);
    foreground.resolve(true);
    await tick(10_000);
    expect(open).toHaveBeenCalledOnce();
    await call.leave();
  });

  it.each(['signed-key', 'replacement-key', undefined])(
    'waits for a fresh device query before using the pinned runtime (reported: %s)',
    async (key) => {
      const { call, open, publishTrack, foreground, refreshDeviceIdentityKey, tick, acknowledge } =
        await acknowledgedNativeCamera();
      const query = pending<string | undefined>();
      refreshDeviceIdentityKey.mockReturnValueOnce(query.promise);
      setVisibility('hidden');
      setVisibility('visible');
      await tick(1500);
      expect(refreshDeviceIdentityKey).not.toHaveBeenCalled();
      open.mockResolvedValueOnce(syntheticCamera('environment').stream);
      foreground.resolve(true);
      await tick(5000);
      expect(refreshDeviceIdentityKey).toHaveBeenCalledExactlyOnceWith(
        OTHER,
        OTHER_DEVICE,
        expect.any(AbortSignal)
      );
      expect(open).toHaveBeenCalledOnce();
      expect(publishTrack).toHaveBeenCalledOnce();
      expect(call.getState().copilotStatus).toBe('camera-paused');
      // The SDK cache can still report the old signed key; only the new query can release the gate.
      query.resolve(key);
      await tick(1000);
      if (key === 'signed-key') await acknowledge();
      else {
        expect(open).toHaveBeenCalledOnce();
        expect(call.getState().visualSource).toBeUndefined();
      }
      await call.leave();
    }
  );

  it.each(['Stop', 'rehide'])('cancels the fresh device query on %s', async (action) => {
    const { call, open, foreground, refreshDeviceIdentityKey, tick } =
      await acknowledgedNativeCamera();
    const query = pending<string | undefined>();
    refreshDeviceIdentityKey.mockReturnValueOnce(query.promise);
    setVisibility('hidden');
    setVisibility('visible');
    foreground.resolve(true);
    await tick();
    const [, , signal] = defined(refreshDeviceIdentityKey.mock.lastCall, 'pending query');
    expect(signal.aborted).toBe(false);
    if (action === 'Stop') call.stopAgentVisualShare();
    else setVisibility('hidden');
    expect(signal.aborted).toBe(true);
    query.resolve('signed-key');
    await tick(10_000);
    expect(open).toHaveBeenCalledOnce();
    await call.leave();
  });

  it('stays paused on an unavailable device query and retries before resuming', async () => {
    const { call, open, foreground, refreshDeviceIdentityKey, tick, acknowledge } =
      await acknowledgedNativeCamera();
    const query = pending<string | undefined>();
    refreshDeviceIdentityKey
      .mockRejectedValueOnce(new Error('Device query unavailable'))
      .mockReturnValueOnce(query.promise);
    setVisibility('hidden');
    setVisibility('visible');
    foreground.resolve(true);
    await tick();
    expect(refreshDeviceIdentityKey).toHaveBeenCalledOnce();
    expect(call.getState().copilotStatus).toBe('camera-paused');
    open.mockResolvedValueOnce(syntheticCamera('environment').stream);
    await tick(5000);
    expect(refreshDeviceIdentityKey).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledOnce();
    query.resolve('signed-key');
    await tick(1000);
    await acknowledge();
    await call.leave();
  });

  it.each([true, false])(
    'resumes the exact flipped lens after minutes hidden (visible first: %s)',
    async (visibleFirst) => {
      const { call, activeGrants, foreground, open, tick, acknowledge, mute } =
        await acknowledgedNativeCamera();
      const front = syntheticCamera('user');
      open.mockResolvedValueOnce(front.stream);
      await call.flipAgentCamera();
      await tick(1000);
      expect(call.getState().cameraFacing).toBe('user');
      await acknowledge();
      setAppActive(false);
      setVisibility('hidden');
      await tick(180_000);
      expect(open).toHaveBeenCalledTimes(2);
      expect(front.track.stop).toHaveBeenCalledOnce();
      expect(call.getState().copilotStatus).toBe('camera-paused');

      if (visibleFirst) setVisibility('visible');
      else setAppActive(true);
      await tick(1000);
      expect(open).toHaveBeenCalledTimes(2);
      const next = syntheticCamera('user');
      open.mockResolvedValueOnce(next.stream);
      if (visibleFirst) setAppActive(true);
      else setVisibility('visible');
      await tick(1000);
      expect(open).toHaveBeenCalledTimes(2);
      foreground.resolve(true);
      await tick(1000);
      await acknowledge();
      expect(open).toHaveBeenLastCalledWith({
        audio: false,
        video: { facingMode: { exact: 'user' } },
      });

      // A track-only interruption still retires; repeated busy or muted acquisitions do not flap.
      const busy = syntheticCamera('user');
      busy.track.muted = true;
      open
        .mockRejectedValueOnce(new DOMException('Busy', 'NotReadableError'))
        .mockResolvedValueOnce(busy.stream)
        .mockImplementation(() => Promise.reject(new DOMException('Busy', 'NotReadableError')));
      mute(next);
      await tick(20_000);
      expect(call.getState().copilotStatus).toBe('camera-paused');
      expect(busy.track.stop).toHaveBeenCalledOnce();
      expect(open.mock.calls.length).toBeLessThan(11);
      expect(activeGrants()).toHaveLength(3);
      await call.leave();
    }
  );

  it('discards a late flip capture and resumes only the lens selected by that flip', async () => {
    const { call, open, tick, acknowledge, publishTrack } = await acknowledgedNativeCamera();
    const late = syntheticCamera('user');
    const pendingFlip = pending<typeof late.stream>();
    open.mockReturnValueOnce(pendingFlip.promise);
    const flip = call.flipAgentCamera();
    await tick(1000);
    expect(open).toHaveBeenCalledTimes(2);
    setAppActive(false);
    setAppActive(true);
    await tick(5000);
    expect(open).toHaveBeenCalledTimes(2);
    expect(call.getState().cameraPreview).toBeUndefined();
    const front = syntheticCamera('user');
    open.mockResolvedValueOnce(front.stream);
    pendingFlip.resolve(late.stream);
    await flip;
    await tick(1000);
    expect(late.track.stop).toHaveBeenCalledOnce();
    expect(call.getState().cameraPreview).toBe(front.stream);
    expect(open).toHaveBeenLastCalledWith({
      audio: false,
      video: { facingMode: { exact: 'user' } },
    });
    expect(publishTrack).toHaveBeenCalledTimes(2);
    await acknowledge();
    await call.leave();
  });

  it.each(['granted', 'denied'])(
    'handles the initial OS permission prompt (%s) while inactive',
    async (result) => {
      const { call, confirm, open, camera, publishTrack, tick, acknowledge } =
        await nativeCameraFixture();
      const permission = pending<typeof camera.stream>();
      open
        .mockReset()
        .mockReturnValueOnce(permission.promise)
        .mockResolvedValueOnce(syntheticCamera('environment').stream);
      const starting = call.startAgentCamera(confirm, 'environment');
      await tick();
      expect(open).toHaveBeenCalledOnce();
      setAppActive(false);
      await tick(65_000);
      if (result === 'granted') permission.resolve(camera.stream);
      else permission.reject(new DOMException('Denied', 'NotAllowedError'));
      await starting;
      expect(publishTrack).not.toHaveBeenCalled();
      setAppActive(true);
      await tick(1000);
      if (result === 'granted') await acknowledge();
      else {
        expect(open).toHaveBeenCalledOnce();
        expect(call.getState().visualSource).toBeUndefined();
      }
      await call.leave();
    }
  );

  it.each([false, true])(
    'keeps the initially paused camera bound to the signed runtime (changed: %s)',
    async (changed) => {
      const { call, confirm, mx, events, getIdentityKey, open, publishTrack, tick, acknowledge } =
        await nativeCameraFixture();
      let catchingUp = true;
      Object.assign(mx, { getSyncStateData: () => ({ catchingUp }) });
      events.emit(ClientEvent.Sync, SyncState.Syncing);
      await call.startAgentCamera(confirm, 'environment');
      expect(call.getState().copilotStatus).toBe('camera-paused');
      expect(open).not.toHaveBeenCalled();
      expect(publishTrack).not.toHaveBeenCalled();

      if (changed) {
        // The agent account, device and call membership are unchanged; only the signed key differs.
        getIdentityKey.mockReturnValue('replacement-key');
        events.emit(CryptoEvent.DevicesUpdated, [OTHER]);
        await tick();
      }
      const statusWhileWaiting = call.getState().copilotStatus;
      catchingUp = false;
      events.emit(ClientEvent.Sync, SyncState.Syncing);
      await tick(1000);
      if (changed) {
        expect(open).not.toHaveBeenCalled();
        expect(publishTrack).not.toHaveBeenCalled();
        expect(sendScreenConsent).not.toHaveBeenCalled();
        expect(statusWhileWaiting).toBe('agent');
        expect(call.getState().visualSource).toBeUndefined();
      } else {
        expect(open).toHaveBeenCalledOnce();
        await acknowledge();
      }
      await call.leave();
    }
  );

  it('waits for Matrix catchup and SFU reconnection with the same call and peer', async () => {
    const { call, mx, media, participant, events, open, tick, acknowledge } =
      await acknowledgedNativeCamera();
    setAppActive(false);
    let catchingUp = true;
    Object.assign(mx, { getSyncStateData: () => ({ catchingUp }) });
    media.remoteParticipants.delete(OTHER_IDENTITY);
    media.emit('TrackUnpublished');
    media.emit('ParticipantDisconnected', participant);
    media.state = 'reconnecting';
    media.emit('Reconnecting');
    setAppActive(true);
    await tick(5000);
    expect(open).toHaveBeenCalledOnce();
    media.remoteParticipants.set(OTHER_IDENTITY, participant);
    media.emit('ParticipantConnected', participant);
    media.state = 'connected';
    media.emit('Reconnected');
    await tick(5000);
    expect(open).toHaveBeenCalledOnce();
    expect(call.getState().copilotStatus).toBe('camera-paused');
    open.mockResolvedValueOnce(syntheticCamera('environment').stream);
    catchingUp = false;
    events.emit(ClientEvent.Sync, SyncState.Syncing);
    await tick(1000);
    await acknowledge();
    await call.leave();
  });

  it('waits for unchanged signed runtime trust to revalidate during resume', async () => {
    const { call, events, signed, open, tick, acknowledge } = await acknowledgedNativeCamera();
    const verification = pending<{ signedByOwner: boolean }>();
    setAppActive(false);
    signed.mockReturnValueOnce(verification.promise);
    events.emit(CryptoEvent.DevicesUpdated, [OTHER]);
    setAppActive(true);
    await tick(5000);
    expect(call.getState().copilotStatus).toBe('camera-paused');
    expect(open).toHaveBeenCalledOnce();
    open.mockResolvedValueOnce(syntheticCamera('environment').stream);
    verification.resolve({ signedByOwner: true });
    await tick(1000);
    await acknowledge();
    await call.leave();
  });

  it.each([
    'Stop',
    'hangup',
    'pagehide',
    'peer leaves',
    'membership',
    'privacy',
    'runtime',
    'encryption',
    'key',
  ])('ends the paused choice on %s', async (reason) => {
    const {
      call,
      open,
      media,
      participant,
      events,
      roomEvents,
      rules,
      getIdentityKey,
      session,
      tick,
    } = await acknowledgedNativeCamera(reason === 'key');
    setVisibility('hidden');
    await tick();
    if (reason === 'Stop') call.stopAgentVisualShare();
    else if (reason === 'hangup') await call.leave();
    else if (reason === 'pagehide') window.dispatchEvent(new Event('pagehide'));
    else if (reason === 'peer leaves') {
      media.remoteParticipants.delete(OTHER_IDENTITY);
      media.emit('ParticipantDisconnected', participant);
    } else if (reason === 'membership')
      session.setMemberships([
        membership(ME, DEVICE),
        membership(OTHER, OTHER_DEVICE, 2, { ...hint, 'io.mindroom.native_camera': true }),
      ]);
    else if (reason === 'privacy') {
      rules.mockReturnValue({ join_rule: 'public' });
      roomEvents.emit(RoomStateEvent.Events);
    } else if (reason === 'runtime') {
      getIdentityKey.mockReturnValue('different-key');
      events.emit(CryptoEvent.DevicesUpdated, [OTHER]);
    } else if (reason === 'encryption') media.emit(encryptionEvent, true);
    else emitKey(session, 99, 0, joinedAs(session), OWN_IDENTITY);
    setVisibility('visible');
    setAppActive(true);
    await tick(30_000);
    expect(open).toHaveBeenCalledOnce();
    expect(call.getState().visualSource).toBeUndefined();
    await call.leave();
  });

  it.each(['Stop', 'hangup', 'interrupt'])(
    'drains a delayed publish during resume on %s',
    async (reason) => {
      const { call, activeGrants, open, publishTrack, unpublishTrack, tick, publish, acknowledge } =
        await acknowledgedNativeCamera();
      setAppActive(false);
      const next = syntheticCamera('environment');
      open.mockResolvedValueOnce(next.stream);
      const publishing = pending<void>();
      publishTrack.mockImplementationOnce(async (...args) => {
        await publishing.promise;
        return publish(...args);
      });
      setAppActive(true);
      await tick(1000);
      expect(publishTrack).toHaveBeenCalledTimes(2);
      if (reason === 'Stop') call.stopAgentVisualShare();
      else if (reason === 'hangup') await call.leave();
      else {
        setAppActive(false);
        setAppActive(true);
      }
      expect(call.getState().cameraPreview).toBeUndefined();
      expect(next.track.stop).toHaveBeenCalledOnce();
      await tick(5000);
      expect(open).toHaveBeenCalledTimes(2);
      const unpublishing = pending<void>();
      const finishUnpublish = unpublishTrack.getMockImplementation();
      unpublishTrack.mockImplementationOnce(async () => {
        await unpublishing.promise;
        await finishUnpublish?.();
      });
      publishing.resolve();
      await tick(1000);
      expect(unpublishTrack).toHaveBeenCalledTimes(2);
      expect(open).toHaveBeenCalledTimes(2);
      expect(activeGrants()).toHaveLength(1);
      open.mockResolvedValueOnce(syntheticCamera('environment').stream);
      unpublishing.resolve();
      await tick(1000);
      if (reason === 'interrupt') await acknowledge();
      else expect(open).toHaveBeenCalledTimes(2);
      await call.leave();
    }
  );

  it.each([
    { error: new ConnectionError('network changed'), failures: 1 },
    {
      error: new TokenRefreshError(new MatrixError({ errcode: 'M_UNKNOWN_TOKEN' }, 401)),
      failures: 1,
    },
    { error: new HTTPError('temporarily unavailable', 503), failures: 9 },
  ])(
    'retries a transient resumed Start on the same grant ($error.name, $failures failed sends)',
    async ({ error, failures }) => {
      const { call, canvases, activeGrants, grant, open, publishTrack, tick, acknowledge } =
        await acknowledgedNativeCamera();
      setAppActive(false);
      await tick();
      open.mockResolvedValueOnce(syntheticCamera('environment').stream);
      const send = vi.mocked(sendScreenConsent);
      for (let n = 0; n < failures; n += 1) send.mockRejectedValueOnce(error);
      setAppActive(true);
      await tick(1000);
      const fresh = grant();
      const canvas = defined(canvases.at(-1), 'resume canvas');
      expect(call.getState().visualSource).toBe('camera');
      expect(call.getState().copilotShare).toBeUndefined();
      expect(canvas.requestFrame).not.toHaveBeenCalled();

      await tick(failures === 1 ? 2000 : 104_000);
      expect(activeGrants().slice(1)).toEqual(Array.from({ length: failures + 1 }, () => fresh));
      expect(open).toHaveBeenCalledTimes(2);
      expect(publishTrack).toHaveBeenCalledTimes(2);
      expect(canvas.requestFrame).not.toHaveBeenCalled();
      await acknowledge();
      expect(canvas.requestFrame).toHaveBeenCalledOnce();
      await call.leave();
    }
  );

  it.each([
    new TokenRefreshLogoutError(new MatrixError({ errcode: 'M_FORBIDDEN' }, 403)),
    new MatrixError({ errcode: 'M_UNKNOWN_TOKEN' }, 401),
  ])('ends the native Start on a terminal auth error (%s)', async (error) => {
    const { call, camera, confirm, grant, tick } = await nativeCameraFixture();
    const send = vi.mocked(sendScreenConsent);
    send.mockRejectedValueOnce(error);
    await call.startAgentCamera(confirm, 'environment');
    const tuple = grant();
    await tick(30_000);
    expect(send.mock.calls.map(([, consent]) => consent)).toEqual([
      tuple,
      { ...tuple, active: false },
    ]);
    expect(camera.track.stop).toHaveBeenCalledOnce();
    expect(call.getState().visualSource).toBeUndefined();
    await call.leave();
  });

  it('does not retry a current authenticated refusal', async () => {
    const trace = vi.spyOn(deepTrace, 'recordDeepTraceEvent');
    const { call, open, reply, tick } = await acknowledgedNativeCamera();
    setAppActive(false);
    open.mockResolvedValueOnce(syntheticCamera('environment').stream);
    setAppActive(true);
    await tick(1000);
    reply('ack', false);
    await tick(30_000);
    expect(trace).toHaveBeenCalledWith('calls.agent_camera.stopped.peer_refusal');
    expect(call.getState().visualSource).toBeUndefined();
    expect(open).toHaveBeenCalledTimes(2);
    await call.leave();
  });

  it.each([false, true])('opens an iPad camera with bridge present: %s', async (native) => {
    const { call, confirm, publishTrack } = await cameraFixture({ videoinput: 'external-camera' });
    fakes.nativeScreenShareAvailable = native;
    const open = vi.fn(async () => syntheticCamera(native ? 'environment' : undefined).stream);
    vi.stubGlobal('navigator', {
      userAgent: 'iPad OS 18_0',
      mediaDevices: { getUserMedia: open, getSupportedConstraints: () => ({ facingMode: native }) },
    });
    await call.startAgentCamera(confirm, native ? 'environment' : undefined);
    expect(open).toHaveBeenCalledExactlyOnceWith({
      audio: false,
      video: native
        ? { facingMode: { exact: 'environment' } }
        : { deviceId: { exact: 'external-camera' } },
    });
    expect(publishTrack).toHaveBeenCalledOnce();
    await call.leave();
  });

  it.each([false, true])(
    'probes manual WK frames and rejects absent exact facing evidence (manual: %s)',
    async (manual) => {
      const { call, confirm, publishTrack, track } = await cameraFixture();
      fakes.nativeScreenShareAvailable = true;
      const camera = syntheticCamera(undefined);
      const open = vi.fn(async () => camera.stream);
      const probe = { stop: vi.fn(), ...(manual && { requestFrame: vi.fn() }) };
      vi.spyOn(HTMLCanvasElement.prototype, 'captureStream').mockReturnValueOnce({
        getVideoTracks: () => [probe],
      } as unknown as MediaStream);
      vi.stubGlobal('navigator', {
        mediaDevices: { getUserMedia: open, getSupportedConstraints: () => ({ facingMode: true }) },
      });
      await call.startAgentCamera(confirm, 'environment');
      expect(probe.stop).toHaveBeenCalledOnce();
      if (manual)
        expect(open).toHaveBeenCalledExactlyOnceWith({
          audio: false,
          video: { facingMode: { exact: 'environment' } },
        });
      else expect(open).not.toHaveBeenCalled();
      expect(camera.track.stop).toHaveBeenCalledTimes(manual ? 1 : 0);
      expect(track.stop).toHaveBeenCalledTimes(manual ? 1 : 0);
      expect(publishTrack).not.toHaveBeenCalled();
      await call.leave();
    }
  );

  it('requests a camera frame on the capture stream when only the stream exposes requestFrame', async () => {
    const { call, confirm, ctx, liveReply, publishTrack, track } = await cameraFixture();
    Reflect.deleteProperty(track, 'requestFrame');
    let freshDraw = false;
    ctx.drawImage.mockImplementation(() => {
      freshDraw = true;
      queueMicrotask(() => {
        freshDraw = false;
      });
    });
    const requestFrame = vi.fn(() => freshDraw);
    const stream = { getVideoTracks: () => [track], requestFrame };
    const capture = vi
      .spyOn(HTMLCanvasElement.prototype, 'captureStream')
      .mockReturnValue(stream as unknown as MediaStream);
    const open = vi.fn(async () => syntheticCamera(undefined).stream);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: open } });

    const starting = call.startAgentCamera(confirm);
    expect(open).toHaveBeenCalledOnce(); // Camera acquisition starts in the trusted gesture.
    await starting;
    expect(capture).toHaveBeenCalledExactlyOnceWith(0);
    expect(capture).toHaveBeenCalledBefore(open);
    expect(publishTrack).toHaveBeenCalledOnce();
    expect(call.getState().cameraFacing).toBeUndefined();
    expect(ctx.drawImage).not.toHaveBeenCalled();
    expect(requestFrame).not.toHaveBeenCalled();
    liveReply('ready', { source: 'camera' });
    await settle();
    expect(requestFrame).toHaveBeenCalledOnce();
    expect(requestFrame.mock.contexts[0]).toBe(stream);
    expect(requestFrame).toHaveReturnedWith(true);
    await call.leave();
  });

  it('stops an unsupported canvas track before asking for physical camera access', async () => {
    const { call, confirm, publishTrack, track } = await cameraFixture();
    Reflect.deleteProperty(track, 'requestFrame');
    const open = vi.fn(async () => syntheticCamera('user').stream);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: open } });

    await call.startAgentCamera(confirm);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    expect(publishTrack).not.toHaveBeenCalled();
    expect(sendScreenConsent).not.toHaveBeenCalled();
    expect(call.getState().copilotStatus).toBe('camera-unavailable');
    await call.leave();
  });

  it.each([undefined, 'physical-camera'])(
    'reapproves the same camera preference after a canvas device notification (%s)',
    async (preference) => {
      const { call, confirm, liveReply, media, publication, publishTrack } = await cameraFixture();
      const nextId = 'd6a1ee66-cafe-44a3-8bc3-66458c6cc285';
      const first = syntheticCamera('user');
      const next = syntheticCamera('user');
      const expected = preference ? { deviceId: { exact: preference } } : { facingMode: 'user' };
      const open = vi.fn(async ({ video }: MediaStreamConstraints) => {
        const id = typeof video === 'object' ? video.deviceId : undefined;
        if (id && !(typeof id === 'object' && 'exact' in id && id.exact === preference))
          throw new DOMException('Not a camera', 'OverconstrainedError');
        return first.track.stop.mock.calls.length ? next.stream : first.stream;
      });
      vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: open } });
      if (preference) await call.setDevice('videoinput', preference);
      await call.startAgentCamera(confirm);
      liveReply('ready', { source: 'camera' });
      await settle();
      liveReply('ack', { source: 'camera' });
      await settle();
      expect(call.getState().copilotShare?.trackSid).toBe(publication.trackSid);
      media.emit('ActiveDeviceChanged', 'audioinput', 'usb-mic');
      call.stopAgentVisualShare();
      expect(first.track.stop).toHaveBeenCalledOnce();

      vi.mocked(crypto.randomUUID).mockReturnValue(nextId);
      Object.assign(publication, {
        trackName: `mindroom.camera.v1:${nextId}`,
        trackSid: 'TR_next',
      });
      await call.startAgentCamera(confirm);
      expect(open.mock.calls).toEqual([
        [{ audio: false, video: expected }],
        [{ audio: false, video: expected }],
      ]);
      expect(call.getState().devices).toEqual({
        audioinput: 'usb-mic',
        ...(preference && { videoinput: preference }),
      });
      expect(call.getState().cameraPreview).toBe(next.stream);
      expect(publishTrack).toHaveBeenCalledTimes(2);
      await call.leave();
    }
  );

  it.each([
    { deviceId: 'rear-camera' },
    { deviceId: undefined },
    { deviceId: undefined, override: 'external-camera' },
  ])(
    'restores a flipped camera choice without capturing until fresh approval ($deviceId, $override)',
    async ({ deviceId, override }) => {
      const { call, confirm, liveReply, mx, publication, publishTrack } = await cameraFixture();
      const first = syntheticCamera('user', 'front-camera');
      const actualFacing = deviceId ? 'environment' : undefined;
      const rear = syntheticCamera(actualFacing, deviceId);
      const preferredId = override ?? deviceId;
      const reapproved = syntheticCamera(actualFacing, preferredId);
      const backToFront = syntheticCamera(undefined);
      const open = vi
        .fn()
        .mockResolvedValueOnce(first.stream)
        .mockResolvedValueOnce(rear.stream)
        .mockResolvedValueOnce(reapproved.stream)
        .mockResolvedValueOnce(backToFront.stream);
      vi.stubGlobal('navigator', {
        mediaDevices: { getUserMedia: open, getSupportedConstraints: () => ({ facingMode: true }) },
      });
      await call.setDevice('videoinput', 'front-camera');
      await call.startAgentCamera(confirm);
      liveReply('ready', { source: 'camera' });
      await settle();
      liveReply('ack', { source: 'camera' });
      await settle();
      expect(call.getState().copilotShare?.trackSid).toBe(publication.trackSid);

      await call.flipAgentCamera();
      await settle();
      const rearFacing = { facingMode: { exact: 'environment' } };
      expect(open).toHaveBeenLastCalledWith({ audio: false, video: rearFacing });
      expect(first.track.stop).toHaveBeenCalledOnce();
      expect(call.getState().cameraPreview).toBe(rear.stream);
      expect(call.getState().cameraFacing).toBe('environment');
      expect(call.getState().devices).toEqual({
        videoinput: deviceId,
        cameraFacingMode: deviceId ? undefined : 'environment',
      });
      expect(publishTrack).toHaveBeenCalledOnce();

      call.stopAgentVisualShare();
      expect(rear.track.stop).toHaveBeenCalledOnce();
      expect(call.getState().cameraPreview).toBeUndefined();
      rememberCallForResume(
        mx,
        { call, kind: 'agent', agentUserId: OTHER, origin: { roomId: '!origin:calls.test' } },
        1000
      );
      const resume = defined(takeCallResume(mx, 1500), 'the recorded call');
      expect(resume.camera).toBe(false);
      await call.leave();

      const restored = await cameraFixture(resume.devices);
      if (override) {
        await restored.call.setDevice('videoinput', override);
        expect(restored.call.getState().devices).toEqual({ videoinput: override });
      }
      await restored.call.startAgentCamera(new MouseEvent('click'));
      expect(open).toHaveBeenCalledTimes(2);
      expect(restored.publishTrack).not.toHaveBeenCalled();
      const nextId = 'd6a1ee66-cafe-44a3-8bc3-66458c6cc285';
      vi.mocked(crypto.randomUUID).mockReturnValue(nextId);
      Object.assign(restored.publication, {
        trackName: `mindroom.camera.v1:${nextId}`,
        trackSid: 'TR_next',
      });
      await restored.call.startAgentCamera(restored.confirm);
      expect(open).toHaveBeenCalledTimes(3);
      expect(open).toHaveBeenLastCalledWith({
        audio: false,
        video: preferredId ? { deviceId: { exact: preferredId } } : rearFacing,
      });
      expect(restored.call.getState().cameraPreview).toBe(reapproved.stream);
      expect(restored.call.getState().cameraFacing).toBe(
        preferredId ? actualFacing : 'environment'
      );
      if (!preferredId) {
        const reply = { source: 'camera', share_id: nextId, track_sid: 'TR_next' };
        restored.liveReply('ready', reply);
        await settle();
        restored.liveReply('ack', reply);
        await settle();
        await restored.call.flipAgentCamera();
        expect(open).toHaveBeenCalledTimes(4);
        expect(open).toHaveBeenLastCalledWith({
          audio: false,
          video: { facingMode: { exact: 'user' } },
        });
        expect(restored.call.getState().cameraPreview).toBe(backToFront.stream);
        expect(restored.call.getState().cameraFacing).toBe('user');
        expect(restored.call.getState().copilotShare?.trackSid).toBe('TR_next');
      }
      expect(restored.publishTrack).toHaveBeenCalledOnce();
      await restored.call.leave();
      expect(reapproved.track.stop).toHaveBeenCalledOnce();
    }
  );

  it.each([false, true])(
    'does not publish when a restored exact facing is unsupported or contradicted (supported: %s)',
    async (supported) => {
      const { call, confirm, publishTrack, track } = await cameraFixture({
        cameraFacingMode: 'environment',
      });
      const wrongCamera = syntheticCamera('user');
      const open = vi.fn(async () => wrongCamera.stream);
      vi.stubGlobal('navigator', {
        mediaDevices: {
          getUserMedia: open,
          getSupportedConstraints: () => (supported ? { facingMode: true } : {}),
        },
      });

      await call.startAgentCamera(confirm);
      expect(open).toHaveBeenCalledTimes(supported ? 1 : 0);
      expect(wrongCamera.track.stop).toHaveBeenCalledTimes(supported ? 1 : 0);
      expect(track.stop).toHaveBeenCalledOnce();
      expect(call.getState().cameraPreview).toBeUndefined();
      expect(publishTrack).not.toHaveBeenCalled();
      expect(sendScreenConsent).not.toHaveBeenCalled();
      await call.leave();
    }
  );

  it('locks camera selection while opening or waiting for Ready and ACK', async () => {
    const { call, confirm, ctx, liveReply, publishTrack } = await cameraFixture();
    const first = syntheticCamera('user');
    const next = syntheticCamera('environment');
    const permission = pending<typeof first.stream>();
    const replacement = pending<typeof next.stream>();
    const open = vi
      .fn()
      .mockReturnValueOnce(permission.promise)
      .mockReturnValueOnce(replacement.promise);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: open } });
    await call.setDevice('videoinput', 'first-camera');
    const starting = call.startAgentCamera(confirm);
    await call.setDevice('videoinput', 'other-camera');
    expect(call.getState().devices.videoinput).toBe('first-camera');
    permission.resolve(first.stream);
    await starting;

    await call.setDevice('videoinput', 'other-camera');
    expect(call.getState().devices.videoinput).toBe('first-camera');
    expect(ctx.drawImage).not.toHaveBeenCalled();
    liveReply('ready', { source: 'camera' });
    await settle();
    expect(ctx.drawImage).toHaveBeenCalled();
    await call.setDevice('videoinput', 'other-camera');
    expect(call.getState().devices.videoinput).toBe('first-camera');
    expect(call.getState().cameraPreview).toBe(first.stream);
    expect(open).toHaveBeenCalledOnce();

    liveReply('ack', { source: 'camera' });
    await settle();
    const switching = call.setDevice('videoinput', 'other-camera');
    expect(open).toHaveBeenLastCalledWith({
      audio: false,
      video: { deviceId: { exact: 'other-camera' } },
    });
    expect(call.getState().devices.videoinput).toBe('first-camera');
    replacement.resolve(next.stream);
    await switching;
    expect(call.getState().devices.videoinput).toBe('other-camera');
    expect(call.getState().cameraPreview).toBe(next.stream);
    expect(publishTrack).toHaveBeenCalledOnce();
    await call.leave();
  });

  it('releases a camera granted after Stop without publishing or sending consent', async () => {
    const { call, session, publishTrack, track } = await nativeFixture();
    const permission = pending<ReturnType<typeof syntheticCamera>['stream']>();
    const open = vi.fn(() => permission.promise);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: open } });
    session.setMemberships([
      membership(ME, DEVICE),
      membership(OTHER, OTHER_DEVICE, 1, { ...hint, 'io.mindroom.native_camera': true }),
    ]);
    const starting = call.startAgentCamera({ type: 'click', isTrusted: true } as Event);
    expect(open).toHaveBeenCalledOnce();
    call.stopAgentVisualShare();
    expect(track.stop).toHaveBeenCalledOnce();
    const camera = syntheticCamera('user');
    permission.resolve(camera.stream);
    await starting;
    expect(camera.track.stop).toHaveBeenCalledOnce();
    expect(call.getState().cameraPreview).toBeUndefined();
    expect(publishTrack).not.toHaveBeenCalled();
    expect(sendScreenConsent).not.toHaveBeenCalled();
    await call.leave();
  });

  function syntheticCamera(facingMode: string | undefined, deviceId?: string) {
    const track = Object.assign(inputTrack(deviceId ?? facingMode ?? 'camera'), {
      stop: vi.fn(),
      getSettings: () => ({ facingMode, deviceId }),
    });
    return { track, stream: { getVideoTracks: () => [track], getTracks: () => [track] } };
  }

  it('never turns the generic camera on in an agent call, even on join', async () => {
    const { call } = setup({ agentUserId: OTHER, video: true });
    await call.join();
    await call.setCamera(true);
    expect(onlyMediaRoom().localParticipant.setCameraEnabled).not.toHaveBeenCalled();
    expect(call.getResumeInputs().camera).toBe(false);
    await call.leave();
  });

  it('waits for the pinned peer, an encrypted publication and the installed local key before a fresh click', async () => {
    const { call, session, media, pair, participant, capture, ack } = await fixture();
    const observed = vi.fn(() => call.getState().copilotWaiting);
    const unsubscribe = call.subscribe(observed);
    media.remoteParticipants.delete(OTHER_IDENTITY);
    session.setMemberships(pair.slice(0, 1));
    expect(observed).toHaveLastReturnedWith(true);
    await call.setScreenShare(true);
    expect(call.getState().copilotStatus).toBeUndefined();
    expect(capture.start).not.toHaveBeenCalled();

    const audio = [...participant.trackPublications];
    participant.trackPublications.clear();
    media.remoteParticipants.set(OTHER_IDENTITY, participant);
    media.emit('ParticipantConnected', participant);
    session.setMemberships(pair);
    const installed = pending();
    Object.assign(defined(media.options.encryption?.keyProvider, 'key provider'), {
      setParticipantKey: () => installed.promise,
    });
    emitKey(session, 7, 0, joinedAs(session), OWN_IDENTITY);
    for (const [sid, pub] of audio) participant.trackPublications.set(sid, pub);
    media.emit('TrackPublished', audio[0]?.[1], participant);
    expect(call.getState().copilotWaiting).toBe(true);
    installed.resolve();
    await settle();
    expect(observed).toHaveLastReturnedWith(false);
    expect(capture.start).not.toHaveBeenCalled();

    participant.trackPublications.clear();
    media.emit('TrackUnpublished', audio[0]?.[1], participant);
    expect(observed).toHaveLastReturnedWith(true);
    media.emit('Reconnecting');
    expect(call.getState()).toMatchObject({ phase: 'reconnecting', copilotWaiting: false });
    media.emit('Reconnected');
    expect(call.getState()).toMatchObject({ phase: 'connected', copilotWaiting: true });
    for (const [sid, pub] of audio) participant.trackPublications.set(sid, pub);
    media.emit('TrackPublished', audio[0]?.[1], participant);
    expect(observed).toHaveLastReturnedWith(false);
    await call.setScreenShare(true);
    ack();
    await settle();
    expect(call.getState().screenShare).toBe(true);
    expect(capture.start).toHaveBeenCalledExactlyOnceWith({ agentId: OTHER, mediaE2EE: true });
    expect(media.localParticipant.setScreenShareEnabled).not.toHaveBeenCalled();
    unsubscribe();
    await call.leave();
  });

  it('holds an early LiveKit agent through invitation and RTC echoes, but not rejection', async () => {
    const { call, session, media, pair, participant, capture, roomEvents } = await fixture(
      false,
      undefined,
      false
    );
    let membership = 'invite';
    let joined = 1;
    let invited = 1;
    Object.assign(call.room, {
      getMember: () => ({ membership }),
      getJoinedMemberCount: () => joined,
      getInvitedMemberCount: () => invited,
    });
    media.remoteParticipants.clear();
    session.setMemberships(pair.slice(0, 1));
    expect(call.getState().copilotWaiting).toBe(true);
    media.remoteParticipants.set(OTHER_IDENTITY, participant);
    media.emit('ParticipantConnected', participant);
    expect(call.getState().copilotWaiting).toBe(true);
    await call.setScreenShare(true);
    expect(capture.start).not.toHaveBeenCalled();
    expect(call.getState().copilotStatus).toBeUndefined();
    invited = 2;
    roomEvents.emit('RoomState.members');
    expect(call.getState().copilotWaiting).toBe(false);
    invited = 0;
    membership = 'leave';
    roomEvents.emit('RoomState.members');
    expect(call.getState().copilotWaiting).toBe(false);
    membership = 'invite';
    invited = 1;
    session.setMemberships(pair);
    expect(call.getState().copilotWaiting).toBe(true);
    await call.setScreenShare(true);
    expect(capture.start).not.toHaveBeenCalled();
    membership = 'join';
    joined = 2;
    roomEvents.emit('RoomState.members');
    expect(call.getState().copilotWaiting).toBe(false);
    expect(capture.start).not.toHaveBeenCalled();
    await call.setScreenShare(true);
    expect(capture.start).toHaveBeenCalledExactlyOnceWith({ agentId: OTHER, mediaE2EE: false });
    await call.leave();
  });

  it.each([
    [false, CAROL_IDENTITY, false],
    [false, `${OTHER}:`, false],
    [true, `${OTHER}:TABLET`, false],
    [true, OTHER_IDENTITY, true],
  ] as const)(
    'rejects conflicting LiveKit evidence before RTC echoes (pinned: %s, identity: %s, E2EE: %s)',
    async (pinned, identity, encrypted) => {
      const { call, session, media, pair, capture } = await fixture(false, undefined, pinned);
      media.remoteParticipants.clear();
      session.setMemberships(pair.slice(0, 1));
      expect(call.getState().copilotWaiting).toBe(true);
      const { participant } = remoteDevice(media, identity, encrypted);
      media.emit('ParticipantConnected', participant);
      expect(call.getState().copilotWaiting).toBe(false);
      await call.setScreenShare(true);
      expect(call.getState().copilotStatus).toBe('unavailable');
      expect(capture.start).not.toHaveBeenCalled();
      await call.leave();
    }
  );

  it('does not call mixed encryption or a device that already left a startup delay', async () => {
    const { call, session, media, pair, participant, capture, roomEvents, rules } = await fixture();
    session.setMemberships(pair);
    expect(call.getState().copilotWaiting).toBe(true);
    participant.trackPublications.set('wrong', { isEncrypted: false });
    media.emit('ParticipantEncryptionStatusChanged', false, participant);
    expect(call.getState().copilotWaiting).toBe(false);
    participant.trackPublications.delete('wrong');
    media.emit('TrackUnpublished', { isEncrypted: false }, participant);
    expect(call.getState().copilotWaiting).toBe(true);
    rules.mockReturnValueOnce({ join_rule: 'public' });
    roomEvents.emit('RoomState.events');
    expect(call.getState().copilotWaiting).toBe(false);
    session.setMemberships([...pair, membership(ME, 'TABLET')]);
    session.setMemberships(pair);
    await installShareKey(session);
    expect(call.getState().copilotWaiting).toBe(false);
    await call.setScreenShare(true);
    expect(call.getState().copilotStatus).toBe('unavailable');
    expect(capture.start).not.toHaveBeenCalled();
    await call.leave();
  });

  it.each(['no-windows', 'unverified'] as const)(
    'keeps the %s preflight notice whichever of ready or Stop wins',
    async (reason) => {
      const { call, session, capture, publishTrack } = await fixture();
      await installShareKey(session);
      for (const stopFirst of [true, false]) {
        const picker = pending<DesktopResult<boolean>>();
        capture.ready.mockReturnValueOnce(picker.promise);
        const sharing = call.setScreenShare(true);
        await settle();
        const stop = defined(capture.onStop.mock.calls.at(-1), 'stop listener')[0];
        stop('other', reason);
        expect(call.getState().copilotStatus).toBe('selecting');
        if (stopFirst) stop(shareId, reason);
        picker.resolve({ ok: false, code: stopFirst ? 'NOT_READY' : reason });
        await sharing;
        if (!stopFirst) stop(shareId, true);
        expect(call.getState().copilotStatus).toBe(reason);
      }
      expect(capture.start).toHaveBeenCalledTimes(2);
      expect(capture.stop).toHaveBeenCalledTimes(2);
      expect(publishTrack).not.toHaveBeenCalled();
      expect(capture.frame).not.toHaveBeenCalled();
      expect(sendScreenConsent).not.toHaveBeenCalled();
      await call.leave();
    }
  );

  it('shares without media E2EE, requires the signed ACK and a separate opt-in, then stops both', async () => {
    const request = vi
      .fn<LiveDesktopBridge['request']>()
      .mockResolvedValue({ ok: true, value: undefined });
    const listen = vi.fn<LiveDesktopBridge['listen']>(() => vi.fn());
    const { call, media, capture, participant, ack, envelope, track } = await fixture(false, {
      request,
      listen,
    });
    const publishData = vi.fn(async () => undefined);
    Object.assign(media.localParticipant, { publishData });
    await call.setScreenShare(true);
    expect(capture.start).toHaveBeenCalledWith({ agentId: OTHER, mediaE2EE: false });
    expect(media.setE2EEEnabled).not.toHaveBeenCalled();
    expect(media.localParticipant.setScreenShareEnabled).not.toHaveBeenCalled();
    ack({}, { ...envelope, senderDevice: 'OTHER' });
    await settle();
    call.setLiveDesktop(true);
    expect(call.getState().copilotShare).toBeUndefined();
    ack();
    await settle();
    expect(call.getState().screenShare).toBe(true);
    expect(request).not.toHaveBeenCalled();
    call.setLiveDesktop(true);
    await settle();
    expect(call.getState().liveDesktop?.state).toBe('on');
    const topic = 'mindroom.desktop.live.v1';
    const packet = 'YWJj';
    const data = new TextEncoder().encode(JSON.stringify({ v: 1, share_id: shareId, packet }));
    const emit = (mode?: number) =>
      media.emit('DataReceived', data, participant, 0, topic, mode, OTHER_IDENTITY);
    emit(1);
    emit();
    expect(request).toHaveBeenCalledOnce();
    emit(0);
    expect(request).toHaveBeenLastCalledWith({ kind: 'packet', shareId, packet });
    const reply = defined(listen.mock.calls[0], 'listener')[0];
    reply({ shareId, packet });
    await settle();
    expect(publishData).toHaveBeenCalledExactlyOnceWith(data, {
      destinationIdentities: [OTHER_IDENTITY],
      reliable: true,
      topic,
    });
    await call.setScreenShare(false);
    emit(0);
    reply({ shareId, packet });
    expect(publishData).toHaveBeenCalledOnce();
    expect(request).toHaveBeenLastCalledWith({ kind: 'stop', shareId });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(vi.mocked(sendScreenConsent).mock.calls.map(([, c]) => [c.active, c.mediaE2EE])).toEqual(
      [
        [true, false],
        [false, false],
      ]
    );
    await call.leave();
  });

  it('checks trust again after initial device discovery, then revokes on later changes', async () => {
    const { call, signed, events, track, ack } = await fixture(false);
    signed.mockImplementationOnce(async () => {
      events.emit(CryptoEvent.DevicesUpdated, [OTHER]);
      events.emit(CryptoEvent.UserTrustStatusChanged, OTHER);
      return { signedByOwner: true };
    });
    await call.setScreenShare(true);
    ack();
    await settle();
    expect(call.getState().screenShare).toBe(true);
    events.emit(CryptoEvent.DevicesUpdated, [OTHER]);
    expect(track.stop).toHaveBeenCalledOnce();
    await call.leave();
  });

  it.each(['empty', 'mixed', 'local', 'media', 'room', 'screen', 'unsigned', 'changed'])(
    'refuses a non-E2EE share with conflicting or missing evidence: %s',
    async (problem) => {
      const { call, participant, media, publication, capture, signed, getIdentityKey } =
        await fixture(false);
      if (problem === 'empty') participant.trackPublications.clear();
      if (problem === 'mixed') participant.trackPublications.set('other', { isEncrypted: true });
      if (problem === 'local') Object.assign(media.localParticipant, { isE2EEEnabled: true });
      if (problem === 'media') Object.assign(media, { isE2EEEnabled: true });
      if (problem === 'room') vi.spyOn(call.room, 'hasEncryptionStateEvent').mockReturnValue(true);
      if (problem === 'screen') publication.isEncrypted = true;
      if (problem === 'changed') getIdentityKey.mockReturnValueOnce('old-key');
      if (problem === 'unsigned') signed.mockResolvedValue({ signedByOwner: false });
      await call.setScreenShare(true);
      expect(sendScreenConsent).not.toHaveBeenCalled();
      expect(capture.frame).not.toHaveBeenCalled();
      expect(media.localParticipant.setScreenShareEnabled).not.toHaveBeenCalled();
      await call.leave();
    }
  );

  it.each([true, false])('revokes on a microphone mode change (E2EE: %s)', async (encrypted) => {
    const { call, session, media, mic, ack, track } = await fixture(encrypted);
    if (encrypted) emitKey(session, 7, 0, joinedAs(session), OWN_IDENTITY);
    await settle();
    await call.setScreenShare(true);
    ack();
    await settle();
    expect(call.getState().screenShare).toBe(true);
    mic.isEncrypted = !encrypted;
    media.emit('TrackUnmuted', mic);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(call.getState().screenShare).toBe(false);
    await call.leave();
  });

  it.each([undefined, {}, { join_rule: ['invite'] }, { join_rule: 'public' }])(
    'rejects agent sharing without explicit invite-only rules: %j',
    async (content) => {
      const { call, session, media, capture, rules } = await fixture();
      await installShareKey(session);
      rules.mockReturnValue(content);
      await call.setScreenShare(true);
      expect(capture.start).not.toHaveBeenCalled();
      expect(media.localParticipant.setScreenShareEnabled).not.toHaveBeenCalled();
      expect(call.getState().phase).toBe('connected');
      await call.leave();
    }
  );

  it('revokes sharing immediately when the two-person call stops being invite-only', async () => {
    const { call, session, ack, rules, roomEvents, track, media } = await fixture();
    await installShareKey(session);
    await call.setScreenShare(true);
    ack();
    await settle();
    expect(call.getState().copilotShare).toBeDefined();
    rules.mockReturnValue({ join_rule: 'public' });
    roomEvents.emit(RoomStateEvent.Events);
    expect(call.getState().copilotShare).toBeUndefined();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(media.disconnect).not.toHaveBeenCalled();
    await call.leave();
  });

  it('stops an existing generic share even if the room acquires an agent marker', async () => {
    const { call, room } = setup();
    await call.join();
    await call.setScreenShare(true);
    Object.assign(room, {
      currentState: {
        getStateEvents: () => ({ getContent: () => ({ agent_user_id: OTHER }) }),
      },
    });
    await call.setScreenShare(false);
    expect(onlyMediaRoom().localParticipant.setScreenShareEnabled).toHaveBeenLastCalledWith(
      false,
      expect.anything()
    );
    await call.leave();
  });

  it.each(['during', 'after'])(
    'never resends a screen key to a device joining %s sharing',
    async (when) => {
      const { call, session, pair, media, ack } = await fixture();
      expect(session.join.mock.calls[0]?.[2]).toMatchObject({ keyRotationGracePeriodMs: 0 });
      await installShareKey(session);
      await call.setScreenShare(true);
      ack();
      await settle();
      expect(call.getState().copilotShare).toBeDefined();
      // Include a normal rotation while sharing and replay of that key after Stop.
      emitKey(session, 9, 1, joinedAs(session), OWN_IDENTITY);
      await settle();
      if (when === 'after') await call.setScreenShare(false);
      const newcomer = membership(ME, 'TABLET');
      const identity = `${ME}:TABLET`;
      remoteDevice(media, identity);
      if (when === 'after') session.setMemberships([...pair, newcomer]);
      media.emit('ParticipantConnected', media.remoteParticipants.get(identity));
      if (when === 'during') session.setMemberships([...pair, newcomer]);
      emitKey(session, 9, 1, joinedAs(session), OWN_IDENTITY);
      emitKey(session, 5, 0, newcomer, identity);
      const sent = () =>
        vi.mocked(sendCallKey).mock.calls.filter(([, args]) => args.to.deviceId === 'TABLET');
      expect(sent()).toHaveLength(0);
      emitKey(session, 8, 2, joinedAs(session), OWN_IDENTITY);
      expect(sent().map(([, args]) => args.keyIndex)).toEqual([2]);
      await call.leave();
    }
  );

  it('grants new voice SIDs, never consent-owned video, to other agent call devices', async () => {
    const { call, session, media, publication } = await fixture();
    const local = media.localParticipant;
    local.trackPublications.clear();
    local.trackPublications.set('screen_share', publication);
    const peers = [membership(ME, 'TABLET'), membership(OTHER, 'REPLACEMENT')];
    session.setMemberships([membership(ME, DEVICE), ...peers]);
    const publish = (source: string, trackSid: string) => {
      const pub = { ...inputPublication(source), trackSid };
      local.trackPublications.set(source, pub);
      media.emit('LocalTrackPublished', pub);
    };
    const expectAllowed = (...allowedTrackSids: string[]) => {
      for (const peer of peers) {
        expect(local.setTrackSubscriptionPermissions.mock.lastCall?.[1]).toContainEqual({
          participantIdentity: `${peer.userId}:${peer.deviceId}`,
          allowAll: false,
          allowedTrackSids,
        });
      }
    };
    expectAllowed();
    publish('microphone', 'TR_mic');
    expectAllowed('TR_mic');
    publish('camera', 'TR_cam');
    expectAllowed('TR_mic');
    publish('microphone', 'TR_new');
    expectAllowed('TR_new');
    await call.leave();
  });

  it('does not reuse a call key after a third device has left the roster', async () => {
    const { call, session, pair, capture } = await fixture();
    session.setMemberships([...pair, membership(ME, 'TABLET')]);
    emitKey(session, 7, 0, joinedAs(session), OWN_IDENTITY);
    session.setMemberships(pair);
    await settle();
    await call.setScreenShare(true);
    expect(capture.start).not.toHaveBeenCalled();
    expect(call.getState().copilotStatus).toBe('unavailable');
    await call.leave();
  });

  it('stops while publishing and retires a late SID without requesting a frame or consenting', async () => {
    const { call, session, publication, publishTrack, capture, track, unpublishTrack } =
      await fixture();
    await installShareKey(session);
    const late = pending<typeof publication>();
    publishTrack.mockReturnValueOnce(late.promise);
    const sharing = call.setScreenShare(true);
    await settle();
    expect(publishTrack).toHaveBeenCalledOnce();
    await call.setScreenShare(false);
    expect(track.stop).toHaveBeenCalledOnce();
    const picker = pending<DesktopResult<boolean>>();
    capture.ready.mockReturnValueOnce(picker.promise);
    const retry = call.setScreenShare(true);
    await settle();
    late.resolve(publication);
    await sharing;
    expect(call.getState().copilotStatus).toBe('selecting');
    picker.resolve({ ok: true, value: false });
    await retry;
    expect(unpublishTrack).toHaveBeenCalledOnce();
    expect(capture.frame).not.toHaveBeenCalled();
    expect(sendScreenConsent).not.toHaveBeenCalled();
    await call.leave();
  });

  it('requires positive peer encryption at admission and on every retry', async () => {
    const { call, session, media, participant, capture } = await fixture();
    await installShareKey(session);
    participant.trackPublications.set('extra', { isEncrypted: false });
    await call.setScreenShare(true);
    expect(capture.start).not.toHaveBeenCalled();
    participant.trackPublications.delete('extra');
    await call.setScreenShare(true);
    await settle();
    expect(capture.start).toHaveBeenCalledOnce();
    participant.trackPublications.set('extra', { isEncrypted: false });
    media.emit('TrackPublished');
    expect(call.getState().copilotStatus).toBe('stopped');
    await call.setScreenShare(true);
    expect(capture.start).toHaveBeenCalledOnce();
    await call.leave();
  });

  it('rejects a media-only intruder even when its device has no Matrix membership', async () => {
    const { call, session, capture, media } = await fixture();
    await installShareKey(session);
    remoteDevice(media, CAROL_IDENTITY);
    await call.setScreenShare(true);
    expect(capture.start).not.toHaveBeenCalled();
    await call.leave();
  });

  it('consents to one encrypted SID, sends only safe frames, and revokes before allowing a broader roster', async () => {
    const {
      call,
      session,
      mx,
      media,
      pair,
      track,
      ctx,
      capture,
      publishTrack,
      unpublishTrack,
      ack,
    } = await fixture();
    await installShareKey(session);
    const wait = pending();
    vi.mocked(sendScreenConsent).mockReturnValueOnce(wait.promise);
    const sharing = call.setScreenShare(true);
    await settle();
    expect(capture.start).toHaveBeenCalledWith({ agentId: OTHER, mediaE2EE: true });
    expect(publishTrack).toHaveBeenCalledWith(
      track,
      expect.objectContaining({
        source: 'screen_share',
        name: `mindroom.screen.v1:${shareId}`,
        videoCodec: 'h264',
        simulcast: false,
      })
    );
    expect(capture.frame).not.toHaveBeenCalled();
    expect(call.getState().copilotShare).toBeUndefined();
    wait.resolve();
    await sharing;
    await settle();
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    expect(call.getState().copilotShare).toBeUndefined();
    expect(call.getState()).toMatchObject({ screenShare: false, copilotStatus: 'publishing' });
    ack();
    await settle();
    expect(call.getState().copilotShare).toEqual({
      shareId,
      trackSid: 'TR_screen',
      agentUserId: OTHER,
      agentDeviceId: OTHER_DEVICE,
    });
    session.setMemberships([...pair, membership(ME, 'OTHER_DEVICE')]);
    expect(call.getState().copilotShare).toBeUndefined();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(capture.stop).toHaveBeenCalledWith(shareId);
    expect(unpublishTrack).toHaveBeenCalledOnce();
    expect(media.disconnect).not.toHaveBeenCalled();
    expect(
      media.localParticipant.setTrackSubscriptionPermissions.mock.lastCall?.[1]
    ).not.toContainEqual({ participantIdentity: `${ME}:OTHER_DEVICE`, allowAll: true });
    expect(
      vi
        .mocked(sendScreenConsent)
        .mock.calls.map(([client, args]) => [client === mx, args.active, args.mediaE2EE])
    ).toEqual([
      [true, true, true],
      [true, false, true],
    ]);
    await call.leave();
  });

  it.each(['old shell', 'different member', 'malformed', 'added late', 'withdrawn'])(
    'rejects a native selection without a current offer: %s',
    async (why) => {
      const { call, session, capture, publishTrack } = await fixture(false);
      const announce = (peer?: Record<string, unknown>, own?: Record<string, unknown>) =>
        session.setMemberships([
          membership(ME, DEVICE, 1, own),
          membership(OTHER, OTHER_DEVICE, 1, peer),
        ]);
      const offered = why === 'withdrawn';
      if (why !== 'old shell') Object.assign(capture, { nativeVideo: true });
      if (offered || why === 'old shell') announce(hint);
      if (why === 'different member') announce(undefined, hint);
      if (why === 'malformed') announce({ 'io.mindroom.native_video': 'true' });
      const picker = pending<DesktopResult<typeof mode>>();
      capture.ready.mockReturnValueOnce(picker.promise);
      const sharing = call.setScreenShare(true);
      await settle();
      if (why === 'added late') announce(hint);
      if (offered) announce(); // Same member and created_ts, but the flag is gone.
      picker.resolve({ ok: true, value: mode });
      await sharing;
      expect(sendScreenConsent).not.toHaveBeenCalled();
      expect(publishTrack).not.toHaveBeenCalled();
      expect(capture.frame).not.toHaveBeenCalled();
      expect(capture.stop).toHaveBeenCalledExactlyOnceWith(shareId);
      expect(capture.start).toHaveBeenCalledExactlyOnceWith({
        agentId: OTHER,
        mediaE2EE: false,
        ...(offered && { nativeVideo: true }),
      });
      await call.leave();
    }
  );

  it('shares stills with a strict legacy shell even if the peer advertises native video', async () => {
    const { call, session, capture, ack } = await fixture(false);
    session.setMemberships([membership(ME, DEVICE), membership(OTHER, OTHER_DEVICE, 1, hint)]);
    capture.ready.mockResolvedValueOnce({ ok: true, value: true });
    await call.setScreenShare(true);
    expect(capture.start).toHaveBeenCalledExactlyOnceWith({ agentId: OTHER, mediaE2EE: false });
    expect(vi.mocked(sendScreenConsent).mock.lastCall?.[1]).not.toHaveProperty('mode');
    ack();
    await settle();
    expect(call.getState().screenShare).toBe(true);
    await call.leave();
  });

  it('does not send native Start if the offer disappears while publishing the blank track', async () => {
    const { call, session, capture, publication, publishTrack, unpublishTrack, pair } =
      await fixture(false);
    Object.assign(capture, { nativeVideo: true });
    session.setMemberships([membership(ME, DEVICE), membership(OTHER, OTHER_DEVICE, 1, hint)]);
    capture.ready.mockResolvedValueOnce({ ok: true, value: mode });
    const late = pending<typeof publication>();
    publishTrack.mockReturnValueOnce(late.promise);
    const sharing = call.setScreenShare(true);
    await settle();
    expect(publishTrack).toHaveBeenCalledOnce();
    session.setMemberships(pair);
    onlyMediaRoom().localParticipant.trackPublications.set('screen_share', publication);
    late.resolve(publication);
    await sharing;
    expect(sendScreenConsent).not.toHaveBeenCalled();
    expect(capture.frame).not.toHaveBeenCalled();
    expect(capture.stop).toHaveBeenCalledExactlyOnceWith(shareId);
    expect(unpublishTrack).toHaveBeenCalledExactlyOnceWith(publication.track);
    await call.leave();
  });

  async function nativeFixture(encrypted = false) {
    const f = await fixture(encrypted);
    Object.assign(f.capture, { nativeVideo: true });
    f.session.setMemberships([membership(ME, DEVICE), membership(OTHER, OTHER_DEVICE, 1, hint)]);
    return f;
  }

  it('keeps whole-display live video blank until pinned readiness and activates only after an ACK and a sent frame', async () => {
    const { call, session, ack, liveReply, envelope, track, ctx, capture, signed, media } =
      await nativeFixture(true);
    await installShareKey(session);
    capture.ready.mockResolvedValueOnce({ ok: true, value: { mode, kind: 'display' } });
    const sent = pending();
    vi.mocked(sendScreenConsent).mockReturnValueOnce(sent.promise);
    const share = call.setScreenShare(true);
    await settle();
    expect(capture.start).toHaveBeenCalledExactlyOnceWith({
      agentId: OTHER,
      mediaE2EE: true,
      nativeVideo: true,
    });
    expect(sendScreenConsent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ mode, active: true }),
      expect.any(Function)
    );
    liveReply('ack'); // The positive ACK is not a readiness message.
    ack(); // Legacy ACK cannot authorize native viewing.
    for (const fields of [
      { mode: 'stills' },
      { mode: undefined },
      { v: 1 },
      { active: false },
      { active: 1 },
      { track_sid: 'TR_old' },
      { share_id: 'old' },
      { room_id: '!other:test' },
      { device_id: DEVICE },
      { media_e2ee: false },
      { extra: true },
    ])
      liveReply('ready', fields);
    liveReply('ready', {}, null);
    liveReply('ready', {}, { ...envelope, senderDevice: 'other' });
    liveReply('ready', {}, { ...envelope, senderCurve25519KeyBase64: 'wrong' });
    await settle();
    expect(capture.frame).not.toHaveBeenCalled();
    expect(track.requestFrame).not.toHaveBeenCalled();
    const trust = pending<{ signedByOwner: boolean }>();
    signed.mockReturnValueOnce(trust.promise);
    liveReply('ready');
    liveReply('ready');
    await settle();
    expect(capture.frame).not.toHaveBeenCalled();
    trust.resolve({ signedByOwner: true });
    await settle();
    expect(capture.frame).not.toHaveBeenCalled(); // Even pinned readiness waits for the Start send.
    const frame = pending<{ ok: true; value: string }>();
    capture.frame.mockReturnValueOnce(frame.promise);
    sent.resolve();
    await share;
    liveReply('ready');
    await settle();
    expect(capture.frame).toHaveBeenCalledExactlyOnceWith(shareId);
    expect(call.getState()).toMatchObject({ screenShare: false, copilotStatus: 'publishing' });
    liveReply('ack');
    await settle();
    expect(call.getState().screenShare).toBe(false);
    expect(track.requestFrame).not.toHaveBeenCalled();
    frame.resolve({ ok: true, value: btoa('synthetic sample') });
    await settle();
    expect(ctx.drawImage).toHaveBeenCalledOnce();
    expect(track.requestFrame).toHaveBeenCalledOnce();
    expect(call.getState().copilotShare).toEqual({
      shareId,
      trackSid: 'TR_screen',
      agentUserId: OTHER,
      agentDeviceId: OTHER_DEVICE,
    });
    expect(call.getState().visualSource).toBe('display');
    await call.setScreenShare(false);
    expect(sendScreenConsent).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ mode, active: false })
    );
    expect(media.disconnect).not.toHaveBeenCalled();
    await call.leave();
  });

  it.each([false, true])('reports a pinned native refusal (already active: %s)', async (active) => {
    const { call, capture, liveReply, envelope, track } = await nativeFixture();
    capture.ready.mockResolvedValueOnce({ ok: true, value: mode });
    await call.setScreenShare(true);
    if (active) {
      liveReply('ready');
      await settle();
      liveReply('ack');
      await settle();
      expect(call.getState().screenShare).toBe(true);
    }
    liveReply('ack', { active: false }, { ...envelope, senderDevice: 'other' });
    expect(track.stop).not.toHaveBeenCalled();
    liveReply('ack', { active: false });
    expect(call.getState()).toMatchObject({
      screenShare: false,
      copilotStatus: active ? 'agent' : 'live-unconfirmed',
    });
    expect(track.stop).toHaveBeenCalledOnce();
    if (!active) expect(capture.frame).not.toHaveBeenCalled();
    await call.leave();
  });

  it('does not activate a live sample with a legacy or malformed acknowledgement', async () => {
    const { call, capture, ack, liveReply, envelope, track } = await nativeFixture();
    capture.ready.mockResolvedValueOnce({ ok: true, value: mode });
    await call.setScreenShare(true);
    liveReply('ready');
    await settle();
    expect(track.requestFrame).toHaveBeenCalledOnce();
    ack();
    liveReply('ack', { media_e2ee: false });
    liveReply('ack', { mode: 'stills' });
    liveReply('ack', {}, { ...envelope, senderDevice: 'other' });
    await settle();
    expect(call.getState().screenShare).toBe(false);
    liveReply('ack');
    await settle();
    expect(call.getState().screenShare).toBe(true);
    await call.leave();
  });

  it.each([
    [false, 'renderer'],
    [true, 'renderer'],
    [false, 'desktop'],
  ] as const)(
    'reports native startup timeout at the original deadline (ready: %s, first timer: %s)',
    async (ready, timer) => {
      const { call, capture, liveReply, track, unpublishTrack } = await nativeFixture();
      vi.useFakeTimers();
      capture.ready.mockResolvedValueOnce({ ok: true, value: mode });
      await call.setScreenShare(true);
      await vi.advanceTimersByTimeAsync(14_000);
      expect(capture.frame).not.toHaveBeenCalled();
      if (ready) liveReply('ready');
      if (timer === 'desktop') {
        // The helper's 15 seconds start at native selection, before renderer IPC resolves.
        await vi.advanceTimersByTimeAsync(999);
        capture.onStop.mock.calls[0]?.[0](shareId, 'live-timeout');
        expect(call.getState().copilotStatus).toBe('live-unconfirmed');
      } else await vi.advanceTimersByTimeAsync(1000);
      expect(capture.frame.mock.calls.length > 0).toBe(ready);
      expect(call.getState()).toMatchObject({
        screenShare: false,
        copilotStatus: 'live-unconfirmed',
      });
      expect(track.stop).toHaveBeenCalledOnce();
      expect(unpublishTrack).toHaveBeenCalledOnce();
      liveReply('ready');
      liveReply('ack');
      await vi.advanceTimersByTimeAsync(2000);
      expect(capture.start).toHaveBeenCalledOnce();
      const consents = vi.mocked(sendScreenConsent).mock.calls.map(([, c]) => c);
      const [start, ...retries] = consents.filter((c) => c.active);
      expect(start).toMatchObject({ mode, mediaE2EE: false });
      expect(retries.length).toBeGreaterThan(0);
      retries.forEach((retry) => expect(retry).toEqual(start));
      expect(consents.at(-1)).toEqual({ ...start, active: false });
      await call.leave();
    }
  );

  it('does not revive stopped viewing from delayed readiness or a replay into a new still share', async () => {
    const { call, capture, liveReply, publication, signed, track } = await nativeFixture();
    capture.ready.mockResolvedValueOnce({ ok: true, value: mode });
    await call.setScreenShare(true);
    const verifying = pending<{ signedByOwner: boolean }>();
    signed.mockReturnValueOnce(verifying.promise);
    liveReply('ready');
    await settle();
    await call.setScreenShare(false);
    verifying.resolve({ signedByOwner: true });
    await settle();
    expect(capture.frame).not.toHaveBeenCalled();
    const newId = '10f3405d-4bca-4531-bac9-17505bc8054e';
    capture.start.mockResolvedValueOnce({ ok: true, value: newId });
    publication.trackName = `mindroom.screen.v1:${newId}`;
    capture.ready.mockResolvedValueOnce({ ok: true, value: true });
    await call.setScreenShare(true); // A legacy boolean is still-only.
    liveReply('ready', { share_id: newId });
    liveReply('ack', { share_id: newId });
    await settle();
    expect(capture.frame).toHaveBeenCalledExactlyOnceWith(newId);
    expect(call.getState().screenShare).toBe(false);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(vi.mocked(sendScreenConsent).mock.lastCall?.[1]).not.toHaveProperty('mode');
    await call.leave();
  });

  it.each(['protected', 'rejected'])(
    'revokes live viewing on %s without emitting a slate or ending voice',
    async (why) => {
      const { call, capture, liveReply, track, ctx, media, unpublishTrack } = await nativeFixture();
      vi.useFakeTimers();
      capture.ready.mockResolvedValueOnce({ ok: true, value: mode });
      const firstSample = why === 'protected' ? 1 : 0;
      const frame = pending<{ ok: true; value: string }>();
      if (firstSample) capture.frame.mockResolvedValueOnce({ ok: true, value: btoa('visible') });
      capture.frame.mockReturnValueOnce(frame.promise);
      await call.setScreenShare(true);
      liveReply('ready');
      await vi.advanceTimersByTimeAsync(0);
      if (firstSample) {
        liveReply('ack');
        await vi.advanceTimersByTimeAsync(0);
        expect(call.getState().screenShare).toBe(true);
        await vi.advanceTimersByTimeAsync(250);
      }
      if (why === 'rejected') {
        media.localParticipant.trackPublications.delete('screen_share');
        liveReply('ack', { active: false });
        expect(call.getState().copilotStatus).toBe('live-unconfirmed');
      }
      frame.resolve({ ok: true, value: why === 'protected' ? '' : btoa('late') });
      await vi.advanceTimersByTimeAsync(0);
      expect(call.getState().copilotStatus).toBe(
        why === 'protected' ? 'protected' : 'live-unconfirmed'
      );
      expect(call.getState().screenShare).toBe(false);
      expect(ctx.drawImage).toHaveBeenCalledTimes(firstSample);
      expect(track.requestFrame).toHaveBeenCalledTimes(firstSample);
      expect(unpublishTrack).toHaveBeenCalledOnce();
      expect(media.disconnect).not.toHaveBeenCalled();
      await call.leave();
    }
  );

  it('never publishes to an unsigned device', async () => {
    const { call, session, signed, publishTrack, capture } = await fixture();
    await installShareKey(session);
    signed.mockResolvedValue({ signedByOwner: false });
    await call.setScreenShare(true);
    expect(call.getState().copilotStatus).toBe('agent');
    expect(publishTrack).not.toHaveBeenCalled();
    expect(capture.frame).not.toHaveBeenCalled();
    await call.leave();
  });

  it('only accepts a matching authenticated ACK and closes on terminal refusal', async () => {
    const { call, session, ack, envelope, track, events } = await fixture();
    await installShareKey(session);
    await call.setScreenShare(true);
    ack({}, null);
    ack({}, { ...envelope, senderDevice: 'OTHER' });
    ack({}, { ...envelope, senderCurve25519KeyBase64: 'wrong' });
    ack({}, { ...envelope, sender: ME }, ME);
    ack({ device_id: DEVICE });
    ack({ track_sid: 'TR_old' });
    ack({ room_id: '!other:test' });
    ack({ share_id: 'old' });
    ack({ v: 2 });
    ack({ more: true });
    await settle();
    expect(call.getState().copilotShare).toBeUndefined();
    ack();
    await settle();
    expect(call.getState().copilotShare).toBeDefined();
    ack({ active: false });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(events.listenerCount(ClientEvent.ReceivedToDeviceMessage)).toBe(0);
    ack();
    await settle();
    expect(call.getState().copilotShare).toBeUndefined();
    await call.leave();
  });

  it.each(['timeout', 'stop', 'ack', 'keys'])(
    'bounds identical consent retries until %s',
    async (end) => {
      const { call, session, capture, ack, events, track } = await fixture();
      await installShareKey(session);
      vi.useFakeTimers();
      await call.setScreenShare(true);
      const wait = pending();
      vi.mocked(sendScreenConsent).mockReturnValueOnce(wait.promise);
      await vi.advanceTimersByTimeAsync(6100);
      const starts = () =>
        vi.mocked(sendScreenConsent).mock.calls.filter(([, args]) => args.active);
      expect(starts()).toHaveLength(2);
      expect(starts()[1]?.[1]).toEqual(starts()[0]?.[1]);
      expect(call.getState().copilotShare).toBeUndefined();
      expect(capture.frame).toHaveBeenCalled();
      if (end === 'ack') ack();
      if (end === 'stop') await call.setScreenShare(false);
      if (end === 'keys') events.emit(CryptoEvent.DevicesUpdated, [OTHER]);
      await vi.advanceTimersByTimeAsync(8900);
      wait.resolve();
      await vi.advanceTimersByTimeAsync(2500);
      expect(starts()).toHaveLength(2);
      expect(starts()[1]?.[2]?.()).toBe(false);
      if (end === 'ack') {
        expect(call.getState().copilotShare).toBeDefined();
        await call.setScreenShare(false);
      } else {
        ack();
        await vi.advanceTimersByTimeAsync(1);
        expect(call.getState().copilotShare).toBeUndefined();
      }
      expect(track.stop).toHaveBeenCalledOnce();
      expect(capture.stop).toHaveBeenCalledOnce();
      vi.useRealTimers();
      await call.leave();
    }
  );

  it.each(['unencrypted', 'consent', 'protected', 'hud', 'signal', 'membership', 'encryption'])(
    'fails closed on %s without ending audio or automatically restarting',
    async (why) => {
      const { call, session, media, track, ctx, capture, publication } = await fixture();
      await installShareKey(session);
      if (why === 'unencrypted') publication.isEncrypted = false;
      if (why === 'consent')
        vi.mocked(sendScreenConsent).mockRejectedValueOnce(new Error('Olm failed'));
      if (why === 'protected') capture.frame.mockResolvedValueOnce({ ok: true, value: '' });
      // Hold decode across revocation: an in-flight safe reply cannot repaint a stopped track.
      const delayed = pending<ImageBitmap>();
      vi.mocked(createImageBitmap).mockReturnValueOnce(delayed.promise);
      await call.setScreenShare(true);
      if (why === 'hud') capture.onStop.mock.calls[0]?.[0](shareId, false);
      if (why === 'signal') media.emit('SignalReconnecting');
      if (why === 'membership') session.setMemberships([membership(ME, DEVICE)]);
      if (why === 'encryption') media.emit('EncryptionError');
      delayed.resolve({ close: vi.fn(), width: 640, height: 480 });
      await settle();
      if (why === 'protected') expect(call.getState().copilotStatus).toBe('protected');
      if (why === 'hud') expect(call.getState().copilotStatus).toBeUndefined();
      expect(call.getState().copilotShare).toBeUndefined();
      expect(track.stop).toHaveBeenCalled();
      expect(ctx.drawImage).not.toHaveBeenCalled();
      expect(media.disconnect).not.toHaveBeenCalled();
      expect(capture.start).toHaveBeenCalledOnce();
      await call.leave();
    }
  );
});
