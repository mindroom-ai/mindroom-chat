// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixError } from 'matrix-js-sdk';
import { createStore, Provider } from 'jotai';
import { LeaveRoomPrompt } from './LeaveRoomPrompt';
import { activeCallAtom, type ActiveCall } from '../calls/callStore';

const SPACE = '!s:test';
const leave = vi.fn();
const forget = vi.fn();
const roomNames = new Map<string, string>();
const getRoom = (roomId: string) => ({
  roomId,
  name: roomNames.get(roomId),
  isSpaceRoom: () => roomId === SPACE,
});
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({ leave, forget, getRoom }),
}));
describe('LeaveRoomPrompt', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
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
      'Are you sure you want to leave this room?'
    );

    await act(async () => leaveButton.click());

    expect(leave).toHaveBeenCalledWith('!r:test');
    expect(onLeft).toHaveBeenCalledOnce();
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
    await act(async () => second.leaveButton.click());

    expect(forget).toHaveBeenCalledWith('!r:test');
    expect(second.onLeft).toHaveBeenCalledOnce();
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
