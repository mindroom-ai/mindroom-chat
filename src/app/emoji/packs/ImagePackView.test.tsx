// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ClientEvent, createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import * as dom from '../../lib/dom';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { StateEvent } from '../../matrix/types/room';
import type { PackContent } from '../custom/types';
import { ImagePackView } from './ImagePackView';
import * as imagePackUpload from './imagePackUpload';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function openPack(kind: string, content: PackContent) {
  const userId = '@viewer:example.org';
  const client = createClient({ baseUrl: 'https://example.org', userId });
  const address = kind === 'room' ? { roomId: '!room:example.org', stateKey: 'party' } : undefined;
  const room = address && new Room(address.roomId, client, userId);
  if (room) {
    client.store.storeRoom(room);
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: StateEvent.RoomPowerLevels,
        state_key: '',
        content: { users: { [userId]: 100 } },
      }),
    ]);
  }
  const sync = (next: PackContent) => {
    if (address && room) {
      room.currentState.setStateEvents([
        new MatrixEvent({
          type: StateEvent.PoniesRoomEmotes,
          room_id: address.roomId,
          state_key: address.stateKey,
          content: next,
        }),
      ]);
    } else {
      const event = new MatrixEvent({ type: AccountDataEvent.PoniesUserEmotes, content: next });
      client.store.storeAccountDataEvents([event]);
      client.emit(ClientEvent.AccountData, event);
    }
  };
  sync(content);
  const send = vi.spyOn(client, 'sendStateEvent').mockResolvedValue({ event_id: '$saved' });
  const set = vi.spyOn(client, 'setAccountData').mockResolvedValue({});
  render(
    <MatrixClientProvider value={client}>
      <ImagePackView address={address} requestClose={() => undefined} />
    </MatrixClientProvider>
  );
  return { client, room, sync, send, set };
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const editBody = (body: string) => {
  click('Edit :cat:');
  fireEvent.change(screen.getByLabelText('Body:'), { target: { value: body } });
  click('Save');
};
const cat = { url: 'mxc://example.org/cat', body: 'Original label' };
const dog = { url: 'mxc://example.org/dog' };
const base = { pack: { display_name: 'Animals' }, images: { cat } };
const added = { ...base, images: { cat, dog } };

it.each([
  ['room', ' \t ', 'Unknown'],
  ['room', 'Party Animals', 'Party Animals'],
  ['personal', ' \t ', 'Personal Pack'],
])('shows the %s pack name %j as %j', (kind, name, expected) => {
  openPack(kind, { pack: { display_name: name } });
  expect(screen.getByText(expected)).toBeTruthy();
});

it.each(['room', 'personal'])('retains a %s draft across an addition or deletion', async (kind) => {
  const { sync, send, set } = openPack(kind, base);
  for (const remote of [added, { ...base, images: { dog } }]) {
    editBody('Draft label');
    act(() => sync(remote));
    await act(async () => click('Apply Changes'));
    expect(send).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/changed elsewhere.*Reset/);
    expect(screen.getByRole('button', { name: 'Apply Changes' })).toHaveProperty('disabled', true);
    expect(screen.getByText('Draft label')).toBeTruthy();
    click('Reset');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(':dog:')).toBeTruthy();
    expect(screen.queryByText(':cat:') !== null).toBe('cat' in remote.images);
  }
});

it('retains a personal shortcode edit when its description syncs before Save', async () => {
  const { sync, set } = openPack('personal', base);
  const remote = { ...base, images: { cat: { ...cat, body: 'Synced label' } } };
  click('Edit :cat:');
  fireEvent.change(screen.getByLabelText('Shortcode:'), { target: { value: 'kitten' } });
  act(() => sync(remote));
  click('Save');
  expect(screen.getByRole('button', { name: 'Apply Changes' })).toHaveProperty('disabled', true);
  await act(async () => click('Apply Changes'));
  expect(set).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toMatch(/changed elsewhere.*Reset/);
  expect(screen.getByText(':kitten:')).toBeTruthy();
  click('Reset');
  expect(screen.getByText('Synced label')).toBeTruthy();
  expect(screen.queryByText(':kitten:')).toBeNull();
});

it('retains a room pack name edit when attribution syncs before Save', async () => {
  const { sync, send } = openPack('room', base);
  const remote = { ...base, pack: { ...base.pack, attribution: 'Synced credit' } };
  click('Edit');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Draft name' } });
  act(() => sync(remote));
  click('Save');
  expect(screen.getByRole('button', { name: 'Apply Changes' })).toHaveProperty('disabled', true);
  await act(async () => click('Apply Changes'));
  expect(send).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toMatch(/changed elsewhere.*Reset/);
  expect(screen.getByText('Draft name')).toBeTruthy();
  click('Reset');
  expect(screen.getByText('Synced credit')).toBeTruthy();
  expect(screen.getByText('Animals')).toBeTruthy();
});

it('keeps an open image form if the image is deleted, then shows the latest pack on Cancel', () => {
  const { sync } = openPack('personal', base);
  click('Edit :cat:');
  fireEvent.change(screen.getByLabelText('Body:'), { target: { value: 'Draft label' } });
  act(() => sync({ ...base, images: { dog } }));
  expect(screen.queryByLabelText('Body:')?.getAttribute('value')).toBe('Draft label');
  click('Cancel');
  expect(screen.getByText(':dog:')).toBeTruthy();
  expect(screen.queryByText(':cat:')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Apply Changes' })).toBeNull();
});

it('refreshes the stale warning from a room timeline reset alone', () => {
  const { room, sync } = openPack('room', base);
  if (!room) throw new Error('Expected a room');
  editBody('Draft label');
  const oldTimeline = room.getLiveTimeline();
  // Only signal the room timeline reset, not the individual state event.
  const emit = vi.spyOn(room.currentState, 'emit').mockReturnValue(false);
  sync(added);
  emit.mockRestore();
  expect(screen.queryByRole('alert')).toBeNull();
  act(() => room.resetLiveTimeline('sync-back', null));
  expect(room.getLiveTimeline()).not.toBe(oldTimeline);
  expect(screen.queryByRole('alert')?.textContent ?? '').toMatch(/changed elsewhere.*Reset/);
  expect(screen.getByRole('button', { name: 'Apply Changes' })).toHaveProperty('disabled', true);
});

it('checks the client store even before a sync update renders', async () => {
  const { sync, set } = openPack('personal', base);
  editBody('Draft label');
  await act(async () => {
    sync(added);
    click('Apply Changes');
  });
  expect(set).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toBeTruthy();
});

it('applies a removal-only edit to the latest pack', async () => {
  const { sync, set } = openPack('personal', base);
  click('Remove :cat:');
  click('Edit');
  await act(async () => {
    sync(added);
    click('Apply Changes');
  });
  expect(set).toHaveBeenCalledWith(AccountDataEvent.PoniesUserEmotes, {
    ...base,
    images: { dog },
  });
});

it('keeps applied metadata before sync and accepts a draft across its echo', async () => {
  const { sync, set } = openPack('personal', base);
  click('Edit');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed pack' } });
  click('Save');
  await act(async () => click('Apply Changes'));
  expect(screen.getByText('Renamed pack')).toBeTruthy();
  editBody('Second edit');
  const echo = {
    images: { cat: { body: cat.body, url: cat.url } },
    pack: { display_name: 'Renamed pack' },
  };
  act(() => sync(echo));
  await act(async () => click('Apply Changes'));
  expect(set).toHaveBeenLastCalledWith(AccountDataEvent.PoniesUserEmotes, {
    ...echo,
    images: { cat: { ...cat, body: 'Second edit' } },
  });
});

it('adds a completed upload to the pack that synced while it was uploading', async () => {
  const { client, sync, set } = openPack('personal', base);
  const file = new File(['image'], 'bird.png', { type: 'image/png' });
  vi.spyOn(dom, 'selectFile').mockResolvedValueOnce([file]);
  let finishUpload!: (value: { content_uri: string }) => void;
  const upload = new Promise<{ content_uri: string }>((resolve) => {
    finishUpload = resolve;
  });
  vi.spyOn(client, 'uploadContent').mockReturnValue(upload);
  const bird = { url: 'mxc://example.org/bird', body: 'Bird', info: { w: 32, h: 32 } };
  vi.spyOn(imagePackUpload, 'readImagePackUpload').mockResolvedValue({
    shortcode: 'bird',
    ...bird,
  });
  await act(async () => click('Select'));
  act(() => sync(added));
  await act(async () => finishUpload({ content_uri: bird.url }));
  await act(async () => click('Apply Changes'));
  expect(set).toHaveBeenCalledWith(AccountDataEvent.PoniesUserEmotes, {
    ...base,
    images: { cat, dog, bird },
  });
});
