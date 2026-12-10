// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { phoneDrawerOpenAtom } from '../../members/useMembersDrawer';
import { createRoomModalAtom } from '../../navigation/createRoomModal';
import { createSpaceModalAtom } from '../../navigation/createSpaceModal';
import { desktopAccessModalAtom } from '../../navigation/desktopAccessModal';
import { phoneNavDrawerOpenAtom, phoneSheetOpenAtom } from '../../navigation/phoneNavDrawer';
import { roomSettingsAtom } from '../../navigation/roomSettingsState';
import { roomTriggersDialogAtom } from '../../navigation/roomTriggersDialog';
import { settingsModalAtom } from '../../navigation/settingsModal';
import { shortcutHelpOpenAtom } from '../../navigation/shortcutHelpState';
import { tourAtom } from '../../navigation/tourState';
import { userRoomProfileAtom } from '../../navigation/userRoomProfile';
import { NoticeSlot } from '../../ui/noticeSlots';
import { detachedDictationErrorAtom, type DetachedDictationError } from '../roomInputDrafts';
import { DictationSendErrorNotice } from './DictationSendErrorNotice';

const roomId = '!design:example.org';
const sourceRoomId = '!notes:example.org';
const spaceId = '!engineering:example.org';
const threadId = '$release';
const forkFrom = { threadId, eventId: '$checklist' };
const roomPath = '/home/!design%3Aexample.org';
const spacePath = '/%23engineering%3Aexample.org/threads';
const thread = { kind: 'thread', roomId, threadId, threadTitle: 'Release checklist' } as const;
const client = {
  getRoom: (id: string) =>
    id === spaceId ? { getCanonicalAlias: () => '#engineering:example.org' } : null,
} as unknown as MatrixClient;

function Address() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}

function setup(
  target: DetachedDictationError['target'],
  kind: DetachedDictationError['kind'] = 'failed',
  covered = false
) {
  const store = createStore();
  const failure = { ownerKey: 'draft', roomName: 'Design', kind, target };
  store.set(detachedDictationErrorAtom, failure);
  if (covered) {
    store.set(phoneNavDrawerOpenAtom, true);
    store.set(phoneSheetOpenAtom, true);
    store.set(phoneDrawerOpenAtom, { [roomId]: true });
    store.set(settingsModalAtom, {});
    store.set(roomSettingsAtom, { roomId, request: 1 });
    store.set(createRoomModalAtom, {});
    store.set(createSpaceModalAtom, {});
    store.set(desktopAccessModalAtom, {});
    store.set(roomTriggersDialogAtom, { roomId });
    store.set(shortcutHelpOpenAtom, true);
    store.set(tourAtom, { level: 'quick' });
    store.set(userRoomProfileAtom, {
      userId: '@designer:example.org',
      roomId,
      cords: { x: 0, y: 0, width: 1, height: 1 },
    });
  }
  render(
    <Provider store={store}>
      <MatrixClientProvider value={client}>
        <MemoryRouter initialEntries={['/threads/']}>
          <NoticeSlot place="page" phone />
          {covered && (
            <section aria-label="Members">
              <NoticeSlot place="sheet" />
            </section>
          )}
          <Address />
          <DictationSendErrorNotice />
        </MemoryRouter>
      </MatrixClientProvider>
    </Provider>
  );
  return store;
}

const failed = 'Could not finish dictated message';
const jump = (headline: string, destination: string) =>
  screen.getByRole('button', { name: `${headline}. ${destination}` });

afterEach(cleanup);

describe('DictationSendErrorNotice', () => {
  it.each<[DetachedDictationError['target'], string, string]>([
    [thread, 'Open Release checklist', `${roomPath}?threadId=%24release`],
    [
      { ...thread, threadTitle: undefined },
      'Open thread in Design',
      `${roomPath}?threadId=%24release`,
    ],
    [
      { kind: 'fork', roomId, forkFrom, threadTitle: 'Release checklist' },
      'Open Release checklist',
      `${roomPath}?threadId=%24release&forkAt=%24checklist`,
    ],
    [
      { kind: 'fork', roomId, forkFrom: { ...forkFrom, roomId: sourceRoomId } },
      'Open thread in Design',
      `${roomPath}?forkRoom=%21notes%3Aexample.org&forkThread=%24release&forkAt=%24checklist`,
    ],
    [{ kind: 'room', roomId }, 'Open Design', roomPath],
    [{ kind: 'spaceThreads', spaceId, spaceName: 'Engineering' }, 'Open Engineering', spacePath],
    [{ kind: 'spaceThreads', spaceId }, 'Open Design', spacePath],
    [{ kind: 'home' }, 'Open Home', '/home/'],
  ])('opens %j at its exact address', (target, destination, path) => {
    const store = setup(target);
    const notice = within(screen.getByRole('alert'));
    expect(notice.getByText(failed)).toBeTruthy();
    expect(notice.getByText(destination)).toBeTruthy();
    if (destination === 'Open Release checklist') expect(notice.queryByText(/Design/)).toBeNull();
    fireEvent.click(jump(failed, destination));
    expect(screen.getByRole('status').textContent).toBe(path);
    expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows no speech in the covering sheet and puts open drawers and dialogs away on jump', () => {
    const store = setup(thread, 'noSpeech', true);
    const sheet = within(screen.getByRole('region', { name: 'Members' }));
    expect(sheet.getByText('No speech detected')).toBeTruthy();
    const button = jump('No speech detected', 'Open Release checklist');
    expect(sheet.getByRole('alert').contains(button)).toBe(true);
    fireEvent.click(button);
    expect(screen.getByRole('status').textContent).toBe(`${roomPath}?threadId=%24release`);
    expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
    expect(store.get(phoneSheetOpenAtom)).toBe(false);
    expect(store.get(phoneDrawerOpenAtom)).toEqual({});
    expect(store.get(settingsModalAtom)).toBeUndefined();
    expect(store.get(roomSettingsAtom)).toBeUndefined();
    expect(store.get(createRoomModalAtom)).toBeUndefined();
    expect(store.get(createSpaceModalAtom)).toBeUndefined();
    expect(store.get(userRoomProfileAtom)).toBeUndefined();
    expect(store.get(desktopAccessModalAtom)).toBeNull();
    expect(store.get(roomTriggersDialogAtom)).toBeUndefined();
    expect(store.get(shortcutHelpOpenAtom)).toBe(false);
    expect(store.get(tourAtom)).toBeUndefined();
    expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
  });

  it('dismisses with a separate button without navigating or closing the cover', () => {
    const store = setup(thread, 'failed', true);
    const dismiss = screen.getByRole('button', { name: 'Dismiss notice' });
    expect(jump(failed, 'Open Release checklist').contains(dismiss)).toBe(false);
    fireEvent.click(dismiss);
    expect(screen.getByRole('status').textContent).toBe('/threads/');
    expect(store.get(phoneSheetOpenAtom)).toBe(true);
    expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
