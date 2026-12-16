// @vitest-environment jsdom
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore, Provider } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import { TranscriptionControls, TranscriptionStatus } from './TranscriptionControls';
import { activeCallAtom, callPanelRoomAtom, type ActiveCall } from '../callStore';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import {
  clearCallWindowStore,
  getCallWindowSettingsAtom,
  minimizedSettings,
} from '../window/callWindowState';
import {
  callTranscriptionAtom,
  liveTranscriptAtom,
  type TranscriptionStatus as Status,
} from './transcriptionState';
import { transcriptPanelAtom } from './transcriptPanel';

vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({ getSafeUserId: () => '@ann:example.org' }),
}));

const ROOM_ID = '!room:example.org';
const room = {
  roomId: ROOM_ID,
  getMember: (userId: string) =>
    userId === '@bob:example.org' ? { userId, name: 'Bob', rawDisplayName: 'Bob' } : null,
  membersLoaded: () => true,
} as unknown as Room;

const CALL = {
  id: 'call-1',
  roomId: ROOM_ID,
  rowEventId: null,
  startedAt: '2026-11-07T09:29:00Z',
  endedAt: null,
  members: ['@ann:example.org', '@bob:example.org'],
  pausedBy: null,
};

let container: HTMLDivElement;
let root: Root;

const render = (status?: Status, store = createStore(), size: ScreenSize = ScreenSize.Desktop) => {
  if (status) store.set(callTranscriptionAtom, { roomId: ROOM_ID, status });
  act(() => {
    root.render(
      <Provider store={store}>
        <ScreenSizeProvider value={size}>
          <TranscriptionStatus room={room} />
          <div role="toolbar">
            <TranscriptionControls room={room} />
          </div>
        </ScreenSizeProvider>
      </Provider>
    );
  });
  return store;
};

const labels = () =>
  [...container.querySelectorAll('[role="toolbar"] button')].map((button) =>
    button.getAttribute('aria-label')
  );
const status = () => container.querySelector('[role="status"]')?.textContent;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  clearCallWindowStore('@ann:example.org');
});

describe('the call controls for transcripts', () => {
  it('offer Pause and Transcript while the call is transcribed', () => {
    render('transcribing');
    expect(labels()).toEqual(['Pause transcription', 'Live transcript']);
    // The status line is there, empty, so screen readers hear what it says next.
    expect(status()).toBe('');
  });

  it.each([undefined, 'joining' as const])(
    'show nothing in a call that is not transcribed (%s)',
    (state) => {
      render(state);
      expect(labels()).toEqual([]);
      expect(container.textContent).toBe('');
    }
  );

  it('say "Transcripts are unavailable" while MindRoom cannot be reached', () => {
    render('unavailable');
    expect(labels()).toEqual([]);
    expect(status()).toBe('Transcripts are unavailable');
  });

  it('say who paused the transcript', () => {
    const store = render('transcribing');
    act(() =>
      store.set(liveTranscriptAtom, {
        roomId: ROOM_ID,
        call: { ...CALL, pausedBy: '@bob:example.org' },
        lines: [],
        names: {},
      })
    );
    expect(status()).toBe('Paused by Bob');
  });

  it("open the live transcript in the docked call panel's place, and pressed again keep it open", () => {
    const store = createStore();
    store.set(settings(), { mode: 'docked' });
    render('transcribing', store);
    store.set(callPanelRoomAtom, ROOM_ID);
    const transcript = () =>
      container.querySelector<HTMLButtonElement>(
        '[aria-label="Live transcript"], [aria-label="Transcript"]'
      );

    act(() => transcript()?.click());
    expect(store.get(transcriptPanelAtom)).toEqual({ roomId: ROOM_ID, replacedCall: true });
    expect(store.get(callPanelRoomAtom)).toBeUndefined();
    expect(transcript()?.hasAttribute('aria-pressed')).toBe(false);

    // Pressed again it asks for the panel again, which unfolds it (Room.tsx), and closes nothing.
    act(() => transcript()?.click());
    expect(store.get(transcriptPanelAtom)).toEqual({ roomId: ROOM_ID, replacedCall: true });
  });

  it("toggle the live transcript inside the floating window that shows this device's call", () => {
    const store = inOwnCall();
    // Minimized to its bar, the window gets its height back to show the transcript.
    const rect = { x: 600, y: 200, width: 400, height: 480 };
    store.set(
      settings(),
      minimizedSettings({ mode: 'floating', rect }, rect, {
        width: window.innerWidth,
        height: window.innerHeight,
      })
    );
    render('transcribing', store);

    act(() => transcript()?.click());
    expect(store.get(settings())).toMatchObject({ transcript: true, rect });
    expect(transcript()?.getAttribute('aria-pressed')).toBe('true');
    // The window stays, and the side panel stays shut.
    expect(store.get(callPanelRoomAtom)).toBe(ROOM_ID);
    expect(store.get(transcriptPanelAtom)).toBeUndefined();

    act(() => transcript()?.click());
    expect(store.get(settings()).transcript).toBe(false);
    expect(transcript()?.getAttribute('aria-pressed')).toBe('false');
    expect(store.get(transcriptPanelAtom)).toBeUndefined();
  });

  it("close the room's side transcript when they show it in the floating window", () => {
    // Opened from the call's row before this device joined, the side panel stayed beside the
    // window: one transcript is enough.
    const store = inOwnCall();
    store.set(transcriptPanelAtom, { roomId: ROOM_ID, replacedCall: false });
    render('transcribing', store);

    act(() => transcript()?.click());
    expect(store.get(settings()).transcript).toBe(true);
    expect(store.get(transcriptPanelAtom)).toBeUndefined();
    expect(store.get(callPanelRoomAtom)).toBe(ROOM_ID);
  });

  it("leave another room's side transcript open when they show this call's in the window", () => {
    const store = inOwnCall();
    const other = { roomId: '!other:example.org', replacedCall: false };
    store.set(transcriptPanelAtom, other);
    render('transcribing', store);

    act(() => transcript()?.click());
    expect(store.get(settings()).transcript).toBe(true);
    expect(store.get(transcriptPanelAtom)).toEqual(other);
  });

  it("keep the window's Transcript switch, without Pause, while transcripts are unavailable", () => {
    const store = inOwnCall();
    render('transcribing', store);
    act(() => transcript()?.click());

    // MindRoom went away: the window still shows what it read, and the switch still hides it.
    act(() => {
      store.set(liveTranscriptAtom, { roomId: ROOM_ID, call: CALL, lines: [], names: {} });
      store.set(callTranscriptionAtom, { roomId: ROOM_ID, status: 'unavailable' });
    });
    expect(labels()).toEqual(['Transcript']);
    expect(transcript()?.getAttribute('aria-pressed')).toBe('true');
    act(() => transcript()?.click());
    expect(store.get(settings()).transcript).toBe(false);
    expect(transcript()?.getAttribute('aria-pressed')).toBe('false');
    expect(status()).toBe('Transcripts are unavailable');
  });

  it("offer Transcript without Pause in a call with an agent, opening it in its conversation's panel", () => {
    const store = inAgentCall();
    store.set(settings(), { mode: 'docked' });
    render('transcribing', store);
    expect(labels()).toEqual(['Live transcript']);
    expect(status()).toBe('');

    // The call panel shows in the conversation the call started from: the transcript takes its place.
    act(() => transcript()?.click());
    expect(store.get(transcriptPanelAtom)?.roomId).toBe(ORIGIN_ID);
    expect(store.get(transcriptPanelAtom)?.replacedCall).toBe(store.get(activeCallAtom)?.call);
    expect(store.get(callPanelRoomAtom)).toBeUndefined();

    act(() => store.set(callTranscriptionAtom, { roomId: ROOM_ID, status: 'unavailable' }));
    expect(status()).toBe('Transcripts are unavailable');
  });

  it('toggle the live transcript inside the floating window of a call with an agent', () => {
    const store = inAgentCall();
    store.set(transcriptPanelAtom, { roomId: ORIGIN_ID, replacedCall: false });
    render('transcribing', store);
    expect(labels()).toEqual(['Live transcript']);

    act(() => transcript()?.click());
    expect(store.get(settings()).transcript).toBe(true);
    expect(transcript()?.getAttribute('aria-pressed')).toBe('true');
    // The window stays on the conversation's call view, and its side transcript closes.
    expect(store.get(callPanelRoomAtom)).toBe(ORIGIN_ID);
    expect(store.get(transcriptPanelAtom)).toBeUndefined();
  });

  it.each([
    ['docked', ScreenSize.Desktop],
    ['floating', ScreenSize.Mobile],
  ] as const)('open the side panel while the call view is %s on %s, as before', (mode, size) => {
    const store = inOwnCall();
    store.set(settings(), { mode });
    render('transcribing', store, size);

    act(() => transcript()?.click());
    expect(store.get(transcriptPanelAtom)).toEqual({ roomId: ROOM_ID, replacedCall: true });
    expect(store.get(settings()).transcript).toBeUndefined();
    expect(transcript()?.hasAttribute('aria-pressed')).toBe(false);
  });
});

// Read anew each time: the registry makes a new atom after each test clears it.
const settings = () => getCallWindowSettingsAtom('@ann:example.org');
const transcript = () =>
  container.querySelector<HTMLButtonElement>(
    '[aria-label="Live transcript"], [aria-label="Transcript"]'
  );

const ORIGIN_ID = '!conversation:example.org';

/** This device is in a call with an agent in the room, started from another conversation. */
const inAgentCall = () => {
  const store = createStore();
  store.set(activeCallAtom, {
    kind: 'agent',
    agentUserId: '@mindroom_helper:example.org',
    origin: { roomId: ORIGIN_ID },
    call: {
      room: { roomId: ROOM_ID },
      subscribe: () => () => undefined,
      getState: () => ({ phase: 'connected' }),
    },
  } as unknown as ActiveCall);
  store.set(callPanelRoomAtom, ORIGIN_ID);
  return store;
};

/** This device is in the room's call, whose view is open. */
const inOwnCall = () => {
  const store = createStore();
  store.set(activeCallAtom, {
    kind: 'room',
    call: {
      room: { roomId: ROOM_ID },
      subscribe: () => () => undefined,
      getState: () => ({ phase: 'connected' }),
    },
  } as unknown as ActiveCall);
  store.set(callPanelRoomAtom, ROOM_ID);
  return store;
};
