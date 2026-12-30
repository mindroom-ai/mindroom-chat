// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { Capacitor } from '@capacitor/core';
import { Provider, createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventType, MatrixEvent, RoomEvent, type IPushRules } from 'matrix-js-sdk';
import { mDirectAtom } from '../matrix/state/mDirectList';
import type { CallMember } from './callMemberships';
import * as callRings from './callRings';
import type { IncomingRing } from './callRings';
import {
  activeCallAtom,
  callPanelRoomAtom,
  callStartingAtom,
  callStartProblemAtom,
  type ActiveCall,
  type StartCallResult,
} from './callStore';
import { IncomingCalls } from './IncomingCalls';
import type { CallPhase } from './RoomCall';

const ROOM_ID = '!direct:calls.test';
const ME = '@me:calls.test';
const THIS_DEVICE = 'DESKTOP';
const PHONE = 'PHONE';

const calls = vi.hoisted(() => ({
  ring: undefined as ((ring: IncomingRing) => void) | undefined,
  /** What Answer's start resolves with; a test answers it after switching accounts. */
  answer: undefined as ((result: StartCallResult) => void) | undefined,
  settings: false,
  nativeIOS: false,
  androidPushConfigured: false,
  stopRingtone: vi.fn(),
  startRingtone: vi.fn(),
  navigateRoom: vi.fn(),
  rememberHandledRing: vi.fn(),
  members: [{ userId: '@maya:calls.test', deviceId: 'CALLER' }] as Omit<CallMember, 'createdTs'>[],
}));
const client = Object.assign(new EventEmitter(), {
  clientRunning: true,
  pushRules: undefined as IPushRules | undefined,
  getRoom: (roomId: string) => ({ roomId, getMember: () => null, membersLoaded: () => true }),
  getSafeUserId: () => ME,
  getDeviceId: (): string | null => THIS_DEVICE,
  decryptEventIfNeeded: async () => undefined,
  matrixRTC: { getRoomSession: () => ({}) },
});

vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));
vi.mock('../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({ navigateRoom: calls.navigateRoom }),
}));
vi.mock('../matrix/hooks/useRoomMeta', () => ({ useRoomName: () => 'Maya' }));
vi.mock('../preferences/useSetting', () => ({ useSetting: () => [calls.settings] }));
vi.mock('../native/nativeSso', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../native/nativeSso')>();
  return {
    ...actual,
    isNativeIOS: () => calls.nativeIOS || actual.isNativeIOS(),
  };
});
vi.mock('../native/androidPushConfig', () => ({
  useNativeAndroidPushConfigured: () => calls.androidPushConfigured,
}));
vi.mock('./ringtone', () => ({
  startRingtone: () => {
    calls.startRingtone();
    return calls.stopRingtone;
  },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('./callRings', () => ({
  watchRings: (_mx: unknown, { onRing }: { onRing: (ring: IncomingRing) => void }) => {
    calls.ring = onRing;
    return () => undefined;
  },
  declineRing: vi.fn(async () => undefined),
  rememberHandledRing: calls.rememberHandledRing,
}));
vi.mock('./callMemberships', () => ({ activeMemberships: () => calls.members }));
vi.mock('./CallTile', () => ({ CallMemberAvatar: () => null }));
vi.mock('./callStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./callStore')>()),
  useCallActions: () => ({
    startCall: () =>
      new Promise<StartCallResult>((resolve) => {
        calls.answer = resolve;
      }),
  }),
}));
vi.mock('./IncomingCalls.css', () => ({ Card: 'card' }));
vi.mock('../ui/glass/GlassPrimitives', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ui/glass/GlassPrimitives')>()),
  Surface: ({ children, ...props }: Record<string, unknown> & { children?: React.ReactNode }) =>
    React.createElement('section', props, children),
}));
vi.mock('folds', async (importOriginal) => {
  const plain =
    (tag: string) =>
    ({
      children,
      before: _before,
      ...props
    }: Record<string, unknown> & { children?: React.ReactNode }) =>
      React.createElement(tag, props, children);
  return {
    ...(await importOriginal<typeof import('folds')>()),
    Box: plain('div'),
    Button: plain('button'),
    Text: plain('span'),
    Icon: () => null,
    Icons: { Phone: 'Phone', PhoneDown: 'PhoneDown' },
  };
});

const pressRingButton = (renderer: ReactTestRenderer, action: 'ignore' | 'answer' | 'reject') => {
  const [label] = renderer.root.findAllByProps({
    children: `sharedUi.callEmbedProvider.${action}`,
  });
  let button: ReactTestInstance | undefined = label;
  while (button && button.type !== 'button') button = button.parent ?? undefined;
  expect(button).toBeDefined();
  act(() => {
    button?.props.onClick();
  });
};

/** Shows a ring from Maya and presses Answer. */
const answerRing = (store: ReturnType<typeof createStore>): ReactTestRenderer => {
  const renderer = mountAndRing(store);
  pressRingButton(renderer, 'answer');
  return renderer;
};

afterEach(() => {
  client.clientRunning = true;
  client.pushRules = undefined;
  calls.ring = undefined;
  calls.answer = undefined;
  calls.settings = false;
  calls.nativeIOS = false;
  calls.androidPushConfigured = false;
  calls.startRingtone.mockClear();
  calls.stopRingtone.mockClear();
  calls.rememberHandledRing.mockReset();
  sessionStorage.clear();
  calls.members = [{ userId: '@maya:calls.test', deviceId: 'CALLER' }];
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('IncomingCalls Answer', () => {
  it("opens the room's call panel with why the call did not start", async () => {
    const store = createStore();
    const renderer = answerRing(store);
    await act(async () => {
      calls.answer?.('busy');
      await Promise.resolve();
    });

    expect(store.get(callStartProblemAtom)).toEqual({ roomId: ROOM_ID, result: 'busy' });
    expect(store.get(callPanelRoomAtom)).toBe(ROOM_ID);
    act(() => renderer.unmount());
  });

  it('leaves the next account nothing when the account that answered went away meanwhile', async () => {
    const store = createStore();
    const renderer = answerRing(store);
    // The account switches while the call starts: its client stops and the start fails.
    act(() => renderer.unmount());
    client.clientRunning = false;
    await act(async () => {
      calls.answer?.('failed');
      await Promise.resolve();
    });

    expect(store.get(callStartProblemAtom)).toBeUndefined();
    expect(store.get(callPanelRoomAtom)).toBeUndefined();
  });
});

const mountIncomingCalls = (store: ReturnType<typeof createStore>) => {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(
      <Provider store={store}>
        <IncomingCalls />
      </Provider>
    );
  });
  return renderer;
};

const mountAndRing = (store: ReturnType<typeof createStore>, eventId = '$ring') => {
  const renderer = mountIncomingCalls(store);
  act(() => {
    calls.ring?.({
      roomId: ROOM_ID,
      eventId,
      sender: '@maya:calls.test',
      video: false,
      expiresAt: Date.now() + 30_000,
    });
  });
  return renderer;
};

describe('IncomingCalls handling', () => {
  it.each(['ignore', 'answer', 'reject'] as const)('remembers the exact ring on %s', (action) => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const renderer = mountAndRing(createStore());
    pressRingButton(renderer, action);
    expect(calls.rememberHandledRing).toHaveBeenCalledExactlyOnceWith(ME, '$ring', 1_030_000);
    expect(renderer.toJSON()).toBeNull();
    act(() => renderer.unmount());
  });

  it.each([
    { label: 'same device', deviceId: THIS_DEVICE },
    { label: 'unknown member device', deviceId: '' },
    { label: 'unknown current device', deviceId: PHONE, currentDevice: null },
    { label: 'screen only', deviceId: 'DESKTOP-screen', screenOnly: true },
    { label: 'screen companion', deviceId: 'DESKTOP-screen', screenParentDeviceId: THIS_DEVICE },
    { label: 'different device', deviceId: PHONE, handled: true },
  ])('clears the card during startup with $label, persisting only a proven answer', (row) => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    if (row.currentDevice === null) vi.spyOn(client, 'getDeviceId').mockReturnValue(null);
    const store = createStore();
    store.set(callStartingAtom, { roomId: ROOM_ID });
    const renderer = mountAndRing(store);
    calls.members.push({
      userId: ME,
      deviceId: row.deviceId,
      screenOnly: row.screenOnly,
      screenParentDeviceId: row.screenParentDeviceId,
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(renderer.toJSON()).toBeNull();
    if (row.handled) {
      expect(calls.rememberHandledRing).toHaveBeenCalledExactlyOnceWith(ME, '$ring', 1_030_000);
    } else {
      expect(calls.rememberHandledRing).not.toHaveBeenCalled();
    }
    act(() => renderer.unmount());
  });

  it('remembers a ring when this tab starts a call in its room', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const store = createStore();
    const renderer = mountAndRing(store);
    const state = { phase: 'connected' };
    act(() => {
      store.set(activeCallAtom, {
        call: { room: { roomId: ROOM_ID }, getState: () => state },
        kind: 'room',
      } as ActiveCall);
    });
    expect(calls.rememberHandledRing).toHaveBeenCalledExactlyOnceWith(ME, '$ring', 1_030_000);
    expect(renderer.toJSON()).toBeNull();
    act(() => renderer.unmount());
  });

  it.each([
    { label: 'fails with a provisional local row', phase: 'failed', rosterDevice: THIS_DEVICE },
    { label: 'connects before the roster echo', phase: 'connected', rosterDevice: undefined },
    { label: 'fails after another device answers', phase: 'failed', rosterDevice: PHONE },
  ] as const)(
    'keeps a callback eligible only without proof when setup $label',
    async ({ phase, rosterDevice }) => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      const actual = await vi.importActual<typeof callRings>('./callRings');
      vi.spyOn(callRings, 'watchRings').mockImplementation(actual.watchRings);
      calls.rememberHandledRing.mockImplementation(actual.rememberHandledRing);
      const store = createStore();
      const changes = new EventEmitter();
      let state: { phase: CallPhase } = { phase: 'connecting' };
      const call = {
        room: { roomId: ROOM_ID },
        getState: () => state,
        subscribe: (listener: () => void) => {
          changes.on('change', listener);
          return () => {
            changes.off('change', listener);
          };
        },
      };
      store.set(activeCallAtom, { call, kind: 'room' } as unknown as ActiveCall);
      store.set(callPanelRoomAtom, ROOM_ID);

      const callback = new MatrixEvent({
        type: EventType.RTCNotification,
        event_id: '$callback',
        room_id: ROOM_ID,
        sender: '@maya:calls.test',
        origin_server_ts: Date.now(),
        content: { notification_type: 'ring', 'm.mentions': { user_ids: [ME] } },
      });
      const deliver = () =>
        act(async () => {
          client.emit(RoomEvent.Timeline, callback, undefined, false, false, { liveEvent: true });
        });

      const callerRoster = calls.members;
      const first = mountIncomingCalls(store);
      let handlingDuringSetup: number;
      try {
        await deliver();
        expect(first.toJSON()).toBeNull();
        calls.members = rosterDevice ? [{ userId: ME, deviceId: rosterDevice }] : [];
        act(() => {
          vi.advanceTimersByTime(1000);
        });
        handlingDuringSetup = calls.rememberHandledRing.mock.calls.length;
        act(() => {
          state = { phase };
          changes.emit('change');
        });
        expect(first.toJSON()).toBeNull();
        act(() => {
          store.set(activeCallAtom, undefined);
          store.set(callPanelRoomAtom, undefined);
        });
        expect(first.toJSON()).toBeNull();
      } finally {
        act(() => first.unmount());
      }

      // Any provisional membership has been withdrawn by the time the tab reloads.
      calls.members = callerRoster;
      const reloaded = mountIncomingCalls(createStore());
      try {
        await deliver();
        const answers = reloaded.root.findAllByProps({
          children: 'sharedUi.callEmbedProvider.answer',
        });
        expect(answers.length > 0).toBe(rosterDevice === THIS_DEVICE);
        expect(handlingDuringSetup).toBe(rosterDevice === PHONE ? 1 : 0);
      } finally {
        act(() => reloaded.unmount());
      }
    }
  );

  it('keeps Answer while another device remains, then clears without remembering an empty roster', () => {
    vi.useFakeTimers();
    const renderer = mountAndRing(createStore());
    calls.members = [{ userId: '@other:calls.test', deviceId: 'OTHER' }];
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(
      renderer.root.findAllByProps({ children: 'sharedUi.callEmbedProvider.answer' })
    ).not.toHaveLength(0);
    expect(calls.rememberHandledRing).not.toHaveBeenCalled();

    calls.members = [];
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(renderer.toJSON()).toBeNull();
    expect(calls.rememberHandledRing).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });

  it('clears an expired ring without remembering it', () => {
    vi.useFakeTimers();
    const renderer = mountAndRing(createStore());
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(renderer.toJSON()).toBeNull();
    expect(calls.rememberHandledRing).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });
});

describe('IncomingCalls ring alerts', () => {
  it('stops the web ringtone on native iOS on hide and restarts on resume only while the ring is still live', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    calls.settings = true;
    calls.nativeIOS = true;
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });

    const renderer = mountAndRing(createStore());
    expect(calls.startRingtone).toHaveBeenCalledTimes(1);
    expect(calls.stopRingtone).not.toHaveBeenCalled();

    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(calls.stopRingtone).toHaveBeenCalledTimes(1);

    // Resuming while the ring is still live restarts the ringtone.
    act(() => {
      vi.setSystemTime(1_010_000);
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(calls.startRingtone).toHaveBeenCalledTimes(2);

    // Hide again, let the ring expire without running the 1 s cleanup interval, then resume.
    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(calls.stopRingtone).toHaveBeenCalledTimes(2);

    act(() => {
      vi.setSystemTime(1_030_000);
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(calls.startRingtone).toHaveBeenCalledTimes(2);

    act(() => renderer.unmount());
  });

  it.each([false, true])(
    'starts the ringtone on first render even before call memberships are populated (nativeIOS=%s)',
    (nativeIOS) => {
      calls.settings = true;
      calls.nativeIOS = nativeIOS;
      calls.members = [];

      const renderer = mountAndRing(createStore(), `$empty-members-${nativeIOS}`);
      expect(calls.startRingtone).toHaveBeenCalledTimes(1);

      act(() => renderer.unmount());
    }
  );

  it('starts the ringtone on first resume when a ring arrived while hidden before memberships loaded', () => {
    calls.settings = true;
    calls.nativeIOS = true;
    calls.members = [];
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });

    const renderer = mountAndRing(createStore(), '$hidden-first');
    expect(calls.startRingtone).not.toHaveBeenCalled();

    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(calls.startRingtone).toHaveBeenCalledTimes(1);

    act(() => renderer.unmount());
  });

  it('silences ringtone and desktop alert for a muted non-m.direct room while keeping the card visible', () => {
    calls.settings = true;
    const notifications: string[] = [];
    class RecordedNotification {
      static permission = 'granted';

      onclick: (() => void) | null = null;

      constructor(title: string) {
        notifications.push(title);
      }

      close() {}
    }
    vi.stubGlobal('Notification', RecordedNotification);
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);

    client.pushRules = {
      global: {
        override: [
          {
            rule_id: ROOM_ID,
            default: false,
            enabled: true,
            conditions: [{ kind: 'event_match', key: 'room_id', pattern: ROOM_ID }],
            actions: [],
          },
        ],
      },
    } as unknown as IPushRules;

    // Non-m.direct muted room: card renders, no ringtone and no desktop notification.
    const nonDirectStore = createStore();
    const mutedRenderer = mountAndRing(nonDirectStore, '$muted-ring');
    expect(
      mutedRenderer.root
        .findAllByType('section')
        .filter((node) => node.props['data-incoming-call'] === ROOM_ID)
    ).toHaveLength(1);
    expect(calls.startRingtone).not.toHaveBeenCalled();
    expect(notifications).toEqual([]);
    act(() => mutedRenderer.unmount());

    // An m.direct room keeps ringing.
    const directStore = createStore();
    directStore.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set([ROOM_ID]) });
    const directRenderer = mountAndRing(directStore, '$direct-ring');
    expect(calls.startRingtone).toHaveBeenCalledTimes(1);
    expect(notifications).toHaveLength(1);
    act(() => directRenderer.unmount());
  });

  it('shows the desktop main window and opens the room when a call notification is clicked', () => {
    calls.settings = true;
    const shown: { onclick: (() => void) | null; close: ReturnType<typeof vi.fn> }[] = [];
    class ClickableNotification {
      static permission = 'granted';

      onclick: (() => void) | null = null;

      close = vi.fn();

      constructor() {
        shown.push(this);
      }
    }
    const showMainWindow = vi.fn(async () => ({ ok: true as const, value: undefined }));
    vi.stubGlobal('Notification', ClickableNotification);
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    vi.spyOn(window, 'focus').mockImplementation(() => undefined);
    Object.defineProperty(window, 'mindroomDesktop', {
      configurable: true,
      value: { showMainWindow, isWindowFocused: () => false },
    });
    const store = createStore();
    store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set([ROOM_ID]) });
    let directRenderer: ReactTestRenderer | undefined;
    try {
      directRenderer = mountAndRing(store, '$desktop-ring');
      expect(shown).toHaveLength(1);
      act(() => shown[0]?.onclick?.());
      expect(showMainWindow).toHaveBeenCalledOnce();
      expect(shown[0]?.close).toHaveBeenCalled();
      expect(calls.navigateRoom).toHaveBeenCalledWith(ROOM_ID);
    } finally {
      act(() => directRenderer?.unmount());
      Reflect.deleteProperty(window, 'mindroomDesktop');
    }
  });

  it('raises a call notification when the desktop window is hidden even if the DOM reports visible and focused', () => {
    calls.settings = true;
    const shown: unknown[] = [];
    class RecordingNotification {
      static permission = 'granted';

      close = vi.fn();

      constructor() {
        shown.push(this);
      }
    }
    vi.stubGlobal('Notification', RecordingNotification);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    Object.defineProperty(window, 'mindroomDesktop', {
      configurable: true,
      value: { isWindowFocused: () => false },
    });
    const store = createStore();
    store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set([ROOM_ID]) });
    let directRenderer: ReactTestRenderer | undefined;
    try {
      directRenderer = mountAndRing(store, '$desktop-hidden-ring');
      expect(shown).toHaveLength(1);
    } finally {
      act(() => directRenderer?.unmount());
      Reflect.deleteProperty(window, 'mindroomDesktop');
    }
  });

  it('uses a profile-scoped per-event ring tag on desktop and a room-scoped tag on web', () => {
    calls.settings = true;
    const tags: (string | undefined)[] = [];
    class TagRecordingNotification {
      static permission = 'granted';

      close = vi.fn();

      constructor(_title: string, options?: NotificationOptions) {
        tags.push(options?.tag);
      }
    }
    vi.stubGlobal('Notification', TagRecordingNotification);
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const store = createStore();
    store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set([ROOM_ID]) });

    const webRenderer = mountAndRing(store, '$web-ring');
    act(() => webRenderer.unmount());

    Object.defineProperty(window, 'mindroomDesktop', {
      configurable: true,
      value: { profiles: { currentId: 'work' }, isWindowFocused: () => false },
    });
    let desktopRenderer: ReactTestRenderer | undefined;
    try {
      desktopRenderer = mountAndRing(store, '$desktop-ring-1');
    } finally {
      act(() => desktopRenderer?.unmount());
      Reflect.deleteProperty(window, 'mindroomDesktop');
    }

    expect(tags).toEqual([`call-ring-${ROOM_ID}`, `work:call-ring-${ROOM_ID}:$desktop-ring-1`]);
  });

  it('silences the web ringtone while hidden on native Android when FCM is configured and plays it while visible', () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    calls.androidPushConfigured = true;
    calls.settings = true;
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });

    const renderer = mountAndRing(createStore(), '$android-hidden-ring');
    expect(calls.startRingtone).not.toHaveBeenCalled();

    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(calls.startRingtone).toHaveBeenCalledTimes(1);

    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(calls.stopRingtone).toHaveBeenCalledTimes(1);

    act(() => renderer.unmount());
  });

  it('keeps the web ringtone playing while hidden on native Android when FCM is not configured', () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    calls.androidPushConfigured = false;
    calls.settings = true;
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });

    const renderer = mountAndRing(createStore(), '$android-unconfigured-hidden-ring');
    expect(calls.startRingtone).toHaveBeenCalledTimes(1);

    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(calls.stopRingtone).not.toHaveBeenCalled();

    act(() => renderer.unmount());
  });

  it('keeps the web ringtone playing while hidden on Electron desktop', () => {
    calls.settings = true;
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    Object.defineProperty(window, 'mindroomDesktop', {
      configurable: true,
      value: { isWindowFocused: () => false },
    });

    let renderer: ReactTestRenderer | undefined;
    try {
      renderer = mountAndRing(createStore(), '$desktop-hidden-ringtone');
      expect(calls.startRingtone).toHaveBeenCalledTimes(1);
      act(() => {
        Object.defineProperty(document, 'visibilityState', {
          value: 'visible',
          configurable: true,
        });
        document.dispatchEvent(new Event('visibilitychange'));
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(calls.stopRingtone).not.toHaveBeenCalled();
    } finally {
      act(() => renderer?.unmount());
      Reflect.deleteProperty(window, 'mindroomDesktop');
    }
  });
});
