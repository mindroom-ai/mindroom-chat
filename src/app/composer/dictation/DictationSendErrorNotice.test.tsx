// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { type ReactNode, useState } from 'react';
import { createBrowserRouter, MemoryRouter, RouterProvider, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ActivitySheet } from '../../activity/ActivitySheet';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { phoneDrawerOpenAtom } from '../../members/useMembersDrawer';
import { ImageOverlay } from '../../messages/content/ImageOverlay';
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
import { useHistoryStackRecorder } from '../../routes/historyStack';
import { getRoomThreadExitTargetFromHistoryState } from '../../routes/roomNavigateState';
import { NoticeSlot } from '../../ui/noticeSlots';
import { Modal500 } from '../../ui/Modal500';
import { detachedDictationErrorAtom, type DetachedDictationError } from '../roomInputDrafts';
import { DictationSendErrorNotice } from './DictationSendErrorNotice';

// Use the real modal wrapper so the image dialog offers its notice slot.
vi.unmock('../../ui/glass/GlassPrimitives');
// Let the image dialog mount without asking jsdom to lay out the trap's tab stops.
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../../activity/ActivityList', () => ({ ActivityList: () => <p>No activity</p> }));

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

function LocalCover({ activity }: { activity: boolean }) {
  const [open, setOpen] = useState(true);
  const close = () => setOpen(false);
  if (!open) return null;
  return activity ? (
    <ActivitySheet requestClose={close} />
  ) : (
    <Modal500 requestClose={close} fillPhoneScreen fitContent narrow>
      <h2>Accounts</h2>
    </Modal500>
  );
}

function ImagePage() {
  useHistoryStackRecorder(undefined);
  const [viewer, setViewer] = useState(false);
  return (
    <>
      <Address />
      <button type="button" onClick={() => setViewer(true)}>
        Open picture
      </button>
      {viewer && (
        <ImageOverlay
          alt="Checklist photo"
          src="blob:checklist"
          requestClose={() => setViewer(false)}
        />
      )}
      <DictationSendErrorNotice />
    </>
  );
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
        <MemoryRouter initialEntries={['/activity/']}>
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
    [{ kind: 'allThreads' }, 'Open All threads', '/threads/'],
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
    expect(screen.getByRole('status').textContent).toBe('/activity/');
    expect(store.get(phoneSheetOpenAtom)).toBe(true);
    expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['Activity', 'Accounts'])(
    'closes the locally owned %s dialog on a phone jump',
    (title) => {
      const store = createStore();
      store.set(detachedDictationErrorAtom, {
        ownerKey: 'draft',
        roomName: 'Design',
        kind: 'failed',
        target: thread,
      });
      render(
        <Provider store={store}>
          <MatrixClientProvider value={client}>
            <MemoryRouter initialEntries={['/threads/']}>
              <ScreenSizeProvider value={ScreenSize.Mobile}>
                <Address />
                <LocalCover activity={title === 'Activity'} />
                <DictationSendErrorNotice />
              </ScreenSizeProvider>
            </MemoryRouter>
          </MatrixClientProvider>
        </Provider>
      );

      const dialog = screen.getByRole('dialog', { name: title });
      fireEvent.click(
        within(dialog).getByRole('button', { name: `${failed}. Open Release checklist` })
      );
      expect(dialog.isConnected).toBe(false);
      expect(screen.getByRole('status').textContent).toBe(`${roomPath}?threadId=%24release`);
      expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
    }
  );

  it('consumes the image history entry before jumping and keeps the thread return address', async () => {
    window.history.replaceState(null, '', '/threads/');
    const router = createBrowserRouter([{ path: '*', element: <ImagePage /> }]);
    onTestFinished(() => router.dispose());
    const store = createStore();
    render(
      <Provider store={store}>
        <MatrixClientProvider value={client}>
          <RouterProvider router={router} />
        </MatrixClientProvider>
      </Provider>
    );
    await act(() => router.navigate('/activity/'));
    fireEvent.click(screen.getByRole('button', { name: 'Open picture' }));
    act(() =>
      store.set(detachedDictationErrorAtom, {
        ownerKey: 'draft',
        roomName: 'Design',
        kind: 'failed',
        target: thread,
      })
    );

    const dialog = screen.getByRole('dialog', { name: 'Checklist photo' });
    fireEvent.click(
      within(dialog).getByRole('button', { name: `${failed}. Open Release checklist` })
    );
    const expectAddress = (address: string) =>
      waitFor(() => expect(screen.getByRole('status').textContent).toBe(address));
    await expectAddress(`${roomPath}?threadId=%24release`);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
    expect(getRoomThreadExitTargetFromHistoryState(window.history.state)).toMatchObject({
      roomId,
      threadId,
      exitPath: '/activity/',
    });

    window.history.back();
    await expectAddress('/activity/');
    window.history.back();
    await expectAddress('/threads/');
  });
});
