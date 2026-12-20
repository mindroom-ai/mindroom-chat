// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { EventType, MatrixEvent, Room, RoomMember, createClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { createSessionId } from '../../matrix/session/sessions';
import { archivedRoomsAtom, navigationRoomsAtom } from '../../matrix/state/archivedRooms';
import { allRoomsAtom } from '../../matrix/state/roomList';
import {
  clearMeetingDetectionStore,
  getMeetingDetectionAtom,
} from '../../preferences/meetingDetection';
import '../../ui/__tests__/kitSetup';
import { MeetingDetectionSettings } from './MeetingDetectionSettings';
import type { LocalWatcherStatus } from './meetingCaptureState';

const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
const sessionId = createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId());
const work = '!work:example.org';
const recent = '!recent:example.org';
const notes = '!notes:example.org';
const ordinary = '!ordinary:example.org';
const agentId = '@mindroom_helper:example.org';
const saved = '!saved:example.org';
const capture = vi.hoisted(() => ({
  status: undefined as LocalWatcherStatus | undefined,
  retry: vi.fn(),
}));
vi.mock('./meetingCaptureState', () => ({
  useLocalMeetingWatcherStatus: () => capture.status,
  recheckLocalWatcher: capture.retry,
}));
vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});

afterEach(() => {
  clearMeetingDetectionStore(sessionId);
  capture.status = undefined;
  capture.retry.mockClear();
});

function rig(
  initial?: { enabled: boolean; roomId: string | null },
  savedName?: string,
  archived: string[] = []
) {
  const store = createStore();
  store.set(archivedRoomsAtom, new Set(archived));
  const pref = getMeetingDetectionAtom(sessionId);
  if (initial) store.set(pref, initial);
  const ids = [work, recent, notes, ordinary, '!encrypted:example.org'];
  const names: Record<string, string> = {
    [work]: 'Work project',
    [recent]: 'Work project',
    [notes]: 'Meeting notes',
    [ordinary]: 'Ordinary room',
  };
  if (savedName) {
    ids.push(saved);
    names[saved] = savedName;
  }
  const rooms = ids.map((id) => {
    const room = new Room(id, mx, mx.getSafeUserId());
    const agent = new RoomMember(id, agentId);
    agent.membership = 'join';
    return Object.assign(room, {
      name: names[id] ?? id,
      getLastActiveTimestamp: () => (id === ordinary ? 3 : id === recent ? 2 : 1),
      getMyMembership: () => (id === saved ? 'leave' : 'join'),
      hasEncryptionStateEvent: () => id.startsWith('!encrypted:'),
      getJoinedMembers: () =>
        id === work || id === notes || id.startsWith('!encrypted:') ? [agent] : [],
    });
  });
  vi.spyOn(mx, 'getRoom').mockImplementation(
    (id) => rooms.find((room) => room.roomId === id) ?? null
  );
  // A cached agent DM may be a picker hint even before its member list arrives.
  vi.spyOn(mx, 'getAccountData').mockImplementation((type) =>
    type === EventType.Direct
      ? new MatrixEvent({ type, content: { [agentId]: [recent] } })
      : undefined
  );
  const network = vi.spyOn(mx, 'getVersions');
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: rooms.map(({ roomId }) => roomId) });
  const permission = vi.fn();
  render(
    <Provider store={store}>
      <ClientConfigProvider value={{}}>
        <MatrixClientProvider value={mx}>
          <MeetingDetectionSettings
            permissions={{ microphone: 'denied', systemAudio: 'restricted' }}
            permission={permission}
          />
        </MatrixClientProvider>
      </ClientConfigProvider>
    </Provider>
  );
  return { store, pref, permission, network };
}

it('does not select a conversation for you; it lists only eligible candidates without probing', () => {
  const { store, pref, network } = rig();
  const toggle = screen.getByRole('switch');
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(toggle);
  expect(store.get(pref)).toEqual({ enabled: true, roomId: null });
  fireEvent.click(screen.getByRole('button', { name: 'Transcript destination' }));
  const rows = screen.getAllByRole('menuitemradio');
  expect(rows.map((item) => item.textContent)).toEqual([
    expect.stringContaining(recent),
    'Meeting notes',
    expect.stringContaining(work),
    'Ordinary room',
  ]);
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: recent } });
  expect(screen.getAllByRole('menuitemradio')).toHaveLength(1);
  expect(screen.getByRole('menuitemradio').textContent).toContain(recent);
  fireEvent.change(search, { target: { value: 'project' } });
  expect(screen.getAllByRole('menuitemradio')).toHaveLength(2);
  fireEvent.click(screen.getByRole('menuitemradio', { name: /!work:example.org/ }));
  expect(store.get(pref)).toEqual({ enabled: true, roomId: work });
  expect(network).not.toHaveBeenCalled();
});

it('allows choosing an eligible room hidden from navigation by archiving', () => {
  const { store, pref } = rig({ enabled: true, roomId: null }, undefined, [notes]);
  expect(store.get(navigationRoomsAtom)).not.toContain(notes);
  fireEvent.click(screen.getByRole('button', { name: 'Transcript destination' }));
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Meeting notes' }));
  expect(store.get(pref)).toEqual({ enabled: true, roomId: notes });
});

it('keeps a missing saved destination visible and offers clear, retry and permission actions', () => {
  capture.status = { phase: 'unavailable', roomId: saved, reason: 'roomMissing' };
  const { store, pref, permission } = rig({ enabled: true, roomId: saved });
  const picker = screen.getByRole('button', { name: 'Transcript destination' });
  expect(picker.textContent).toContain(saved);
  expect(screen.getByText(/no longer available|not available yet/i)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(capture.retry).toHaveBeenCalledWith(mx);
  const buttons = screen.getAllByRole('button', { name: 'Open System Settings' });
  fireEvent.click(buttons[0]!);
  fireEvent.click(buttons[1]!);
  expect(permission.mock.calls).toEqual([['microphone'], ['system-audio']]);
  fireEvent.click(picker);
  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
  expect(store.get(pref)).toEqual({ enabled: true, roomId: null });
});

it('disambiguates an unlisted saved room with the same name as eligible rooms', () => {
  rig({ enabled: true, roomId: saved }, 'Work project');
  const picker = screen.getByRole('button', { name: 'Transcript destination' });
  expect(picker.textContent).toContain(saved);
  fireEvent.click(picker);
  const current = screen.getByRole<HTMLButtonElement>('menuitemradio', { checked: true });
  expect(current.textContent).toContain(saved);
  expect(current.disabled).toBe(true);
  expect(screen.getByRole('menuitemradio', { name: /!work:example.org/ })).toBeTruthy();
});

it.each([true, false])('explains the verified audience (private: %s)', (personal) => {
  capture.status = {
    phase: 'ready',
    roomId: work,
    destination: { id: work, label: 'Work project', personal },
  };
  rig({ enabled: true, roomId: work });
  expect(screen.getByText(personal ? /^Private/ : /^Shared.*Confirm/)).toBeTruthy();
  expect(screen.getByRole('status').textContent).toBe('Destination ready');
  expect(screen.getAllByRole('button', { name: 'Open System Settings' })).toHaveLength(2);
});
