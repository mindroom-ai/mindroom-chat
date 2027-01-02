import { createRoot } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import 'folds/dist/style.css';
import '@fontsource-variable/inter';
import '../../src/index.css';
import '../../src/app/i18n/i18n';
import { DarkTheme, LightTheme } from '../../src/app/theme/useTheme';
import { usePageZoom } from '../../src/app/theme/usePageZoom';
import { getSettings, setSettings } from '../../src/app/preferences/settings';
import { applyThemeToDom } from '../../src/app/theme/themeBootstrap';
import { ClientConfigProvider } from '../../src/app/config/useClientConfig';
import { MatrixClientProvider } from '../../src/app/matrix/hooks/useMatrixClient';
import { SpecVersionsProvider } from '../../src/app/matrix/hooks/useSpecVersions';
import { PowerLevelsContextProvider } from '../../src/app/matrix/hooks/usePowerLevels';
import { CallPanel } from '../../src/app/calls/CallPanel';
import { activeCallAtom } from '../../src/app/calls/callStore';
import type {
  CallParticipant,
  CallState,
  CallVideoTrack,
  RoomCall,
} from '../../src/app/calls/RoomCall';
import type { TranscriptLine } from '../../src/app/calls/transcription/api';
import {
  callTranscriptionAtom,
  liveTranscriptAtom,
} from '../../src/app/calls/transcription/transcriptionState';
import { FloatingCallWindow } from '../../src/app/calls/window/FloatingCallWindow';
import { callWindowStorageKey } from '../../src/app/calls/window/callWindowState';

// The call this device is in, joined in the floating call window with the live transcript shown
// inside it: the window, the call view and the transcript are the app's own, as the call window
// host renders them. No call service and no MindRoom: the call is a stand-in that only reports a
// connected state, and the transcript holds 40 made-up lines, as this device's transcriber would
// have read them, more than any layout shows at once.
// `width` and `height` set the starting size in px (400 by 480 by default).
// `group=true` adds callers, and `crowded=true` adds more to that group.
// `notices=true` stacks call notices, and `video=true` shows a stand-in video tile.
// `subtitle=two` gives the last line a short caption, and `subtitle=empty` starts before speech.
// `agent=true` makes Avery the agent and enables a synthetic camera through the consent sheet.
// `theme=dark` switches to the dark theme.
// `zoom` sets Page zoom in percent.

const params = new URLSearchParams(window.location.search);
applyThemeToDom(params.get('theme') === 'dark' ? DarkTheme : LightTheme);
if (params.has('zoom')) setSettings({ ...getSettings(), pageZoom: Number(params.get('zoom')) });

function FixturePageZoom() {
  usePageZoom();
  return null;
}

const ROOM_ID = '!standup-call:matrix.localhost';
const ME = '@robin:matrix.localhost';
const MEMBER = '@avery:matrix.localhost';
const agent = params.get('agent') === 'true';
const group = params.get('group') === 'true';
const notices = params.get('notices') === 'true';
const NAMES: Record<string, string> = {
  [ME]: 'Robin Reader',
  [MEMBER]: 'Avery Quinn',
  ...(group && {
    '@juno:matrix.localhost': 'Juno Park',
    '@marlowe:matrix.localhost': 'Marlowe Santos',
    '@indigo:matrix.localhost': 'Indigo Bell',
    '@sage:matrix.localhost': 'Sage Arden',
    '@remy:matrix.localhost': 'Remy Chen',
    '@beck:matrix.localhost': 'Beck Tan',
    '@jules:matrix.localhost': 'Jules Moss',
    '@arden:matrix.localhost': 'Arden Zuri',
    '@kit:matrix.localhost': 'Kit Amari',
    '@quinn:matrix.localhost': 'Quinn Ellis',
    ...(params.get('crowded') === 'true' &&
      Object.fromEntries(
        Array.from({ length: 12 }, (_, i) => [`@guest${i + 1}:matrix.localhost`, `Guest ${i + 1}`])
      )),
  }),
};

const client = createClient({ baseUrl: 'https://matrix.localhost', userId: ME });

const room = new Room(ROOM_ID, client, ME);
room.currentState.setStateEvents([
  new MatrixEvent({
    room_id: ROOM_ID,
    type: 'm.room.name',
    state_key: '',
    sender: ME,
    event_id: '$name',
    content: { name: 'Standup' },
  }),
  ...Object.entries(NAMES).map(
    ([userId, displayname], index) =>
      new MatrixEvent({
        room_id: ROOM_ID,
        type: 'm.room.member',
        state_key: userId,
        sender: userId,
        event_id: `$member${index}`,
        origin_server_ts: index,
        content: { membership: 'join', displayname },
      })
  ),
]);
room.recalculate();
client.store.storeRoom(room);

// Represents a video tile without a MediaStream, device or call service.
const fixtureVideo = {
  attach(element: HTMLVideoElement) {
    element.poster = `data:image/svg+xml,${encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 90"><path fill="#304d62" d="M0 0h160v90H0z"/><path fill="#7a9fac" d="M0 90l60-54 38 39 21-23 41 38z"/></svg>'
    )}`;
  },
  detach(element: HTMLVideoElement) {
    element.removeAttribute('poster');
  },
} as CallVideoTrack;

const participant = (userId: string, local: boolean): CallParticipant => ({
  key: `${userId}:DEVICE`,
  userId,
  deviceId: 'DEVICE',
  local,
  connected: true,
  speaking: false,
  microphone: true,
  video: params.get('video') === 'true' && userId === MEMBER ? fixtureVideo : undefined,
});

let state: CallState = {
  phase: 'connected',
  microphone: true,
  camera: false,
  screenShare: false,
  agentCameraAvailable: agent,
  sound: true,
  audioBlocked: notices,
  microphoneStopped: notices,
  cameraStopped: notices,
  devices: {},
  participants: Object.keys(NAMES).map((userId) => participant(userId, userId === ME)),
};

const ignore = async () => undefined;
const listeners = new Set<() => void>();
const update = (next: Partial<CallState>) => {
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
};

// An invented widescreen test card inside the app's own preview, without a device or permission.
const syntheticCamera = () => {
  const canvas = document.createElement('canvas');
  canvas.width = 160;
  canvas.height = 90;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Missing fixture canvas');
  const stream = canvas.captureStream();
  context.fillStyle = '#304d62';
  context.fillRect(0, 0, 160, 90);
  context.fillStyle = '#ffca80';
  context.beginPath();
  context.arc(121, 24, 12, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = '#7a9fac';
  context.beginPath();
  context.moveTo(0, 90);
  context.lineTo(60, 36);
  context.lineTo(98, 75);
  context.lineTo(119, 52);
  context.lineTo(160, 90);
  context.fill();
  return stream;
};

const call = {
  room,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  dismissStoppedInput(kind: Parameters<RoomCall['dismissStoppedInput']>[0]) {
    const flag = kind === 'microphone' ? 'microphoneStopped' : 'cameraStopped';
    update({ [flag]: false });
  },
  getState: () => state,
  async startAgentCamera() {
    update({
      visualSource: 'camera',
      visualMode: 'openai_live_video',
      cameraPreview: syntheticCamera(),
      cameraFacing: 'user',
      copilotShare: {
        agentUserId: MEMBER,
        agentDeviceId: 'DEVICE',
        shareId: 'fixture-camera',
        trackSid: 'fixture-track',
      },
    });
  },
  async flipAgentCamera() {
    update({ cameraFacing: state.cameraFacing === 'user' ? 'environment' : 'user' });
  },
  stopAgentVisualShare() {
    state.cameraPreview?.getTracks().forEach((track) => track.stop());
    update({
      visualSource: undefined,
      visualMode: undefined,
      cameraPreview: undefined,
      cameraFacing: undefined,
      copilotShare: undefined,
    });
  },
  setMicrophone: ignore,
  setCamera: ignore,
  setScreenShare: ignore,
  setSound: () => undefined,
  setDevice: ignore,
  resumeAudio: ignore,
} as unknown as RoomCall;

// Everyone may join the room's call: the panel shows no notice about who may.
const POWER_LEVELS = {
  users_default: 0,
  events_default: 0,
  state_default: 0,
  users: { [ME]: 100 },
};

// Each line names its number, so a spec can tell which ones show; every third one, the last among
// them, runs over several lines of text: more than the subtitle's two in a window up to 560 px
// wide, exactly two in a 900 px wide one.
const LINE_COUNT = 40;
const LONG_TEXT =
  'the release notes still need the migration steps, the screenshots and the list of fixed ' +
  'issues, and someone has to check the changelog against the merged pull requests before the ' +
  'release goes out on Friday.';
const lines: TranscriptLine[] = Array.from({ length: LINE_COUNT }, (_, index) => ({
  id: `line-${index + 1}`,
  callId: 'call-1',
  userId: index % 2 === 0 ? ME : MEMBER,
  saidAt: new Date(Date.UTC(2026, 10, 8, 9, 30, index)).toISOString(),
  seconds: 2,
  kind: 'speech',
  text:
    index === LINE_COUNT - 1 && params.get('subtitle') === 'two'
      ? 'The poster is ready. Bring the proofs tomorrow.'
      : `Line ${index + 1}: ${index % 3 === 0 ? LONG_TEXT : 'noted.'}`,
}));

const store = createStore();
store.set(
  activeCallAtom,
  agent ? { call, kind: 'agent', agentUserId: MEMBER } : { call, kind: 'room' }
);
store.set(callTranscriptionAtom, { roomId: ROOM_ID, status: 'transcribing' });
store.set(liveTranscriptAtom, {
  roomId: ROOM_ID,
  call: {
    id: 'call-1',
    roomId: ROOM_ID,
    rowEventId: '$row',
    startedAt: '2026-11-08T09:29:00Z',
    endedAt: null,
    members: [ME, MEMBER],
    pausedBy: null,
  },
  lines: params.get('subtitle') === 'empty' ? [] : lines,
  names: {},
});

declare global {
  interface Window {
    appendCallTranscriptLine: (text: string) => void;
  }
}

window.appendCallTranscriptLine = (text) => {
  const live = store.get(liveTranscriptAtom);
  const last = live?.lines.at(-1) ?? lines.at(-1);
  if (!live || last?.kind !== 'speech') throw new Error('Missing fixture speech');
  store.set(liveTranscriptAtom, {
    ...live,
    lines: [...live.lines, { ...last, id: `line-${live.lines.length + 1}`, text }],
  });
};

// The account's window, floating at the size asked for with the transcript switched on, as the
// window stores it.
localStorage.setItem(
  callWindowStorageKey(ME),
  JSON.stringify({
    mode: 'floating',
    rect: {
      x: 24,
      y: 24,
      width: Number(params.get('width') ?? 400),
      height: Number(params.get('height') ?? 480),
    },
    placedIn: { width: window.innerWidth, height: window.innerHeight },
    transcript: true,
  })
);

createRoot(document.getElementById('root')!).render(
  <Provider store={store}>
    <FixturePageZoom />
    <ClientConfigProvider value={{}}>
      <MatrixClientProvider value={client}>
        <SpecVersionsProvider value={{ versions: ['v1.10'] }}>
          <MemoryRouter>
            <PowerLevelsContextProvider value={POWER_LEVELS}>
              <FloatingCallWindow>
                <CallPanel room={room} onClose={() => undefined} />
              </FloatingCallWindow>
            </PowerLevelsContextProvider>
          </MemoryRouter>
        </SpecVersionsProvider>
      </MatrixClientProvider>
    </ClientConfigProvider>
  </Provider>
);
void document.fonts.ready.then(() => {
  document.body.dataset.fixtureReady = 'true';
});
