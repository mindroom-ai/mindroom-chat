// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { phoneDrawerOpenAtom } from '../../members/useMembersDrawer';
import { phoneNavDrawerOpenAtom, phoneSheetOpenAtom } from '../../navigation/phoneNavDrawer';
import { useHistoryStackRecorder } from '../../routes/historyStack';
import { getRoomThreadExitTargetFromHistoryState } from '../../routes/roomNavigateState';
import { dialogNoticeSlotsAtom, NoticeSlot, pageNoticeSlotAtom } from '../../ui/noticeSlots';
import { detachedDictationErrorAtom, type DetachedDictationError } from '../roomInputDrafts';
import { DictationSendErrorNotice } from './DictationSendErrorNotice';
import { reportQueuedModelSendProblem } from './dictationErrorTarget';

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
  useHistoryStackRecorder(undefined);
  const { pathname, search, state } = useLocation();
  const drawerClosed = (state as { phoneNavDrawerClosed?: boolean } | null)?.phoneNavDrawerClosed;
  const exitTarget = getRoomThreadExitTargetFromHistoryState({ usr: state });
  return (
    <output data-drawer-closed={drawerClosed} data-exit-path={exitTarget?.exitPath}>
      {pathname + search}
    </output>
  );
}

function setup(
  target: DetachedDictationError['target'] | undefined,
  kind: DetachedDictationError['kind'] = 'failed',
  cover?: 'drawer' | 'sheet' | 'dialog'
) {
  const store = createStore();
  if (target)
    store.set(detachedDictationErrorAtom, { ownerKey: 'draft', roomName: 'Design', kind, target });
  const phoneCovered = cover === 'drawer' || cover === 'sheet';
  if (phoneCovered) {
    store.set(phoneNavDrawerOpenAtom, true);
    store.set(phoneSheetOpenAtom, cover === 'sheet');
    store.set(phoneDrawerOpenAtom, { [roomId]: true });
  }
  render(
    <Provider store={store}>
      <MatrixClientProvider value={client}>
        <MemoryRouter initialEntries={['/activity/']}>
          <NoticeSlot place="page" phone={phoneCovered} covered={phoneCovered} />
          {phoneCovered && (
            <section aria-label="Navigation drawer">
              <NoticeSlot place="drawer" />
            </section>
          )}
          {cover === 'sheet' && (
            <section aria-label="Members">
              <NoticeSlot place="sheet" />
            </section>
          )}
          {cover === 'dialog' && <div role="dialog" aria-label="Accounts" />}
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
  screen.getByRole('button', { name: `${headline} ${destination}` });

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
      `${roomPath}/%24checklist?threadId=%24release&forkAt=%24checklist`,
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
    fireEvent.click(jump(failed, destination));
    const address = screen.getByRole('status');
    expect(address.textContent).toBe(path);
    if (target.kind === 'home' || target.kind === 'allThreads' || target.kind === 'spaceThreads') {
      expect(address.dataset.drawerClosed).toBe('true');
    }
    if (target.kind === 'fork') expect(address.dataset.exitPath).toBe('/activity/');
    expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['drawer', 'Navigation drawer'],
    ['sheet', 'Members'],
  ] as const)(
    'puts no speech in the phone %s and closes the phone layers on jump',
    (cover, label) => {
      const store = setup(thread, 'noSpeech', cover);
      const region = within(screen.getByRole('region', { name: label }));
      const notice = region.getByRole('alert');
      expect(notice.hasAttribute('data-cover-notice')).toBe(true);
      const button = jump('No speech detected', 'Open Release checklist');
      expect(notice.contains(button)).toBe(true);
      fireEvent.click(button);
      expect(screen.getByRole('status').textContent).toBe(`${roomPath}?threadId=%24release`);
      expect(store.get(phoneNavDrawerOpenAtom)).toBe(false);
      expect(store.get(phoneSheetOpenAtom)).toBe(false);
      expect(store.get(phoneDrawerOpenAtom)).toEqual({});
      expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
    }
  );

  it('leaves the notice in the page slot when a modal offers a dialog slot', () => {
    const store = setup(thread, 'modelChangeNotConfirmed', 'dialog');
    const dialog = screen.getByRole('dialog', { name: 'Accounts' });
    act(() => store.set(dialogNoticeSlotsAtom, [dialog]));

    expect(within(dialog).queryByRole('alert')).toBeNull();
    const notice = screen.getByRole('alert');
    expect(notice.textContent).toContain('because the model change wasn’t confirmed.');
    expect(store.get(pageNoticeSlotAtom)?.contains(notice)).toBe(true);
    expect(screen.getByRole('status').textContent).toBe('/activity/');
  });

  it('keeps both detached model-change failures until each is acted on', () => {
    const store = setup(undefined);
    const otherThread = '$handoff';
    const headline = 'Your message wasn’t sent because the model change wasn’t confirmed.';
    act(() => {
      for (const threadId of [thread.threadId, otherThread]) {
        reportQueuedModelSendProblem(store, 'modelChangeNotConfirmed', {
          mx: client,
          ownerKey: threadId,
          roomId,
          roomName: 'Design',
          threadId,
        });
      }
    });
    const open = () => fireEvent.click(jump(headline, 'Open thread in Design'));
    open();
    expect(screen.getByRole('status').textContent).toBe(`${roomPath}?threadId=%24release`);
    open();
    expect(screen.getByRole('status').textContent).toBe(`${roomPath}?threadId=%24handoff`);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('dismisses with a separate button without navigating or closing the sheet', () => {
    const store = setup(thread, 'failed', 'sheet');
    const dismiss = screen.getByRole('button', { name: 'Dismiss notice' });
    expect(jump(failed, 'Open Release checklist').contains(dismiss)).toBe(false);
    fireEvent.click(dismiss);
    expect(screen.getByRole('status').textContent).toBe('/activity/');
    expect(store.get(phoneSheetOpenAtom)).toBe(true);
    expect(store.get(detachedDictationErrorAtom)).toBeUndefined();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
