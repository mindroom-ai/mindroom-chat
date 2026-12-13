// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Room } from 'matrix-js-sdk';
import '../../ui/__tests__/kitSetup';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { Modal500 } from '../../ui/Modal500';
import { ImagePack } from '../custom/ImagePack';
import { GlobalPacks } from './GlobalPacks';

const roomId = '!stickers:example.org';
const room = { roomId, name: 'Stickers', getMyMembership: () => 'join' };
const packs = [
  new ImagePack('cats', { pack: { display_name: 'Cats' } }, { roomId, stateKey: 'cats' }),
  new ImagePack('dogs', { pack: { display_name: 'Dogs' } }, { roomId, stateKey: 'dogs' }),
];
const saved = { getContent: () => ({ rooms: { [roomId]: { cats: {} } } }) };
const setAccountData = vi.fn<(event: string, data: object) => Promise<void>>();
const client = { getRooms: () => [room], getRoom: () => room, setAccountData };

vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));
vi.mock('../../matrix/hooks/useAccountData', () => ({ useAccountData: () => saved }));
vi.mock('../../matrix/hooks/useRoomMeta', () => ({ useRoomName: ({ name }: Room) => name }));
vi.mock('../custom/utils', () => ({ getRoomImagePacks: () => packs }));
vi.mock('../packs/PackMetaEditor', () => ({ PackAvatar: () => null }));

beforeEach(() => {
  setAccountData.mockReset();
});

const options = { name: 'Room Packs' };
const dialog = () => screen.getByRole('dialog', options);
const pressBackdrop = () => {
  // The focus trap handles the outside press on mousedown, before the click.
  const backdrop = dialog().closest('[data-modal-layer]')?.firstElementChild;
  if (!backdrop) throw new Error('Missing chooser backdrop');
  fireEvent.mouseDown(backdrop);
};

const dismiss = (via: 'Close' | 'Escape' | 'backdrop') => {
  if (via === 'Close') fireEvent.click(within(dialog()).getByRole('button', { name: 'Close' }));
  else if (via === 'Escape') fireEvent.keyDown(dialog(), { key: 'Escape' });
  else pressBackdrop();
};

it('keeps Settings open when a pack is tapped in the mobile chooser', () => {
  const requestClose = vi.fn();
  render(
    <ScreenSizeProvider value={ScreenSize.Mobile}>
      <Modal500 requestClose={requestClose}>
        <h2>Settings</h2>
        <GlobalPacks onViewPack={vi.fn()} />
      </Modal500>
    </ScreenSizeProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'Select' }));
  const dogs = within(dialog()).getByRole<HTMLInputElement>('checkbox', { name: 'Dogs' });
  expect(dogs.checked).toBe(false);

  fireEvent.pointerDown(dogs, { pointerType: 'touch' });
  fireEvent.pointerUp(dogs, { pointerType: 'touch' });
  fireEvent.mouseDown(dogs);
  fireEvent.mouseUp(dogs);
  fireEvent.click(dogs);

  expect(requestClose).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog', { name: 'Settings' })).toBeTruthy();
  expect(within(dialog()).getByRole('checkbox', { name: 'Dogs', checked: true })).toBe(dogs);
});

it.each(['Close', 'Escape', 'backdrop'] as const)(
  'dismisses with %s and discards edits',
  async (via) => {
    render(<GlobalPacks onViewPack={vi.fn()} />);
    const select = screen.getByRole('button', { name: 'Select' });
    select.focus();
    fireEvent.click(select);
    const dogs = within(dialog()).getByRole<HTMLInputElement>('checkbox', { name: 'Dogs' });
    fireEvent.click(dogs);
    expect(dogs.checked).toBe(true);

    dismiss(via);

    expect(screen.queryByRole('dialog', options)).toBeNull();
    expect(setAccountData).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(select));
    fireEvent.click(select);
    expect(within(dialog()).getByRole('checkbox', { name: 'Dogs', checked: false })).toBeTruthy();
  }
);

it.each(['Close', 'Escape', 'backdrop'] as const)(
  'dismisses with %s while saving and ignores the old save after reopening',
  async (via) => {
    let finish!: () => void;
    setAccountData.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      })
    );
    render(<GlobalPacks onViewPack={vi.fn()} />);
    const select = screen.getByRole('button', { name: 'Select' });
    fireEvent.click(select);
    const cats = within(dialog()).getByRole<HTMLInputElement>('checkbox', { name: 'Cats' });
    const dogs = within(dialog()).getByRole<HTMLInputElement>('checkbox', { name: 'Dogs' });
    expect(cats.checked).toBe(true);
    expect(dogs.checked).toBe(false);
    fireEvent.click(cats);
    fireEvent.click(dogs);

    const save = within(dialog()).getByRole<HTMLButtonElement>('button', { name: 'Save' });
    fireEvent.click(save);
    expect([cats, dogs, save].every((control) => control.disabled)).toBe(true);
    fireEvent.click(save);
    expect(setAccountData).toHaveBeenCalledExactlyOnceWith(AccountDataEvent.PoniesEmoteRooms, {
      rooms: { [roomId]: { dogs: {} } },
    });
    dismiss(via);
    expect(screen.queryByRole('dialog', options)).toBeNull();

    fireEvent.click(select);
    const reopened = dialog();
    await act(async () => {
      finish();
    });
    expect(dialog()).toBe(reopened);
  }
);

it('keeps the selection in the chooser after a failed write and allows a retry', async () => {
  setAccountData.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
  render(<GlobalPacks onViewPack={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Select' }));
  fireEvent.click(within(dialog()).getByRole('checkbox', { name: 'Dogs' }));
  const save = within(dialog()).getByRole('button', { name: 'Save' });
  await act(() => fireEvent.click(save));
  expect(within(dialog()).getByRole('alert').textContent).toMatch(/Failed to apply changes/);
  expect(within(dialog()).getByRole('checkbox', { name: 'Dogs', checked: true })).toBeTruthy();
  await act(() => fireEvent.click(save));
  expect(setAccountData.mock.calls).toHaveLength(2);
  expect(setAccountData.mock.calls[0]).toEqual(setAccountData.mock.calls[1]);
  expect(screen.queryByRole('dialog', options)).toBeNull();
});
