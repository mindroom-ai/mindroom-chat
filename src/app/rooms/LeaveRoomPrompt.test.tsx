// @vitest-environment jsdom
import { act, useState } from 'react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { createRoot, type Root } from 'react-dom/client';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixError, type MatrixClient } from 'matrix-js-sdk';
import { createStore, Provider } from 'jotai';
import { LeaveRoomPrompt } from './LeaveRoomPrompt';
import { ForgetRoomNotice, forgetRoomIssueAtom } from './ForgetRoomNotice';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import { markClientDeactivated } from '../matrix/client/closeClient';
import { pendingRoomExitAtom } from '../navigation/useRoomExit';
import { makeNavToActivePathAtom } from '../routes/navToActivePath';
import { NavToActivePathProvider } from '../routes/useNavToActivePath';
import { activeCallAtom, type ActiveCall } from '../calls/callStore';
import { drawerNoticeSlotAtom } from '../ui/noticeSlots';

const SPACE = '!s:test';
const leave = vi.fn();
const forget = vi.fn();
const roomNames = new Map<string, string>();
const getRoom = (roomId: string) => ({
  roomId,
  getMyMembership: () => 'join',
  name: roomNames.get(roomId),
  isSpaceRoom: () => roomId === SPACE,
});
const makeClient = () => ({ leave, forget, getRoom, getRooms: vi.fn(() => [getRoom('!r:test')]) });
let client: ReturnType<typeof makeClient>;
vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));
describe('LeaveRoomPrompt', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    client = makeClient();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
      new DOMRect(),
    ] as unknown as DOMRectList);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    leave.mockReset();
    forget.mockReset();
    roomNames.clear();
    vi.restoreAllMocks();
  });

  const show = (store = createStore(), roomId = '!r:test') => {
    const onLeft = vi.fn();
    const requestClose = vi.fn();
    act(() =>
      root.render(
        <Provider store={store}>
          <LeaveRoomPrompt roomId={roomId} onLeft={onLeft} requestClose={requestClose} />
        </Provider>
      )
    );
    const leaveButton = [...document.querySelectorAll('button')].find(
      (button) => button.textContent === 'Leave'
    );
    return { onLeft, requestClose, leaveButton: leaveButton! };
  };

  it('leaves the room and reports it once the server confirmed', async () => {
    leave.mockResolvedValue({});
    const { onLeft, leaveButton } = show();
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Leave this room for your account only.'
    );

    await act(async () => leaveButton.click());

    expect(leave).toHaveBeenCalledWith('!r:test');
    expect(onLeft).toHaveBeenCalledOnce();
  });

  it.each([
    ['active, sync unmounted the dialog', '/home/!r:test/', 'none', '/home/', 'REPLACE'],
    ['inactive sidebar row on the phone list', '/home/', 'none', '/home/', 'POP'],
    [
      'user opened another room while leaving',
      '/home/!r:test/',
      'navigate',
      '/direct/!other%3Atest/',
      'PUSH',
    ],
    ['account cleanup cancelled the exit', '/home/!r:test/', 'reset', '/home/!r:test/', 'POP'],
  ])('%s', async (_case, initialPath, interruption, path, historyAction) => {
    const store = createStore();
    const remembered = makeNavToActivePathAtom('@exit:test');
    const departed = { pathname: '/direct/!r%3Atest/', search: '?threadId=%24old', hash: '' };
    const other = { pathname: '/home/!other%3Atest/', search: '', hash: '' };
    const newerDirect = { ...other, pathname: '/direct/!other%3Atest/' };
    const alias = { pathname: '/!s%3Atest/%23project%3Atest/', search: '', hash: '' };
    const room = { ...getRoom('!r:test'), getCanonicalAlias: () => '#project:test' };
    const getCachedRoom = vi
      .spyOn(client, 'getRoom')
      .mockImplementation((id) => (id === room.roomId ? room : getRoom(id)));
    client.getRooms.mockReturnValue([room]);
    store.set(remembered, { type: 'PUT', navId: 'direct', path: departed });
    store.set(remembered, { type: 'PUT', navId: 'home', path: other });
    store.set(remembered, { type: 'PUT', navId: SPACE, path: alias });
    let finish = () => {};
    const response = new Promise<object>((resolve) => {
      finish = () => resolve({});
    });
    leave.mockReturnValue(response);
    let syncLeave = () => {};
    function RoomPage() {
      const [joined, setJoined] = useState(true);
      syncLeave = () => setJoined(false);
      return (
        <>
          {joined && <LeaveRoomPrompt roomId="!r:test" onLeft={vi.fn()} requestClose={vi.fn()} />}
          <Outlet />
        </>
      );
    }
    const router = createMemoryRouter(
      [
        {
          path: '/:section/',
          Component: RoomPage,
          children: [{ path: ':roomIdOrAlias', element: <p>Room page</p> }],
        },
      ],
      { initialEntries: [initialPath] }
    );
    act(() =>
      root.render(
        <Provider store={store}>
          <NavToActivePathProvider value={remembered}>
            <RouterProvider router={router} />
          </NavToActivePathProvider>
        </Provider>
      )
    );
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    act(syncLeave);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    getCachedRoom.mockRestore();
    client.getRooms.mockReturnValue([]);
    if (interruption === 'navigate') {
      await act(() => router.navigate(newerDirect.pathname));
      store.set(remembered, { type: 'PUT', navId: 'direct', path: newerDirect });
    }
    if (interruption === 'reset') {
      markClientDeactivated(client as unknown as MatrixClient);
      act(() => store.set(pendingRoomExitAtom, undefined));
    }
    await act(() => {
      finish();
      return response.then(() => undefined);
    });
    expect(router.state.location.pathname).toBe(path);
    expect(router.state.historyAction).toBe(historyAction);
    expect(store.get(remembered).get('direct')).toEqual(
      interruption === 'reset' ? departed : interruption === 'navigate' ? newerDirect : undefined
    );
    expect(store.get(remembered).get('home')).toEqual(other);
    expect(store.get(remembered).get(SPACE)).toEqual(interruption === 'reset' ? alias : undefined);
  });

  it('keeps the current space and goes to the still-joined parent there', async () => {
    const store = createStore();
    const parent = '!parent:test';
    store.set(roomToParentsAtom, {
      type: 'INITIALIZE',
      roomToParents: new Map([
        ['!r:test', new Set([parent, '!elsewhere:test'])],
        [parent, new Set([SPACE])],
      ]),
    });
    const router = createMemoryRouter(
      [
        {
          path: '/:spaceIdOrAlias/:roomIdOrAlias',
          element: <LeaveRoomPrompt roomId="!r:test" onLeft={vi.fn()} requestClose={vi.fn()} />,
        },
      ],
      { initialEntries: [`/${SPACE}/!r:test/`] }
    );
    leave.mockResolvedValue({});
    act(() =>
      root.render(
        <Provider store={store}>
          <RouterProvider router={router} />
        </Provider>
      )
    );
    expect(screen.getByText(/that listing stays in place/)).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Leave' })));
    expect(decodeURIComponent(router.state.location.pathname)).toBe(`/${SPACE}/${parent}`);
  });

  it("ends this device's call in the room before leaving it, so its membership is withdrawn", async () => {
    const steps: string[] = [];
    const store = createStore();
    store.set(activeCallAtom, {
      kind: 'room',
      call: {
        room: { roomId: '!r:test' },
        leave: vi.fn(async () => {
          steps.push('call left');
        }),
      },
    } as unknown as ActiveCall);
    leave.mockImplementation(async () => {
      steps.push('room left');
      return {};
    });
    const { onLeft, leaveButton } = show(store);

    await act(async () => leaveButton.click());

    expect(steps).toEqual(['call left', 'room left']);
    expect(store.get(activeCallAtom)).toBeUndefined();
    expect(onLeft).toHaveBeenCalledOnce();
  });

  it('leaves without forgetting unless asked, and forgets after leaving when asked', async () => {
    leave.mockResolvedValue({});
    forget.mockResolvedValue({});
    const first = show();
    await act(async () => first.leaveButton.click());
    expect(forget).not.toHaveBeenCalled();

    act(() => root.render(<span />));
    const second = show();
    act(() =>
      document.querySelector<HTMLButtonElement>('[aria-label="Forget this room"]')?.click()
    );
    await act(async () => screen.getByRole('button', { name: 'Leave and forget' }).click());

    expect(forget).toHaveBeenCalledWith('!r:test');
    expect(second.onLeft).toHaveBeenCalledOnce();
  });

  it('announces a failed optional Forget in the phone cover and retries only Forget', async () => {
    const store = createStore();
    leave.mockResolvedValue({});
    const error = new Error('Forget failed');
    forget.mockRejectedValueOnce(error).mockResolvedValue({});
    const { onLeft } = show(store);
    fireEvent.click(screen.getByRole('switch', { name: 'Forget this room' }));
    await act(async () => screen.getByRole('button', { name: 'Leave and forget' }).click());
    expect(onLeft).toHaveBeenCalledOnce();
    expect(store.get(forgetRoomIssueAtom)).toMatchObject({ roomId: '!r:test', error });
    expect(screen.queryByRole('alert')).toBeNull();

    const cover = document.createElement('div');
    store.set(drawerNoticeSlotAtom, cover);
    act(() =>
      root.render(
        <Provider store={store}>
          <ForgetRoomNotice />
        </Provider>
      )
    );
    expect(within(cover).getByRole('alert').textContent).toContain('Forget failed');
    await act(async () =>
      fireEvent.click(within(cover).getByRole('button', { name: 'Retry forget' }))
    );
    expect(leave).toHaveBeenCalledOnce();
    expect(forget.mock.calls).toEqual([['!r:test'], ['!r:test']]);
    expect(cover.querySelector('[role="alert"]')).toBeNull();
  });

  it('does not start optional Forget if the client deactivates during Leave', async () => {
    let finish!: () => void;
    leave.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      })
    );
    forget.mockResolvedValue({});
    show();
    fireEvent.click(screen.getByRole('switch', { name: 'Forget this room' }));
    fireEvent.click(screen.getByRole('button', { name: 'Leave and forget' }));
    expect(leave).toHaveBeenCalledOnce();
    act(() => root.render(null));
    markClientDeactivated(client as unknown as MatrixClient);
    await act(async () => finish());
    expect(forget).not.toHaveBeenCalled();
  });

  it('does not publish a late Forget failure after the account deactivates', async () => {
    const store = createStore();
    leave.mockResolvedValue({});
    let reject: (error: Error) => void;
    forget.mockReturnValue(
      new Promise<void>((_resolve, fail) => {
        reject = fail;
      })
    );
    const { onLeft } = show(store);
    fireEvent.click(screen.getByRole('switch', { name: 'Forget this room' }));
    await act(async () => screen.getByRole('button', { name: 'Leave and forget' }).click());
    expect(onLeft).toHaveBeenCalledOnce();
    expect(forget).toHaveBeenCalledOnce();

    // The old client may still be draining requests after its account's pages are gone.
    act(() => root.render(null));
    markClientDeactivated(client as unknown as MatrixClient);
    await act(async () => reject(new Error('Forget failed')));

    expect(store.get(forgetRoomIssueAtom)).toBeUndefined();
  });

  it('keeps the prompt open with the reason, translated, when leaving fails', async () => {
    leave.mockRejectedValue(
      new MatrixError({ errcode: 'M_FORBIDDEN', error: 'You are not in this room.' }, 403)
    );
    const { onLeft, leaveButton } = show();

    await act(async () => leaveButton.click());

    expect(onLeft).not.toHaveBeenCalled();
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.firstChild?.textContent).toBe(
      "Failed to leave room! You don't have permission to do this."
    );
    expect(alert?.querySelector('bdi')?.textContent).toBe('M_FORBIDDEN: You are not in this room.');
    expect(leaveButton.disabled).toBe(false);
  });

  it("names no reason it cannot translate, and keeps the error's own text beside it", async () => {
    leave.mockRejectedValue(new Error('Olm machine not ready'));
    const { leaveButton } = show();

    await act(async () => leaveButton.click());

    const alert = document.querySelector('[role="alert"]');
    expect(alert?.firstChild?.textContent?.trim()).toBe('Failed to leave room!');
    expect(alert?.querySelector('bdi')?.textContent).toBe('Olm machine not ready');
  });

  it('closes from Cancel without leaving and has no header close button', () => {
    const { requestClose } = show();
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(requestClose).toHaveBeenCalledOnce();
    expect(leave).not.toHaveBeenCalled();
  });

  it('starts on the alertdialog so Enter and Space do not leave the room', async () => {
    show();
    const dialog = screen.getByRole('alertdialog', { name: 'Leave Room' });
    await waitFor(() => expect(document.activeElement).toBe(dialog));
    fireEvent.keyDown(dialog, { key: 'Enter' });
    fireEvent.keyDown(dialog, { key: ' ' });
    expect(leave).not.toHaveBeenCalled();
  });

  const pressBackdrop = () => {
    const backdrop = document.querySelector('[data-modal-layer]')?.firstElementChild;
    if (!backdrop) throw new Error('Missing backdrop');
    fireEvent.mouseDown(backdrop);
    fireEvent.click(backdrop);
  };

  it.each(['Escape', 'backdrop'] as const)('dismisses an idle prompt via %s', (method) => {
    const { requestClose } = show();
    if (method === 'Escape') fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    else pressBackdrop();
    expect(requestClose).toHaveBeenCalledOnce();
    expect(leave).not.toHaveBeenCalled();
  });

  it('locks dismissal and the Forget toggle while leaving', () => {
    leave.mockImplementationOnce(() => new Promise(() => undefined));
    const { requestClose, leaveButton } = show();
    fireEvent.click(leaveButton);

    const dialog = screen.getByRole('alertdialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    pressBackdrop();
    for (const button of [
      screen.getByRole('button', { name: 'Cancel' }),
      screen.getByRole('switch', { name: 'Forget this room' }),
      leaveButton,
    ]) {
      expect(button).toHaveProperty('disabled', true);
    }
    expect(requestClose).not.toHaveBeenCalled();
    expect(leave).toHaveBeenCalledOnce();
  });

  it("asks in a space's words, offers no forgetting, and leaves", async () => {
    leave.mockResolvedValue({});
    const { onLeft, leaveButton } = show(undefined, SPACE);
    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain('Leave Space');
    expect(dialog?.textContent).toContain('Are you sure you want to leave this space?');
    expect(document.querySelector('[aria-label="Forget this room"]')).toBeNull();

    await act(async () => leaveButton.click());

    expect(leave).toHaveBeenCalledWith(SPACE);
    expect(forget).not.toHaveBeenCalled();
    expect(onLeft).toHaveBeenCalledOnce();
  });

  it("keeps the prompt open with the space's failure line", async () => {
    leave.mockRejectedValue(new Error('nope'));
    const { onLeft, leaveButton } = show(undefined, SPACE);

    await act(async () => leaveButton.click());

    expect(onLeft).not.toHaveBeenCalled();
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.firstChild?.textContent?.trim()).toBe('Failed to leave space!');
    expect(leaveButton.disabled).toBe(false);
  });

  it('names the target space or room above the confirmation question when room.name is present, and omits it when absent', () => {
    roomNames.set(SPACE, 'Design Team');
    show(undefined, SPACE);
    const spaceDialog = document.querySelector('[role="alertdialog"]');
    const heading = document.getElementById('leave-room-prompt-heading');
    const question = document.getElementById('leave-room-prompt-heading-question');
    expect(heading?.textContent).toBe('Leave Space');
    expect(question?.previousElementSibling?.id).toBe('leave-room-prompt-heading-target');
    expect(question?.previousElementSibling?.textContent).toBe('Design Team');
    expect(spaceDialog?.getAttribute('aria-describedby')).toBe(
      'leave-room-prompt-heading-target leave-room-prompt-heading-question'
    );

    act(() => root.render(<span />));
    roomNames.clear();
    show(undefined, '!r:test');
    const unnamedDialog = document.querySelector('[role="alertdialog"]');
    const unnamedQuestion = document.getElementById('leave-room-prompt-heading-question');
    expect(unnamedQuestion?.previousElementSibling).toBeNull();
    expect(unnamedDialog?.getAttribute('aria-describedby')).toBe(
      'leave-room-prompt-heading-question'
    );
  });
});
