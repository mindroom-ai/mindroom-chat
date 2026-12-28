// @vitest-environment jsdom
import { DestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import { EventEmitter } from 'events';
import { Provider, createStore } from 'jotai';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientEvent, type MatrixClient } from 'matrix-js-sdk';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { allInvitesAtom } from '../matrix/state/inviteList';
import { settingsAtom } from '../preferences/settings';
import { MESSAGE_NOTIFY_MAX_AGE_MS } from './messageNotificationRules';
import { InviteNotifications } from './InviteNotifications';
import { raiseOnce } from './notifiedOnce';
import { playChime } from './playChime';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});
vi.mock('./playChime', () => ({ playChime: vi.fn(() => Promise.resolve()) }));

const ME = '@me:example.org';

class FakeNotification {
  static permission = 'granted';

  static shown: FakeNotification[] = [];

  onclick: (() => void) | null = null;

  close = vi.fn();

  constructor(
    public title: string,
    public options: NotificationOptions
  ) {
    FakeNotification.shown.push(this);
  }
}

const invitedRooms: string[] = [];
let sync: { state: string; fromCache?: boolean } = { state: 'PREPARED', fromCache: true };
const emitter = Object.assign(new EventEmitter(), {
  getUserId: () => ME,
  getSyncState: () => sync.state,
  getSyncStateData: () => ({ fromCache: sync.fromCache }),
  getRooms: () => invitedRooms.map((roomId) => ({ roomId, getMyMembership: () => 'invite' })),
});
const client = emitter as unknown as MatrixClient;

let store = createStore();
let renderer: ReactTestRenderer | undefined;
let currentPath = '/home/';

function NotificationsWithDestinations() {
  currentPath = useLocation().pathname;
  const navigate = useNavigate();
  return (
    <DestinationTestProvider navigate={(path) => void navigate(path)}>
      <InviteNotifications />
    </DestinationTestProvider>
  );
}

const render = () =>
  act(() => {
    currentPath = '/home/';
    // The production shell seeds the invite list before mounting the notifier.
    store.set(allInvitesAtom, { type: 'INITIALIZE', rooms: invitedRooms });
    renderer = create(
      <Provider store={store}>
        <MatrixClientProvider value={client}>
          <MemoryRouter initialEntries={['/home/']}>
            <NotificationsWithDestinations />
          </MemoryRouter>
        </MatrixClientProvider>
      </Provider>
    );
  });

/** A sync delivers an invite to `roomId`. */
const invite = (roomId: string) =>
  act(() => {
    invitedRooms.push(roomId);
    store.set(allInvitesAtom, { type: 'PUT', roomId });
  });

/** The client applies a sync from the server. */
const serverSync = () =>
  act(() => {
    sync = { state: 'SYNCING' };
    emitter.emit(ClientEvent.Sync, 'SYNCING', 'PREPARED', {});
  });

const bodies = () => FakeNotification.shown.map((note) => note.options.body);

describe('InviteNotifications', () => {
  beforeEach(() => {
    FakeNotification.shown = [];
    vi.stubGlobal('Notification', FakeNotification);
    localStorage.clear();
    invitedRooms.length = 0;
    sync = { state: 'PREPARED', fromCache: true };
    store = createStore();
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.mocked(playChime).mockClear();
  });

  it('announces no invite of the first sync from the server, and a later one once', () => {
    render();
    // The sync that catches up after a start from the store: the invite came before this start.
    invite('!before:example.org');
    serverSync();
    expect(FakeNotification.shown).toHaveLength(0);

    invite('!new:example.org');
    expect(bodies()).toEqual(['You have 1 new invitation request.']);
    expect(playChime).toHaveBeenCalledTimes(1);
  });

  it('announces a room again once its earlier invite left the list', () => {
    sync = { state: 'SYNCING' };
    render();
    invite('!again:example.org');
    act(() => {
      invitedRooms.length = 0;
      store.set(allInvitesAtom, { type: 'DELETE', roomId: '!again:example.org' });
    });
    invite('!again:example.org');
    expect(FakeNotification.shown).toHaveLength(2);
  });

  it('stays quiet for an invite another tab announced already', () => {
    sync = { state: 'SYNCING' };
    render();
    raiseOnce(ME, ['invite:!shared:example.org'], () => undefined);
    invite('!shared:example.org');
    invite('!mine:example.org');
    expect(bodies()).toEqual(['You have 1 new invitation request.']);
  });

  it('respects notification settings without re-announcing old invites when they change', () => {
    const setNotifications = (enabled: boolean) =>
      store.set(settingsAtom, {
        ...store.get(settingsAtom),
        showNotifications: enabled,
        isNotificationSounds: enabled,
      });
    sync = { state: 'SYNCING' };
    setNotifications(false);
    render();
    invite('!muted:example.org');
    expect(playChime).not.toHaveBeenCalled();
    expect(bodies()).toEqual([]);

    const claim = vi.fn();
    raiseOnce(ME, ['invite:!muted:example.org'], claim);
    expect(claim).not.toHaveBeenCalled();

    // An expired device claim must not make an invite that is still listed new again.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + MESSAGE_NOTIFY_MAX_AGE_MS + 1);
    act(() => setNotifications(true));
    expect(playChime).not.toHaveBeenCalled();
    expect(bodies()).toEqual([]);

    invite('!unmuted:example.org');
    expect(playChime).toHaveBeenCalledOnce();
    expect(bodies()).toEqual(['You have 1 new invitation request.']);
  });

  it('shows the desktop main window and opens invitations when clicked', () => {
    const showMainWindow = vi.fn(async () => ({ ok: true as const, value: undefined }));
    const focus = vi.spyOn(window, 'focus').mockImplementation(() => undefined);
    Object.defineProperty(window, 'mindroomDesktop', {
      configurable: true,
      value: { showMainWindow },
    });
    try {
      sync = { state: 'SYNCING' };
      render();
      invite('!open-me:example.org');

      expect(FakeNotification.shown).toHaveLength(1);
      const note = FakeNotification.shown[0]!;
      act(() => note.onclick?.());

      expect(showMainWindow).toHaveBeenCalledOnce();
      expect(focus).toHaveBeenCalledOnce();
      expect(note.close).toHaveBeenCalledOnce();
      expect(currentPath).toBe('/activity/invites/');
    } finally {
      focus.mockRestore();
      Reflect.deleteProperty(window, 'mindroomDesktop');
    }
  });
});
