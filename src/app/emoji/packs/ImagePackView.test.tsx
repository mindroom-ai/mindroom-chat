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
  return { client, sync, send, set };
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name, exact: true }));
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
  const upload = Promise.withResolvers<{ content_uri: string }>();
  vi.spyOn(client, 'uploadContent').mockReturnValue(upload.promise);
  const bird = { url: 'mxc://example.org/bird', body: 'Bird', info: { w: 32, h: 32 } };
  vi.spyOn(imagePackUpload, 'readImagePackUpload').mockResolvedValue({
    shortcode: 'bird',
    ...bird,
  });
  await act(async () => click('Select'));
  act(() => sync(added));
  await act(async () => upload.resolve({ content_uri: bird.url }));
  await act(async () => click('Apply Changes'));
  expect(set).toHaveBeenCalledWith(AccountDataEvent.PoniesUserEmotes, {
    ...base,
    images: { cat, dog, bird },
  });
});
