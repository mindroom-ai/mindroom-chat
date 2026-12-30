// @vitest-environment jsdom
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore, Provider } from 'jotai';
import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { CallRow } from './CallRow';
import { LiveTranscriptPanel } from './LiveTranscriptPanel';
import { TranscriptionControls } from './TranscriptionControls';
import { useLiveTranscript, type LiveTranscriptView } from './useLiveTranscript';
import { activeCallAtom, callPanelRoomAtom, type ActiveCall } from '../callStore';
import { callTranscriptionAtom, liveTranscriptAtom } from './transcriptionState';
import { openTranscriptPanel, transcriptPanelAtom, useTranscriptPanel } from './transcriptPanel';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import {
  clearCallWindowStore,
  focusHandOffAtom,
  getCallWindowSettingsAtom,
  minimizedSettings,
} from '../window/callWindowState';
import { CallWindowSizeContext, type CallWindowSize } from '../window/callWindowFrame';
import { WindowTranscript } from '../window/WindowTranscript';
import type { CallRowContent } from '../../matrix/protocol/callRow';
import type { CallPhase } from '../RoomCall';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { putSession, SESSION_STORE_KEY } from '../../matrix/session/sessions';
import { destinationNoticeAtom } from '../../navigation/destinationContext';
import {
  createUnsavedAnswers,
  UnsavedAnswersContext,
} from '../../navigation/unsavedMessageAnswers';
import type { LiveCall, TranscriptCall, TranscriptLine } from './api';
import type { pollLiveCall } from './liveCallPoll';

const ROOM_ID = '!room:example.org';
const VIEWER = '@ann:example.org';
const ROUTER = '@mindroom_router:example.org';
const BOB = '@bob:example.org';
const HOMESERVER = 'https://matrix.example.org';
const DEPLOYMENT = 'https://deployment.example.org';
const PUBLISHED = 'https://published.example.org';

const state = vi.hoisted(() => ({
  /** The room's MindRoom server, as the device knows it; none it can find. */
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  apiUrl: 'https://mindroom.example.org' as string | undefined,
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
  selectedRoom: '!room:example.org' as string | undefined,
  navigateRoom: vi.fn(),
  navigateRoomThread: vi.fn(),
  realPoll: false,
  /** Each time the row reads the live call. */
  polls: [] as Array<{
    client: Parameters<typeof pollLiveCall>[0];
    roomId: string;
    everyMs: number;
    signal: AbortSignal;
    onLive: (live: LiveCall) => void;
    /** Ends the reads, as MindRoom saying the room is not transcribed does. */
    finish: (outcome: 'not-transcribed') => void;
    /** The line the first read asks for the lines after. */
    after?: string;
  }>,
}));

vi.mock('../../computer/useRoomMindroomServer', async () => {
  const { directMindroomTransport } = await import('../../computer/mindroomTransport');
  return {
    useRoomMindroomServer: () => ({
      transport: directMindroomTransport(mx as never, state.apiUrl),
    }),
  };
});
vi.mock('./liveCallPoll', async (importOriginal) => {
  const { pollLiveCall } = await importOriginal<typeof import('./liveCallPoll')>();
  return {
    pollLiveCall: (...args: Parameters<typeof pollLiveCall>): ReturnType<typeof pollLiveCall> => {
      if (state.realPoll) return pollLiveCall(...args);
      const [client, roomId, everyMs, signal, onLive, , after] = args;
      return new Promise((finish) => {
        state.polls.push({ client, roomId, everyMs, signal, onLive, finish, after });
      });
    },
  };
});
vi.mock('../../navigation/useSelectedRoom', () => ({
  useSelectedRoom: () => state.selectedRoom,
}));
vi.mock('../../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({
    navigateRoom: state.navigateRoom,
    navigateRoomThread: state.navigateRoomThread,
  }),
}));
vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));

const NAMES: Record<string, string> = { [VIEWER]: 'Ann', [BOB]: 'Bob' };
/** Whether the room has loaded its member list; until it has, names carry their user ID. */
let membersLoaded = true;
const room = {
  roomId: ROOM_ID,
  getMember: (userId: string) =>
    NAMES[userId]
      ? { userId, name: NAMES[userId], rawDisplayName: NAMES[userId], getMxcAvatarUrl: () => null }
      : null,
  membersLoaded: () => membersLoaded,
  // The list stays unloaded for as long as a test wants it so.
  loadMembersIfNeeded: () => new Promise(() => undefined),
};
const mx = {
  getRoom: (roomId: string) => (roomId === ROOM_ID ? room : null),
  getSafeUserId: () => VIEWER,
  getUserId: () => VIEWER,
  mxcUrlToHttp: () => null,
  getHomeserverUrl: () => HOMESERVER,
  getDeviceId: () => 'DEVICE',
  getAccessToken: () => 'test-matrix-token',
  http: { authedRequest: async () => ({ access_token: 'test-openid-token' }) },
};
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mx }));

const ROW = new MatrixEvent({
  type: 'm.room.message',
  room_id: ROOM_ID,
  event_id: '$row',
  sender: ROUTER,
  origin_server_ts: 1,
  content: { msgtype: 'm.notice', body: 'Call started', 'io.mindroom.call': { call_id: 'call-1' } },
});

const LIVE: CallRowContent = { callId: 'call-1' };
const EXTERNAL_ROW: CallRowContent = {
  callId: 'meeting-1',
  source: 'external',
  appName: 'Example Talk',
};
const ENDED: CallRowContent = { callId: 'call-1', ended: { durationSeconds: 720 } };
const TRANSCRIBED: CallRowContent = {
  callId: 'call-1',
  ended: { durationSeconds: 720, transcriptEventId: '$notes' },
};

const CALL: TranscriptCall = {
  id: 'call-1',
  roomId: ROOM_ID,
  rowEventId: '$row',
  startedAt: '2026-11-07T09:29:00Z',
  endedAt: null,
  members: [BOB, VIEWER],
  pausedBy: null,
};

const withSpeech = (call: TranscriptCall, text: string, lineId = `${call.id}-line`): LiveCall => ({
  call,
  lines: [
    {
      id: lineId,
      callId: call.id,
      userId: BOB,
      speaker: call.source === 'external' ? 'others' : undefined,
      saidAt: call.startedAt,
      seconds: 2,
      kind: 'speech',
      text,
    },
  ],
  names: {},
});

const externalCall = (id: string, text: string, lineId?: string): LiveCall =>
  withSpeech({ ...CALL, id, source: 'external', appName: 'Example Talk' }, text, lineId);

/** The browser's word on whether the row is in view. */
let observed: { callback: IntersectionObserverCallback; target?: Element } | undefined;
class FakeIntersectionObserver {
  constructor(callback: IntersectionObserverCallback) {
    observed = { callback };
  }

  observe(target: Element) {
    if (observed) observed.target = target;
  }

  disconnect() {
    observed = undefined;
  }
}
const inView = (isIntersecting: boolean) =>
  act(() => {
    const { callback, target } = observed ?? {};
    if (!callback || !target) throw new Error('nothing observed');
    callback([{ target, isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver);
  });

const faces = () =>
  [...container.querySelectorAll('[data-call-row-member]')].map((face) =>
    face.getAttribute('aria-label')
  );

let container: HTMLDivElement;
let root: Root;
const unsavedAnswers = createUnsavedAnswers();

const render = (row: CallRowContent, store = createStore(), size: ScreenSize = 'Desktop') => {
  act(() => {
    root.render(
      <Provider store={store}>
        <ScreenSizeProvider value={size}>
          <UnsavedAnswersContext value={unsavedAnswers}>
            <CallRow mEvent={ROW} row={row} />
          </UnsavedAnswersContext>
        </ScreenSizeProvider>
      </Provider>
    );
  });
  return store;
};

/**
 * The row on the page and, once its call view shows (`size`), the floating window after the page,
 * as the app renders it: its handle, then the call's stage with its controls and the transcript.
 */
const renderBesideWindow = (store: ReturnType<typeof createStore>, size?: CallWindowSize) => {
  const callRoom = room as unknown as Room;
  act(() => {
    root.render(
      <Provider store={store}>
        <ScreenSizeProvider value="Desktop">
          <CallRow mEvent={ROW} row={LIVE} />
          {size && (
            <CallWindowSizeContext value={size}>
              <button type="button" data-call-window-handle="" />
              <WindowTranscript room={callRoom}>
                <TranscriptionControls room={callRoom} />
              </WindowTranscript>
            </CallWindowSizeContext>
          )}
        </ScreenSizeProvider>
      </Provider>
    );
  });
};

/** As in Room, the side panel mounts when the row opens it. */
function RoomTranscript() {
  const { open, close } = useTranscriptPanel(ROOM_ID);
  return open ? <LiveTranscriptPanel room={room as unknown as Room} onClose={close} /> : null;
}

const renderExternal = (
  store: ReturnType<typeof createStore>,
  row = EXTERNAL_ROW,
  apiUrl?: string,
  homeserverList = [HOMESERVER]
) => {
  act(() => {
    root.render(
      <Provider store={store}>
        <ClientConfigProvider
          value={{
            homeserverList,
            mindroom: { computers: { apiUrl, trustedApiUrls: [state.apiUrl ?? ''] } },
          }}
        >
          <ScreenSizeProvider value="Desktop">
            <CallRow mEvent={ROW} row={row} />
            <RoomTranscript />
          </ScreenSizeProvider>
        </ClientConfigProvider>
      </Provider>
    );
  });
};

const sideTranscript = () => container.querySelector('[data-testid="live-transcript-panel"]');

const signIn = () =>
  putSession({
    baseUrl: HOMESERVER,
    userId: VIEWER,
    deviceId: 'DEVICE',
    accessToken: 'test-matrix-token',
  });

const serveTranscript = (read: (origin: string, after: string | null) => Response) => {
  const path = `/api/call-transcripts/v1/rooms/${encodeURIComponent(ROOM_ID)}/call`;
  vi.stubGlobal('fetch', async (input: URL | string) => {
    const url = new URL(input);
    if (url.origin === HOMESERVER && url.pathname === '/_matrix/client/versions')
      return Response.json({
        versions: [],
        unstable_features: { 'io.mindroom.openid_audience': true },
      });
    if (url.pathname === '/api/client-sessions')
      return Response.json({
        session_token: 'test-session',
        expires_at: Date.now() / 1000 + 3600,
      });
    if (url.pathname === path) return read(url.origin, url.searchParams.get('after'));
    throw new Error(`Unexpected URL in test: ${url.href}`);
  });
};

const transcriptMiss = (miss: number | 'empty' | 'other') => {
  if (typeof miss === 'number') return Response.json(null, { status: miss });
  if (miss === 'other') return Response.json(externalCall('meeting-2', 'Not selected.'));
  return Response.json({ call: null, lines: [], names: {} });
};

/** Presses the button as a keyboard does: the focus is on it first. */
const press = (target: HTMLButtonElement | null | undefined) => {
  act(() => target?.focus());
  act(() => target?.click());
};

// Read anew each time: the registry makes a new atom after each test clears it.
const settings = () => getCallWindowSettingsAtom(VIEWER);

/** This device's call in `roomId`, at `phase`. */
const ownCall = (roomId = ROOM_ID, phase: CallPhase = 'connected') =>
  ({
    kind: 'room',
    call: { room: { roomId }, subscribe: () => () => undefined, getState: () => ({ phase }) },
  }) as unknown as ActiveCall;

/** This device is in a call, in `roomId`, transcribed. */
const inCall = (roomId = ROOM_ID, phase: CallPhase = 'connected') => {
  const store = createStore();
  store.set(activeCallAtom, ownCall(roomId, phase));
  store.set(callTranscriptionAtom, { roomId, status: 'transcribing' });
  return store;
};

const button = (name: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) => candidate.textContent === name
  );

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  state.polls = [];
  state.realPoll = false;
  state.apiUrl = 'https://mindroom.example.org';
  state.selectedRoom = ROOM_ID;
  state.navigateRoom.mockReset();
  state.navigateRoomThread.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  container.remove();
  vi.unstubAllGlobals();
  localStorage.removeItem(SESSION_STORE_KEY);
  clearCallWindowStore(VIEWER);
});

describe('CallRow', () => {
  it('shows who is in the call, Join and Transcript while the row is unedited', () => {
    const store = render(LIVE);
    inView(true);
    act(() => state.polls[0]?.onLive({ call: CALL, lines: [], names: {} }));

    expect(container.textContent).toContain('Call in progress');
    expect(faces()).toEqual(['Bob', 'Ann']);

    act(() => button('Join')?.click());
    expect(store.get(callPanelRoomAtom)).toBe(ROOM_ID);

    act(() => button('Transcript')?.click());
    expect(store.get(transcriptPanelAtom)?.roomId).toBe(ROOM_ID);
    expect(state.navigateRoom).not.toHaveBeenCalled();
  });

  it('reads who is in the call every 5 seconds while it is in view', () => {
    render(LIVE);
    expect(state.polls).toHaveLength(0);

    inView(true);
    expect(state.polls).toHaveLength(1);
    expect(state.polls[0]?.everyMs).toBe(5_000);
    act(() => state.polls[0]?.onLive({ call: CALL, lines: [], names: {} }));
    expect(faces()).toEqual(['Bob', 'Ann']);

    // Out of view it stops, and what it read stays.
    inView(false);
    expect(state.polls[0]?.signal.aborted).toBe(true);
    expect(faces()).toEqual(['Bob', 'Ann']);
    inView(true);
    expect(state.polls).toHaveLength(2);

    // Another call in the room is not this row's.
    act(() => state.polls[1]?.onLive({ call: { ...CALL, id: 'call-2' }, lines: [], names: {} }));
    expect(faces()).toEqual([]);
  });

  it("names who is in the call with their user ID until the room's members are loaded", () => {
    membersLoaded = false;
    const MALLORY = '@mallory:example.org';
    try {
      render(LIVE);
      inView(true);
      act(() =>
        state.polls[0]?.onLive({
          call: { ...CALL, members: [MALLORY] },
          lines: [],
          names: { [MALLORY]: 'Bob' },
        })
      );
      expect(faces()).toEqual([MALLORY]);
    } finally {
      membersLoaded = true;
    }
  });

  it('reads only the lines after the last one read when it reads again', () => {
    const line = (id: string, saidAt: string): TranscriptLine => ({
      id,
      callId: 'call-1',
      userId: BOB,
      saidAt,
      seconds: 1,
      kind: 'speech',
      text: id,
    });
    render(LIVE);
    inView(true);
    expect(state.polls[0]?.after).toBeUndefined();
    // MindRoom's order, not the order they were said in, tells the last line read.
    const lines = [line('line-1', '2026-11-07T09:29:40Z'), line('line-2', '2026-11-07T09:29:30Z')];
    act(() => state.polls[0]?.onLive({ call: CALL, lines, names: {} }));

    inView(false);
    inView(true);
    expect(state.polls[1]?.after).toBe('line-2');
  });

  it('shares one sign-in to the server among rows, and after a remount', () => {
    render(LIVE);
    inView(true);
    act(() => root.unmount());
    root = createRoot(container);
    render(LIVE);
    inView(true);

    expect(state.polls).toHaveLength(2);
    expect(state.polls[1]?.client).toBe(state.polls[0]?.client);
  });

  it('stops reading while the page is hidden, and reads at once when it shows again', () => {
    let visibility: DocumentVisibilityState = 'visible';
    const shown = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    const turn = (next: DocumentVisibilityState) =>
      act(() => {
        visibility = next;
        document.dispatchEvent(new Event('visibilitychange'));
      });
    try {
      render(LIVE);
      inView(true);
      expect(state.polls).toHaveLength(1);

      turn('hidden');
      expect(state.polls[0]?.signal.aborted).toBe(true);
      expect(state.polls).toHaveLength(1);
      turn('visible');
      expect(state.polls).toHaveLength(2);
      expect(state.polls[1]?.signal.aborted).toBe(false);
    } finally {
      shown.mockRestore();
    }
  });

  it('shows who is in the call this device is in as its transcriber reads it', () => {
    const store = createStore();
    store.set(activeCallAtom, ownCall());
    store.set(callTranscriptionAtom, { roomId: ROOM_ID, status: 'transcribing' });
    store.set(liveTranscriptAtom, {
      roomId: ROOM_ID,
      call: { ...CALL, members: [BOB] },
      lines: [],
      names: {},
    });
    render(LIVE, store);
    inView(true);
    expect(faces()).toEqual(['Bob']);
    expect(state.polls).toHaveLength(0);
  });

  it('opens its room for Join and Transcript from elsewhere, such as search', () => {
    state.selectedRoom = undefined;
    const store = createStore();
    store.set(settings(), { mode: 'docked' });
    store.set(unsavedAnswers, [{ id: 'edit', kind: 'transient', panel: 'thread' }]);
    render(LIVE, store);
    press(button('Transcript'));
    expect(store.get(transcriptPanelAtom)?.roomId).toBe(ROOM_ID);
    press(button('Join'));
    expect(store.get(callPanelRoomAtom)).toBe(ROOM_ID);
    expect(state.navigateRoom.mock.calls).toEqual([[ROOM_ID], [ROOM_ID]]);
  });

  it.each([LIVE, EXTERNAL_ROW])(
    'keeps a side reply edit instead of showing the side transcript for $callId',
    (row) => {
      const store = render(row);
      store.set(unsavedAnswers, [{ id: 'edit', kind: 'transient', panel: 'thread' }]);
      press(button('Transcript'));
      expect(store.get(destinationNoticeAtom)).toBe('unfinishedWork');
      expect(store.get(transcriptPanelAtom)).toBeUndefined();
      expect(store.get(callPanelRoomAtom)).toBeUndefined();

      store.set(unsavedAnswers, []);
      expect(store.get(transcriptPanelAtom)).toBeUndefined();
      press(button('Transcript'));
      expect(store.get(transcriptPanelAtom)).toMatchObject({
        roomId: ROOM_ID,
        externalCallId: row.source === 'external' ? row.callId : undefined,
      });
      expect(store.get(destinationNoticeAtom)).toBeUndefined();
    }
  );

  it('checks the transcript panel room, not the room that posted the native row', () => {
    const originRoomId = '!origin:example.org';
    state.selectedRoom = originRoomId;
    const store = createStore();
    store.set(activeCallAtom, {
      ...ownCall(),
      kind: 'agent',
      origin: { roomId: originRoomId },
    });
    store.set(unsavedAnswers, [{ id: 'edit', kind: 'transient', panel: 'thread' }]);
    render(LIVE, store);

    press(button('Transcript'));
    expect(store.get(destinationNoticeAtom)).toBe('unfinishedWork');
    expect(store.get(transcriptPanelAtom)).toBeUndefined();
    expect(state.navigateRoom).not.toHaveBeenCalled();

    store.set(unsavedAnswers, []);
    press(button('Transcript'));
    expect(store.get(transcriptPanelAtom)?.roomId).toBe(originRoomId);
  });

  it('keeps a side reply edit on docked Join, but can still open the floating prescreen', () => {
    const store = createStore();
    store.set(settings(), { mode: 'docked' });
    store.set(unsavedAnswers, [{ id: 'edit', kind: 'transient', panel: 'thread' }]);
    render(LIVE, store);

    press(button('Join'));
    expect(store.get(destinationNoticeAtom)).toBe('unfinishedWork');
    expect(store.get(callPanelRoomAtom)).toBeUndefined();

    store.set(unsavedAnswers, []);
    expect(store.get(callPanelRoomAtom)).toBeUndefined();
    press(button('Join'));
    expect(store.get(callPanelRoomAtom)).toBe(ROOM_ID);
    expect(store.get(destinationNoticeAtom)).toBeUndefined();

    act(() => {
      store.set(callPanelRoomAtom, undefined);
      store.set(settings(), { mode: 'floating' });
      store.set(unsavedAnswers, [{ id: 'edit', kind: 'transient', panel: 'thread' }]);
    });
    press(button('Join'));
    expect(store.get(callPanelRoomAtom)).toBe(ROOM_ID);
    expect(store.get(destinationNoticeAtom)).toBeUndefined();
  });

  it('offers no Join for the call this device is in', () => {
    const store = createStore();
    store.set(activeCallAtom, ownCall());
    render(LIVE, store);
    expect(button('Join')).toBeUndefined();
    expect(button('Transcript')).toBeDefined();
  });

  it("opens the live transcript of this device's call inside the floating window, from anywhere", () => {
    const store = inCall();
    store.set(unsavedAnswers, [{ id: 'edit', kind: 'transient', panel: 'thread' }]);
    // The window was closed, and minimized to its bar before that.
    const rect = { x: 600, y: 200, width: 400, height: 480 };
    store.set(
      settings(),
      minimizedSettings({ mode: 'floating', rect }, rect, {
        width: window.innerWidth,
        height: window.innerHeight,
      })
    );
    render(LIVE, store);

    act(() => button('Transcript')?.click());
    expect(store.get(settings())).toMatchObject({ transcript: true, rect });
    expect(store.get(callPanelRoomAtom)).toBe(ROOM_ID);
    expect(store.get(transcriptPanelAtom)).toBeUndefined();
    // The window floats over every page, so the person stays where they are.
    expect(state.navigateRoom).not.toHaveBeenCalled();

    // Pressed from elsewhere, it keeps the transcript open without navigating.
    state.selectedRoom = undefined;
    render(LIVE, store);
    act(() => button('Transcript')?.click());
    expect(store.get(settings()).transcript).toBe(true);
    expect(state.navigateRoom).not.toHaveBeenCalled();
  });

  it('keeps the selected external transcript when opening the floating call transcript', () => {
    const store = inCall();
    store.set(settings(), { mode: 'floating' });
    renderExternal(store);
    press(button('Transcript'));
    expect(store.get(transcriptPanelAtom)?.externalCallId).toBe(EXTERNAL_ROW.callId);

    renderBesideWindow(store, { width: 400, height: 480 });
    press(container.querySelector<HTMLButtonElement>('button[aria-label="Live transcript"]'));
    expect(store.get(settings()).transcript).toBe(true);
    expect(store.get(transcriptPanelAtom)?.externalCallId).toBe(EXTERNAL_ROW.callId);
  });

  it("moves the focus from its Transcript into the window's transcript, which says what it is", () => {
    const store = inCall();
    renderBesideWindow(store, { width: 400, height: 480 });

    press(button('Transcript'));
    // The transcript's scroll box, named, which the keys then scroll.
    const box = document.querySelector('[data-call-window-transcript] > div');
    expect(document.activeElement).toBe(box);
    expect(box?.getAttribute('role')).toBe('group');
    expect(box?.getAttribute('aria-label')).toBe('Live transcript');
    expect(box?.getAttribute('tabindex')).toBe('0');
  });

  it('hands the focus to the window transcript once its call view shows, if it is still there', () => {
    const store = inCall();
    // The call view was closed: the window opens, and its call view loads, after the press.
    renderBesideWindow(store);
    const transcript = button('Transcript');
    press(transcript);
    expect(document.activeElement).toBe(transcript);
    renderBesideWindow(store, { width: 400, height: 480 });
    expect(document.activeElement).toBe(
      document.querySelector('[data-call-window-transcript] > div')
    );

    // Focus the person moved on meanwhile stays where they put it.
    renderBesideWindow(store);
    press(transcript);
    const elsewhere = document.createElement('button');
    container.after(elsewhere);
    act(() => elsewhere.focus());
    renderBesideWindow(store, { width: 400, height: 480 });
    expect(document.activeElement).toBe(elsewhere);
    // The press is done with: no transcript shown later takes the focus for it.
    expect(store.get(focusHandOffAtom)).toBeUndefined();
    elsewhere.remove();
  });

  it("hands the focus to the window's handle when the window only has room for the subtitle", () => {
    const store = inCall();
    renderBesideWindow(store, { width: 400, height: 230 });

    press(button('Transcript'));
    expect(document.activeElement).toBe(document.querySelector('[data-call-window-handle]'));
  });

  it("leaves the focus on the window controls' Transcript, which shows the transcript in place", () => {
    const store = inCall();
    renderBesideWindow(store, { width: 400, height: 480 });

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Live transcript"]'
    );
    press(toggle);
    expect(store.get(settings()).transcript).toBe(true);
    expect(document.activeElement).toBe(toggle);
  });

  it.each([
    ['connecting', true],
    ['reconnecting', true],
    ['failed', false],
    ['ended', false],
  ] as const)(
    "opens the window's transcript only while this device's call is on (%s: %s)",
    (phase, inWindow) => {
      // A call that failed or ended here shows its finished view in the window, which has no
      // transcript; the others may still be talking, which the side panel shows.
      const store = inCall(ROOM_ID, phase);
      render(LIVE, store);

      act(() => button('Transcript')?.click());
      expect(store.get(settings()).transcript).toBe(inWindow || undefined);
      expect(store.get(transcriptPanelAtom)?.roomId).toBe(inWindow ? undefined : ROOM_ID);
    }
  );

  it.each([
    ['did not load', undefined],
    ['waits for MindRoom', 'joining'],
  ] as const)(
    "opens the side panel beside the window while this device's transcriber %s",
    (_case, status) => {
      // The window shows only what this device's transcriber reads; the side panel reads the call.
      const store = inCall();
      store.set(callTranscriptionAtom, status && { roomId: ROOM_ID, status });
      store.set(callPanelRoomAtom, ROOM_ID);
      render(LIVE, store);

      act(() => button('Transcript')?.click());
      expect(store.get(transcriptPanelAtom)).toEqual({ roomId: ROOM_ID, replacedCall: false });
      expect(store.get(callPanelRoomAtom)).toBe(ROOM_ID);
      expect(store.get(settings()).transcript).toBeUndefined();
    }
  );

  it('routes a native row beside the window when the first transcription join is unavailable', () => {
    const store = inCall();
    store.set(callTranscriptionAtom, { roomId: ROOM_ID, status: 'unavailable' });
    renderBesideWindow(store, { width: 400, height: 480 });
    inView(true);

    press(button('Transcript'));
    expect(store.get(transcriptPanelAtom)).toEqual({ roomId: ROOM_ID, replacedCall: false });
    expect(store.get(settings()).transcript).toBeUndefined();
    expect(store.get(focusHandOffAtom)).toBeUndefined();
    expect(state.polls).toHaveLength(0);
  });

  it.each([
    ["another room's call", '!other:example.org', 'floating', 'Desktop'],
    ['a docked call view', ROOM_ID, 'docked', 'Desktop'],
    ['a phone', ROOM_ID, 'floating', 'Mobile'],
  ] as const)('opens the side panel for %s, as before', (_case, callRoomId, mode, size) => {
    const store = inCall(callRoomId);
    store.set(settings(), { mode });
    render(LIVE, store, size);

    act(() => button('Transcript')?.click());
    expect(store.get(transcriptPanelAtom)?.roomId).toBe(ROOM_ID);
    expect(store.get(settings()).transcript).toBeUndefined();
  });

  it.each([
    ['floats', 'floating', ROOM_ID, false],
    ['is docked', 'docked', undefined, true],
  ] as const)(
    'opens the side transcript of a call to join while its view %s, leaving the floating one',
    (_case, mode, callView, replacedCall) => {
      const store = createStore();
      store.set(settings(), { mode });
      render(LIVE, store);

      act(() => button('Join')?.click());
      act(() => button('Transcript')?.click());
      // The floating window's prescreen stays; the docked panel gives the transcript its place.
      expect(store.get(transcriptPanelAtom)).toEqual({ roomId: ROOM_ID, replacedCall });
      expect(store.get(callPanelRoomAtom)).toBe(callView);
    }
  );

  it.each([
    ['brings the floating window out of its bar', 'Desktop', 480],
    ['leaves the stored bar on a phone', 'Mobile', undefined],
  ] as const)("Join on this room's prescreen %s", (_case, size, height) => {
    const store = createStore();
    const rect = { x: 600, y: 200, width: 400, height: 480 };
    const bar = minimizedSettings({ mode: 'floating', rect }, rect, {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    store.set(settings(), bar);
    store.set(callPanelRoomAtom, ROOM_ID);
    render(LIVE, store, size);

    act(() => button('Join')?.click());
    expect(store.get(callPanelRoomAtom)).toBe(ROOM_ID);
    expect(store.get(settings()).rect?.height).toBe(height ?? bar.rect?.height);
  });

  it('keeps a prior room transcript out of the panel while the agent reader catches up', () => {
    const store = createStore();
    openTranscriptPanel(store, ROOM_ID, false);
    renderExternal(store);
    expect(state.polls).toHaveLength(1);
    const prior = state.polls[0]!;
    act(() => prior.onLive(externalCall(EXTERNAL_ROW.callId, 'Previous room transcript.')));
    expect(sideTranscript()?.textContent).toContain('Previous room transcript.');

    const callRoomId = '!agent-call:example.org';
    act(() =>
      store.set(activeCallAtom, {
        ...ownCall(callRoomId),
        kind: 'agent',
        origin: { roomId: ROOM_ID },
      })
    );
    expect(prior.signal.aborted).toBe(true);
    expect(state.polls).toHaveLength(1);
    expect(sideTranscript()?.textContent).not.toContain('Previous room transcript.');
  });

  it.each([
    ['a room', 'room'],
    ['an agent', 'agent'],
  ] as const)(
    'renders the clicked external transcript while this device is in %s call',
    (_label, kind) => {
      state.selectedRoom = undefined;
      const store = createStore();
      const callRoomId = kind === 'room' ? ROOM_ID : '!agent-call:example.org';
      store.set(
        activeCallAtom,
        kind === 'room' ? ownCall() : { ...ownCall(callRoomId), kind, origin: { roomId: ROOM_ID } }
      );
      // A native transcription refused with 409 stays in `joining` with no shared transcript.
      store.set(callTranscriptionAtom, {
        roomId: callRoomId,
        status: kind === 'room' ? 'joining' : 'transcribing',
      });
      if (kind === 'agent') {
        store.set(liveTranscriptAtom, {
          roomId: callRoomId,
          ...withSpeech({ ...CALL, roomId: callRoomId }, 'Only said in the agent call.'),
        });
      }
      store.set(settings(), { mode: 'floating' });
      renderExternal(store);

      expect(container.textContent).toContain('Call in Example Talk');
      expect(button('Join')).toBeUndefined();
      act(() => button('Transcript')?.click());
      expect(state.navigateRoom).toHaveBeenCalledWith(ROOM_ID);
      expect(store.get(settings()).transcript).toBeUndefined();
      expect(sideTranscript()).not.toBeNull();
      expect(sideTranscript()?.textContent).not.toContain('Only said in the agent call.');
      expect(state.polls).toHaveLength(1);
      expect(state.polls[0]?.roomId).toBe(ROOM_ID);

      act(() =>
        state.polls[0]?.onLive(externalCall(EXTERNAL_ROW.callId, 'Decisions are in the notes.'))
      );
      expect(sideTranscript()?.textContent).toContain('Decisions are in the notes.');
      expect(sideTranscript()?.textContent).not.toContain('2 people in the call');
      expect(sideTranscript()?.querySelector('[data-live-transcript-member]')).toBeNull();
      expect(sideTranscript()?.querySelector('[aria-label="Pause transcription"]')).toBeNull();

      // A later call in the same room must not replace the one selected from the row.
      act(() => state.polls[0]?.onLive(externalCall('meeting-2', 'This is a different meeting.')));
      expect(sideTranscript()?.textContent).toContain('No call is on in this room.');
      expect(sideTranscript()?.textContent).not.toContain('This is a different meeting.');
    }
  );

  it.each([
    ['on the deployment', DEPLOYMENT, true, 'empty'],
    ['on the room route when the deployment has no call', DEPLOYMENT, false, 'empty'],
    ['on the room route when the deployment has another call', DEPLOYMENT, false, 'other'],
    ['on the room route when the deployment does not transcribe', DEPLOYMENT, false, 404],
    ['on the room route when the deployment is unavailable', DEPLOYMENT, false, 503],
    ['on the room route without a deployment', undefined, false, 'empty'],
  ] as const)('reads the clicked external call %s', async (_label, apiUrl, onDeployment, miss) => {
    state.apiUrl = PUBLISHED; // The room route resolved to a different trusted backend.
    signIn();
    const spoken = 'The external recorder heard this.';
    const live = externalCall(EXTERNAL_ROW.callId, spoken);
    const expected = onDeployment ? DEPLOYMENT : PUBLISHED;
    const reads: string[] = [];
    serveTranscript((origin) => {
      reads.push(origin);
      return origin === expected ? Response.json(live) : transcriptMiss(miss);
    });
    renderExternal(createStore(), EXTERNAL_ROW, apiUrl);
    act(() => button('Transcript')?.click());

    const poll = state.polls[0]!;
    const answer = await poll.client.live(poll.roomId, undefined, poll.signal);
    if (!answer) throw new Error('Expected an external transcript reply');
    act(() => poll.onLive(answer));
    expect(sideTranscript()?.textContent).toContain(spoken);
    expect(sideTranscript()?.textContent).not.toContain('Not selected.');
    expect(reads).toEqual(apiUrl && !onDeployment ? [DEPLOYMENT, PUBLISHED] : [expected]);
  });

  it('offers Transcript on a deployment-only external row without polling the row', async () => {
    state.apiUrl = undefined;
    const store = createStore();
    renderExternal(store, EXTERNAL_ROW, DEPLOYMENT);
    expect(button('Transcript')).toBeUndefined();

    signIn();
    const reads: string[] = [];
    serveTranscript((origin) => {
      reads.push(origin);
      return Response.json(externalCall(EXTERNAL_ROW.callId, 'Heard on the deployment.'));
    });
    renderExternal(store, EXTERNAL_ROW, DEPLOYMENT);
    inView(true);
    expect(state.polls).toHaveLength(0);
    expect(button('Transcript')).toBeDefined();

    press(button('Transcript'));
    expect(store.get(transcriptPanelAtom)?.externalCallId).toBe(EXTERNAL_ROW.callId);
    expect(state.polls).toHaveLength(1);
    const poll = state.polls[0]!;
    const answer = await poll.client.live(poll.roomId, undefined, poll.signal);
    if (!answer) throw new Error('Expected an external transcript reply');
    act(() => poll.onLive(answer));
    expect(reads).toEqual([DEPLOYMENT]);
    expect(sideTranscript()?.textContent).toContain('Heard on the deployment.');
  });

  it('uses the authorized room route if deployment authority is lost during a read', async () => {
    state.apiUrl = PUBLISHED;
    signIn();
    const homeservers = [HOMESERVER];
    const reads: string[] = [];
    serveTranscript((origin) => {
      reads.push(origin);
      if (origin !== DEPLOYMENT)
        return Response.json(externalCall(EXTERNAL_ROW.callId, 'Heard on the room route.'));
      homeservers.length = 0; // The already-dispatched deployment read loses its authority.
      return Response.json(externalCall(EXTERNAL_ROW.callId, 'No longer authorized.'));
    });
    renderExternal(createStore(), EXTERNAL_ROW, DEPLOYMENT, homeservers);
    press(button('Transcript'));

    const poll = state.polls[0]!;
    const read = () => poll.client.live(poll.roomId, undefined, poll.signal);
    await expect(read()).resolves.toMatchObject({ lines: [{ text: 'Heard on the room route.' }] });
    await expect(read()).resolves.toMatchObject({ lines: [{ text: 'Heard on the room route.' }] });
    expect(reads).toEqual([DEPLOYMENT, PUBLISHED, PUBLISHED]);
  });

  it.each([403, 404])(
    'retries a deployment timeout even if the room refuses with %s',
    async (status) => {
      vi.useFakeTimers();
      state.realPoll = true;
      state.apiUrl = PUBLISHED;
      signIn();
      const reads: string[] = [];
      serveTranscript((origin) => {
        reads.push(origin);
        if (origin === PUBLISHED) return Response.json(null, { status });
        if (reads.length === 1)
          return Response.json(externalCall(EXTERNAL_ROW.callId, 'First line.'));
        if (reads.length === 2) return new Response(new ReadableStream({}));
        return Response.json(externalCall(EXTERNAL_ROW.callId, 'After the timeout.', 'next-line'));
      });
      renderExternal(createStore(), EXTERNAL_ROW, DEPLOYMENT);
      press(button('Transcript'));
      const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
      await advance(0);
      expect(sideTranscript()?.textContent).toContain('First line.');

      await advance(2_000 + 10_000);
      expect(reads).toEqual([DEPLOYMENT, DEPLOYMENT, PUBLISHED]);
      expect(sideTranscript()?.textContent).toContain('Transcripts are unavailable');
      expect(sideTranscript()?.textContent).toContain('First line.');

      await advance(2_000);
      expect(reads).toEqual([DEPLOYMENT, DEPLOYMENT, PUBLISHED, DEPLOYMENT]);
      expect(sideTranscript()?.textContent).toContain('After the timeout.');
      expect(sideTranscript()?.textContent).not.toContain('Transcripts are unavailable');
    }
  );

  it.each([
    [503, 'empty', 'Transcripts are unavailable'],
    [503, 'other', 'Transcripts are unavailable'],
    ['empty', 503, 'Transcripts are unavailable'],
    ['empty', 'other', 'No call is on in this room.'],
    [404, 'empty', 'No call is on in this room.'],
    ['empty', 404, 'Calls in this room are not transcribed.'],
    [403, 404, 'Calls in this room are not transcribed.'],
  ] as const)(
    'handles external call misses (deployment %s, room %s)',
    async (deployment, room, message) => {
      vi.useFakeTimers();
      state.realPoll = true;
      state.apiUrl = PUBLISHED;
      signIn();
      const originWithCall = room === 503 ? PUBLISHED : DEPLOYMENT;
      const first = externalCall(EXTERNAL_ROW.callId, 'First line.', 'first-line');
      const delta = externalCall(EXTERNAL_ROW.callId, 'Next line.', 'next-line');
      let phase: 'initial' | 'miss' | 'recover' = 'initial';
      let recoveryAfter: string | null | undefined;
      serveTranscript((origin, after) => {
        if (phase === 'miss') return transcriptMiss(origin === DEPLOYMENT ? deployment : room);
        if (origin !== originWithCall) return transcriptMiss('empty');
        if (phase === 'initial') return Response.json(first);
        recoveryAfter = after;
        return Response.json(
          after === 'first-line' ? delta : { ...delta, lines: [...first.lines, ...delta.lines] }
        );
      });
      renderExternal(createStore(), EXTERNAL_ROW, DEPLOYMENT);
      press(button('Transcript'));
      const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
      const lines = () =>
        sideTranscript()?.querySelector('[data-live-transcript-text]')?.textContent;
      await advance(0);
      expect(lines()).toBe('First line.');
      expect(sideTranscript()?.getAttribute('aria-label')).toBe('Live transcript');

      phase = 'miss';
      await advance(2_000);
      expect(sideTranscript()?.textContent).toContain(message);
      expect(sideTranscript()?.getAttribute('aria-label')).toBe('Transcript');
      if (deployment !== 503 && room !== 503) {
        expect(lines()).toBeUndefined();
        return;
      }
      expect(lines()).toBe('First line.');

      phase = 'recover';
      await advance(2_000);
      expect(recoveryAfter).toBe('first-line');
      expect(lines()).toBe('First line. Next line.');
      expect(sideTranscript()?.textContent).not.toContain(message);
    }
  );

  it('retains the same room history and shows an outage when returning to the tab', async () => {
    vi.useFakeTimers();
    state.realPoll = true;
    state.apiUrl = PUBLISHED;
    signIn();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    let failed = false;
    serveTranscript(() =>
      failed
        ? transcriptMiss(503)
        : Response.json(externalCall(EXTERNAL_ROW.callId, 'Before hiding.'))
    );
    renderExternal(createStore());
    press(button('Transcript'));
    const advance = () => act(async () => vi.advanceTimersByTimeAsync(0));
    const show = (visible: boolean) =>
      act(() => {
        visibility.mockReturnValue(visible ? 'visible' : 'hidden');
        document.dispatchEvent(new Event('visibilitychange'));
      });
    try {
      await advance();
      expect(sideTranscript()?.getAttribute('aria-label')).toBe('Live transcript');
      show(false);
      failed = true;
      show(true);
      expect(sideTranscript()?.getAttribute('aria-label')).toBe('Transcript');
      await advance();
      expect(sideTranscript()?.getAttribute('aria-label')).toBe('Transcript');
      expect(sideTranscript()?.textContent).toContain('Transcripts are unavailable');
      expect(sideTranscript()?.textContent).toContain('Before hiding.');
      failed = false;
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(sideTranscript()?.getAttribute('aria-label')).toBe('Live transcript');
    } finally {
      visibility.mockRestore();
    }
  });

  it.each(['empty', 'other'] as const)(
    're-reads the selected call history after a %s poll',
    async (miss) => {
      vi.useFakeTimers();
      state.realPoll = true;
      state.apiUrl = PUBLISHED;
      signIn();
      const first = externalCall(EXTERNAL_ROW.callId, 'First line.', 'first');
      const next = externalCall(EXTERNAL_ROW.callId, 'Next line.', 'next');
      const reads: (string | null)[] = [];
      serveTranscript((_origin, after) => {
        reads.push(after);
        if (reads.length === 1) return Response.json(first);
        if (reads.length === 2)
          return miss === 'empty'
            ? transcriptMiss('empty')
            : Response.json({ ...externalCall('other', ''), lines: [] });
        return Response.json(
          after === 'first' ? next : { ...next, lines: [...first.lines, ...next.lines] }
        );
      });
      renderExternal(createStore());
      press(button('Transcript'));
      await act(async () => vi.advanceTimersByTimeAsync(4_000));
      expect(sideTranscript()?.textContent).toContain('First line. Next line.');
      expect(reads).toEqual([null, 'first', null]);
    }
  );

  it('keeps a restarted external row neutral and labels only an exact current read live', () => {
    renderExternal(createStore());
    inView(true);
    expect(state.polls).toHaveLength(0);
    expect(container.querySelector('[data-call-row]')?.textContent).toContain(
      'Call in Example Talk'
    );
    expect(container.querySelector('[data-call-row]')?.textContent).not.toMatch(
      /in progress|saved/i
    );
    press(button('Transcript'));
    const title = () => sideTranscript()?.getAttribute('aria-label');
    const poll = state.polls[0]!;
    const answer = (live: LiveCall) => act(() => poll.onLive(live));
    const exact = externalCall(EXTERNAL_ROW.callId, 'Matching transcript.');
    expect(title()).toBe('Transcript');
    answer({ call: null, lines: [], names: {} });
    expect(title()).toBe('Transcript');
    answer(externalCall('other-meeting', 'Wrong external call.'));
    expect(title()).toBe('Transcript');
    answer({ ...exact, call: { ...exact.call!, source: undefined } });
    expect(title()).toBe('Transcript');
    answer({ ...exact, call: { ...exact.call!, roomId: '!other:example.org' } });
    expect(title()).toBe('Transcript');
    answer({ ...exact, call: { ...exact.call!, endedAt: '2026-01-01T01:01:00.000Z' } });
    expect(title()).toBe('Transcript');
    answer(exact);
    expect(title()).toBe('Live transcript');
    expect(sideTranscript()?.textContent).toContain('Matching transcript.');
    expect(state.polls).toHaveLength(1);
  });

  it('drops the live label when the selected reader loses its deployment authority', () => {
    const store = createStore();
    state.apiUrl = PUBLISHED;
    signIn();
    renderExternal(store, EXTERNAL_ROW, DEPLOYMENT);
    press(button('Transcript'));
    const first = state.polls[0]!;
    act(() => first.onLive(externalCall(EXTERNAL_ROW.callId, 'Previously verified.')));
    expect(sideTranscript()?.getAttribute('aria-label')).toBe('Live transcript');

    renderExternal(store, EXTERNAL_ROW, DEPLOYMENT, ['example.org']);
    expect(first.signal.aborted).toBe(true);
    expect(sideTranscript()?.getAttribute('aria-label')).toBe('Transcript');
    expect(sideTranscript()?.textContent).not.toContain('Previously verified.');
    expect(store.get(transcriptPanelAtom)?.externalCallId).toBe(EXTERNAL_ROW.callId);
  });

  it('starts a fresh room read when another external transcript is selected in the same panel', () => {
    const store = createStore();
    renderExternal(store);
    act(() => button('Transcript')?.click());
    act(() => state.polls[0]?.onLive(externalCall(EXTERNAL_ROW.callId, 'The earlier transcript.')));
    expect(sideTranscript()?.textContent).toContain('The earlier transcript.');

    renderExternal(store, { ...EXTERNAL_ROW, callId: 'meeting-2' });
    act(() => button('Transcript')?.click());
    expect(state.polls[0]?.signal.aborted).toBe(true);
    expect(state.polls[1]).toMatchObject({ roomId: ROOM_ID, after: undefined });
    expect(sideTranscript()?.textContent).not.toContain('The earlier transcript.');
    act(() => state.polls[1]?.onLive(externalCall('meeting-2', 'The selected transcript.')));
    expect(sideTranscript()?.textContent).toContain('The selected transcript.');
  });

  it('keeps the duration and notes link on a nameless external call that ended', () => {
    render({ ...TRANSCRIBED, source: 'external' });
    expect(container.textContent).toContain('External call');
    expect(container.textContent).toContain('12 min');
    act(() => button('Notes and transcript')?.click());
    expect(state.navigateRoomThread).toHaveBeenCalledWith(ROOM_ID, '$row', '$notes');
  });

  it('says how long the call lasted once the router edited it for the end', () => {
    render(ENDED);

    expect(container.textContent).toContain('Call ended');
    expect(container.textContent).toContain('12 min');
    expect(button('Join')).toBeUndefined();
    expect(button('Transcript')).toBeUndefined();
    expect(button('Notes and transcript')).toBeUndefined();
  });

  it.each([
    ['names no live call', () => state.polls.at(-1)?.onLive({ call: null, lines: [], names: {} })],
    [
      'names another call',
      () => state.polls.at(-1)?.onLive({ call: { ...CALL, id: 'call-2' }, lines: [], names: {} }),
    ],
    ['says the room is not transcribed', () => state.polls.at(-1)?.finish('not-transcribed')],
  ])(
    'stays live, without who is in the call, when the read %s, also once reading starts again',
    async (_case, answer) => {
      const live = () => {
        expect(container.textContent).toContain('Call in progress');
        expect(faces()).toEqual([]);
        expect(button('Join')).toBeDefined();
        expect(button('Transcript')).toBeDefined();
      };
      render(LIVE);
      inView(true);
      act(() => state.polls[0]?.onLive({ call: CALL, lines: [], names: {} }));
      expect(faces()).toEqual(['Bob', 'Ann']);

      await act(async () => answer());
      live();
      inView(false);
      inView(true);
      live();
      await act(async () => answer());
      live();
    }
  );

  it.each([
    ['names no live call', () => state.polls[0]?.onLive({ call: null, lines: [], names: {} })],
    ['says the room is not transcribed', () => state.polls[0]?.finish('not-transcribed')],
  ])(
    "follows the room's own server once it is known, after the deployment's %s",
    async (_case, answer) => {
      state.apiUrl = 'https://deployment.example.org';
      const store = render(LIVE);
      inView(true);
      await act(async () => answer());
      expect(container.textContent).toContain('Call in progress');

      // What another server said goes with it; reads start over on the room's own.
      state.apiUrl = 'https://published.example.org';
      render(LIVE, store);
      expect(state.polls).toHaveLength(2);
      expect(state.polls[1]?.after).toBeUndefined();
      expect(container.textContent).toContain('Call in progress');
      act(() => state.polls[1]?.onLive({ call: CALL, lines: [], names: {} }));
      expect(container.textContent).toContain('Call in progress');
      expect(faces()).toEqual(['Bob', 'Ann']);
      expect(button('Join')).toBeDefined();
      expect(button('Transcript')).toBeDefined();
    }
  );

  it('stays live, as posted, without Transcript, on a device that knows no MindRoom server for the room', () => {
    state.apiUrl = undefined;
    render(LIVE);
    inView(true);

    expect(state.polls).toHaveLength(0);
    expect(container.textContent).toContain('Call in progress');
    expect(button('Join')).toBeDefined();
    expect(button('Transcript')).toBeUndefined();
  });

  it('tells, with the live call, whether this device knows a MindRoom server for the room', () => {
    const views: LiveTranscriptView[] = [];
    function Probe() {
      views.push(useLiveTranscript(room as unknown as Room, 5_000, { reading: false }));
      return null;
    }
    act(() => root.render(<Probe />));
    expect(views.at(-1)?.serverKnown).toBe(true);
    state.apiUrl = undefined;
    act(() => root.render(<Probe key="again" />));
    expect(views.at(-1)?.serverKnown).toBe(false);
  });

  it('links to the transcript message in its thread once the router names it', () => {
    render(TRANSCRIBED);
    act(() => button('Notes and transcript')?.click());
    expect(state.navigateRoomThread).toHaveBeenCalledWith(ROOM_ID, '$row', '$notes');
  });
});
