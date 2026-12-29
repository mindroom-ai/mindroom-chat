// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ClientEvent, createClient, MatrixEvent, Method, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import * as dom from '../../lib/dom';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { StateEvent } from '../../matrix/types/room';
import type { PackAddress, PackContent } from '../custom/types';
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
        type: StateEvent.RoomCreate,
        room_id: room.roomId,
        state_key: '',
        sender: '@moderator:example.org',
        content: { creator: '@moderator:example.org', room_version: '10' },
      }),
      new MatrixEvent({
        type: StateEvent.RoomPowerLevels,
        room_id: room.roomId,
        state_key: '',
        content: { state_default: 50, users: { [userId]: 100 } },
      }),
      new MatrixEvent({
        type: StateEvent.RoomMember,
        room_id: room.roomId,
        state_key: userId,
        sender: userId,
        content: { membership: 'join' },
      }),
    ]);
  }
  let sequence = 0;
  const sync = (content: PackContent, event_id = `$remote${++sequence}`) => {
    const event = new MatrixEvent({
      content,
      ...(address
        ? {
            event_id,
            type: StateEvent.PoniesRoomEmotes,
            room_id: address.roomId,
            state_key: address.stateKey,
          }
        : { type: AccountDataEvent.PoniesUserEmotes }),
    });
    if (room) room.currentState.setStateEvents([event]);
    else {
      client.store.storeAccountDataEvents([event]);
      client.emit(ClientEvent.AccountData, event);
    }
  };
  sync(content);
  const send = vi.spyOn(client, 'sendStateEvent').mockResolvedValue({ event_id: '$saved' });
  const set = vi.spyOn(client, 'setAccountData').mockResolvedValue({});
  const editor = (selected: PackAddress | undefined) => (
    <MatrixClientProvider value={client}>
      <ImagePackView address={selected} requestClose={() => undefined} />
    </MatrixClientProvider>
  );
  const { rerender } = render(editor(address));
  const expectWrite = (next: PackContent) => {
    if (address)
      expect(send).toHaveBeenLastCalledWith(
        address.roomId,
        StateEvent.PoniesRoomEmotes,
        next,
        address.stateKey
      );
    else expect(set).toHaveBeenLastCalledWith(AccountDataEvent.PoniesUserEmotes, next);
  };
  return {
    client,
    room,
    sync,
    send,
    set,
    write: address ? send : set,
    expectWrite,
    select: (selected: PackAddress | undefined) => rerender(editor(selected)),
  };
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const apply = () => act(async () => click('Apply Changes'));
const formField = (name: string, value: string) => {
  const input = screen.getByLabelText(name);
  fireEvent.change(input, { target: { value } });
  return within(input.closest('form')!);
};
const editBody = (body: string, shortcode = 'cat') => {
  click(`Edit :${shortcode}:`);
  fireEvent.click(formField('Body:', body).getByRole('button', { name: 'Save' }));
};
const expectBlocked = async (write: { mock: { calls: unknown[] } }, recovery: string) => {
  expect(screen.getByRole('button', { name: 'Apply Changes' }).matches(':disabled')).toBe(true);
  await apply();
  expect(write.mock.calls).toHaveLength(0);
  expect(screen.getByRole('alert').textContent).toContain(recovery);
};
const cat = { url: 'mxc://example.org/cat', body: 'Original label' };
const dog = { url: 'mxc://example.org/dog' };
const base = { pack: { display_name: 'Animals' }, images: { cat } };
const added = { ...base, images: { cat, dog } };
const bird = { url: 'mxc://example.org/bird', body: 'Bird', info: { w: 32, h: 32 } };

function deferred<T>() {
  let finish!: (value: T) => void;
  let fail!: (reason: Error) => void;
  const promise = new Promise<T>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { fail, finish, promise };
}

const birdFile = () => new File(['image'], 'bird.png', { type: 'image/png' });
function mockMedia(client: ReturnType<typeof createClient>) {
  const upload = deferred<{ content_uri: string }>();
  vi.spyOn(client, 'uploadContent').mockReturnValue(upload.promise);
  vi.spyOn(imagePackUpload, 'readImagePackUpload').mockResolvedValue({
    shortcode: 'bird',
    ...bird,
  });
  return upload;
}

async function beginUpload(client: ReturnType<typeof createClient>) {
  vi.spyOn(dom, 'selectFile').mockResolvedValueOnce([birdFile()]);
  const { finish } = mockMedia(client);
  await act(async () => click('Select'));
  return () => act(async () => finish({ content_uri: bird.url }));
}

it.each([
  ['room', ' \t ', 'Unknown'],
  ['room', 'Party Animals', 'Party Animals'],
  ['personal', ' \t ', 'Personal Pack'],
])('shows the %s pack name %j as %j', (kind, name, expected) => {
  openPack(kind, { pack: { display_name: name } });
  expect(screen.getByText(expected)).toBeTruthy();
});

it.each(['room', 'personal'])('retains a %s draft across an addition or deletion', async (kind) => {
  const { sync, write } = openPack(kind, base);
  for (const remote of [added, { ...base, images: { dog } }]) {
    editBody('Draft label');
    act(() => sync(remote));
    await expectBlocked(write, 'Reset');
    expect(screen.getByText('Draft label')).toBeTruthy();
    click('Reset');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(':dog:')).toBeTruthy();
    expect(screen.queryByText(':cat:') !== null).toBe('cat' in remote.images);
  }
});

it.each([
  ['personal', false],
  ['room', false],
  ['personal', true],
  ['room', true],
] as const)(
  'retains conflicting %s form input across sync before Save (batched=%s)',
  async (kind, batched) => {
    const { sync, write } = openPack(kind, base);
    const personal = kind === 'personal';
    const [field, local, remote] = personal
      ? ['Shortcode:', 'kitten', { ...base, images: { cat: { ...cat, body: 'Synced label' } } }]
      : ['Name', 'Draft name', { ...base, pack: { ...base.pack, attribution: 'Synced credit' } }];
    click(personal ? 'Edit :cat:' : 'Edit');
    formField(field, local);
    if (!batched) act(() => sync(remote));
    await act(async () => {
      if (batched) sync(remote);
      click('Save');
    });
    await expectBlocked(write, 'Cancel');
    expect(screen.getByLabelText(field)).toHaveProperty('value', local);
    click('Cancel');
    expect(screen.getByText(personal ? 'Synced label' : 'Synced credit')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Apply Changes' })).toBeNull();
  }
);

it('does not recreate a deleted room pack from a metadata editor with empty opening fields', async () => {
  const { sync, write } = openPack('room', { images: { cat } });
  click('Edit');
  formField('Name', 'Draft name');
  act(() => sync({}));
  click('Save');
  await expectBlocked(write, 'Cancel');
  expect(screen.getByLabelText('Name')).toHaveProperty('value', 'Draft name');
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
  expect(screen.queryByRole('alert')?.textContent ?? '').toMatch(/Pack changed.*Reset/);
  expect(screen.getByRole('button', { name: 'Apply Changes' }).matches(':disabled')).toBe(true);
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
  const { sync, expectWrite } = openPack('personal', base);
  click('Remove :cat:');
  click('Edit');
  await act(async () => {
    sync(added);
    click('Apply Changes');
  });
  expectWrite({ ...base, images: { dog } });
});

it.each(['visible', 'marked', 'batched'])('checks the %s removal identity', async (timing) => {
  const { sync, send, expectWrite } = openPack('room', added);
  click('Edit');
  const replace = () => sync({ ...base, images: { cat: dog, kitten: cat } });
  if (timing === 'visible') act(replace);
  click('Remove :cat:');
  if (timing === 'marked') act(replace);
  await act(async () => {
    if (timing === 'batched') replace();
    click('Apply Changes');
  });
  if (timing === 'visible') expectWrite({ ...base, images: { kitten: cat } });
  else {
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/Pack changed.*Reset/);
    click('Reset');
  }
  expect(screen.getByText(':kitten:')).toBeTruthy();
});

it('skips a removal when the target is already absent', async () => {
  const { sync, set } = openPack('personal', added);
  click('Remove :cat:');
  act(() => sync({ ...base, images: { dog } }));
  await apply();
  expect(set).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Apply Changes' })).toBeNull();
  expect(screen.getByText(':dog:')).toBeTruthy();
});

it.each([true, false])('defers a second room write until the echo (early=%s)', async (early) => {
  const { client, sync, send, expectWrite } = openPack('room', added);
  const pending = deferred<{ event_id: string }>();
  send.mockReturnValueOnce(pending.promise);
  const read = vi.spyOn(client, 'getStateEvent');
  const first = { ...added, images: { ...added.images, cat: { ...cat, body: 'First save' } } };
  editBody('First save');
  await apply();
  if (early) act(() => sync(first, '$first'));
  await act(async () => pending.finish({ event_id: '$first' }));
  editBody('Second save', 'dog');
  if (!early) {
    await apply();
    expect(send).toHaveBeenCalledTimes(1);
    act(() => sync(first, '$first'));
  }
  await apply();
  expect(send).toHaveBeenCalledTimes(2);
  expect(read).not.toHaveBeenCalled();
  expectWrite({ ...first, images: { ...first.images, dog: { ...dog, body: 'Second save' } } });
});

it('keeps applied metadata before sync and accepts a draft across its echo', async () => {
  const { sync, expectWrite } = openPack('personal', base);
  click('Edit');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed pack' } });
  click('Save');
  await apply();
  expect(screen.getByText('Renamed pack')).toBeTruthy();
  editBody('Second edit');
  const echo = {
    images: { cat: { body: cat.body, url: cat.url } },
    pack: { display_name: 'Renamed pack' },
  };
  act(() => sync(echo));
  await apply();
  expectWrite({ ...echo, images: { cat: { ...cat, body: 'Second edit' } } });
});

it('accepts a personal echo before the setter resolves and yields to later sync', async () => {
  const { set, sync, expectWrite } = openPack('personal', base);
  const pending = deferred<Record<string, never>>();
  set.mockReturnValueOnce(pending.promise);
  editBody('First label');
  await apply();
  const echo = { ...base, images: { cat: { body: 'First label', url: cat.url } } };
  act(() => sync(echo));
  await act(async () => pending.finish({}));
  expect(screen.getByText('First label')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  const remote = { ...echo, pack: { display_name: 'Remote pack' } };
  act(() => sync(remote));
  editBody('Second label');
  await apply();
  expectWrite({ ...remote, images: { cat: { ...cat, body: 'Second label' } } });
});

it('keeps an accepted room edit when Reset clears a later draft before its echo', async () => {
  const { send, sync, expectWrite } = openPack('room', added);
  const accepted = { ...added, images: { ...added.images, cat: { ...cat, body: 'First label' } } };
  editBody('First label');
  await apply();
  editBody('Discard me', 'dog');
  click('Reset');
  expect(screen.queryByText('Discard me')).toBeNull();
  editBody('Keep me', 'dog');
  await apply();
  expect(send).toHaveBeenCalledTimes(1);
  expect(screen.getByText('First label')).toBeTruthy();
  act(() => sync(accepted, '$saved'));
  await apply();
  expect(send).toHaveBeenCalledTimes(2);
  expectWrite({
    ...accepted,
    images: { ...accepted.images, dog: { ...dog, body: 'Keep me' } },
  });
});

it('keeps the accepted room payload when a different queued event arrives before its echo', async () => {
  const { client, sync, send, expectWrite } = openPack('room', added);
  const submitted = { ...added, images: { ...added.images, cat: { ...cat, body: 'First label' } } };
  const remote = { ...added, pack: { display_name: 'Queued name' } };
  const read = vi.spyOn(client, 'getStateEvent').mockResolvedValue(submitted);
  editBody('First label');
  await apply();
  await act(async () => sync(remote));
  editBody('Second label', 'dog');
  await apply();
  expect(send).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(1);
  expect(screen.getByText('First label')).toBeTruthy();
  act(() => sync(submitted, '$saved'));
  await apply();
  expect(send).toHaveBeenCalledTimes(2);
  expectWrite({
    ...submitted,
    images: { ...submitted.images, dog: { ...dog, body: 'Second label' } },
  });
});

it.each(['personal', 'room'])(
  'accepts a confirmed %s update without the exact echo or discarding a later draft',
  async (kind) => {
    const { client, send, set, sync, write } = openPack(kind, added);
    const pending = deferred<{ event_id: string }>();
    send.mockReturnValueOnce(pending.promise);
    set.mockReturnValueOnce(pending.promise.then(() => ({})));
    const checked = deferred<PackContent>();
    const read =
      kind === 'room'
        ? vi.spyOn(client, 'getStateEvent').mockReturnValue(checked.promise)
        : vi.spyOn(client.http, 'authedRequest').mockReturnValue(checked.promise);
    editBody('First label');
    await apply();
    const remote = {
      pack: { display_name: 'Newer name' },
      images: { ...added.images, cat: { ...cat, body: 'First label' } },
    };
    act(() => sync(remote));
    await act(async () => pending.finish({ event_id: '$first' }));
    editBody('New draft', 'dog');
    await act(async () => checked.finish(remote));
    expect(read).toHaveBeenCalledTimes(1);
    if (kind === 'personal')
      expect(read).toHaveBeenCalledWith(
        Method.Get,
        '/user/%40viewer%3Aexample.org/account_data/im.ponies.user_emotes'
      );
    else
      expect(read).toHaveBeenCalledWith('!room:example.org', StateEvent.PoniesRoomEmotes, 'party');
    expect(screen.getByText('New draft')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Reset');
    await apply();
    expect(write).toHaveBeenCalledTimes(1);
    click('Reset');
    expect(screen.getByText('Newer name')).toBeTruthy();
    expect(screen.getByText('First label')).toBeTruthy();
  }
);

it('ignores a lookup for an older personal event and applies from the confirmed coalesced update', async () => {
  const { client, sync, set, expectWrite } = openPack('personal', added);
  const older = deferred<PackContent>();
  const newer = deferred<PackContent>();
  const read = vi
    .spyOn(client.http, 'authedRequest')
    .mockReturnValueOnce(older.promise)
    .mockReturnValueOnce(newer.promise);
  editBody('First label');
  await apply();
  const queued = { ...added, pack: { display_name: 'Queued name' } };
  const combined = {
    pack: { display_name: 'Combined name' },
    images: { ...added.images, cat: { ...cat, body: 'First label' } },
  };
  act(() => sync(queued));
  act(() => sync(combined));
  await act(async () => older.finish(queued));
  expect(screen.getByText('Animals')).toBeTruthy();
  expect(screen.queryByText('Combined name')).toBeNull();
  expect(screen.getByRole('alert').textContent).toContain('Waiting for sync');
  await act(async () => newer.finish(combined));
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Combined name')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  editBody('Second label', 'dog');
  await apply();
  expect(set).toHaveBeenCalledTimes(2);
  expectWrite({
    ...combined,
    images: { ...combined.images, dog: { ...dog, body: 'Second label' } },
  });
});

it('ignores a room confirmation that finishes after selecting another pack', async () => {
  const { client, sync, select, set } = openPack('room', added);
  const checked = deferred<PackContent>();
  vi.spyOn(client, 'getStateEvent').mockReturnValue(checked.promise);
  editBody('Room label');
  await apply();
  const remote = { ...added, pack: { display_name: 'Other room name' } };
  act(() => sync(remote));

  const personal = { pack: { display_name: 'My emojis' }, images: { cat } };
  client.store.storeAccountDataEvents([
    new MatrixEvent({ type: AccountDataEvent.PoniesUserEmotes, content: personal }),
  ]);
  select(undefined);
  editBody('Personal label');
  await apply();
  editBody('Later personal draft');
  await act(async () => checked.finish(remote));
  expect(screen.getByText('My emojis')).toBeTruthy();
  expect(screen.getByText('Later personal draft')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  await apply();
  expect(set).toHaveBeenCalledTimes(1);
});

it('guards a personal write after a mismatching sync until its echo', async () => {
  const { client, set, sync, expectWrite } = openPack('personal', added);
  vi.spyOn(client.http, 'authedRequest').mockRejectedValue(new Error('Not available'));
  const pending = deferred<Record<string, never>>();
  set.mockReturnValueOnce(pending.promise);
  const submitted = {
    ...added,
    images: { ...added.images, cat: { ...cat, body: 'First label' } },
  };
  editBody('First label');
  await apply();
  expectWrite(submitted);
  // The SDK setter can resolve after another device's queued event, not our own echo.
  act(() => sync({ ...added, pack: { display_name: 'Remote pack' } }));
  await act(async () => pending.finish({}));
  editBody('Dog label', 'dog');
  await apply();
  expect(set).toHaveBeenCalledTimes(1);
  expect(screen.getByText('First label')).toBeTruthy();
  expect(screen.getByText('Dog label')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('Waiting for sync');

  act(() => sync(submitted));
  expect(screen.queryByRole('alert')).toBeNull();
  await apply();
  expect(set).toHaveBeenCalledTimes(2);
  expectWrite({
    ...submitted,
    images: { ...submitted.images, dog: { ...dog, body: 'Dog label' } },
  });
});

it.each(['room', 'personal'])(
  'retries a failed %s confirmation without discarding edits',
  async (kind) => {
    const { client, sync, write } = openPack(kind, added);
    const checked = deferred<PackContent>();
    const read =
      kind === 'room' ? vi.spyOn(client, 'getStateEvent') : vi.spyOn(client.http, 'authedRequest');
    read.mockRejectedValueOnce(new Error('Not available')).mockReturnValueOnce(checked.promise);
    editBody('First label');
    await apply();
    const combined = {
      pack: { display_name: 'Combined name' },
      images: { ...added.images, cat: { ...cat, body: 'First label' } },
    };
    await act(async () => sync(combined));
    editBody('Later draft', 'dog');
    expect(read).toHaveBeenCalledTimes(1);
    expect(screen.getByText('First label')).toBeTruthy();
    await act(async () => click('Retry'));
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getByText('Later draft')).toBeTruthy();
    await act(async () => checked.finish(combined));
    expect(screen.getByText('Later draft')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Reset');
    await apply();
    expect(write).toHaveBeenCalledTimes(1);
    click('Reset');
    expect(screen.getByText('Combined name')).toBeTruthy();
    expect(screen.getByText('First label')).toBeTruthy();
  }
);

it.each([
  ['room', false],
  ['personal', false],
  ['room', true],
  ['personal', true],
] as const)(
  'keeps a fresh %s upload apart from its open name form (Save=%s)',
  async (kind, save) => {
    const { client, sync, write, expectWrite } = openPack(kind, base);
    click('Edit');
    const remote = { ...added, pack: { ...base.pack, attribution: 'Synced credit' } };
    act(() => sync(remote));
    const finish = await beginUpload(client);
    await finish();
    if (save) {
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Draft name' } });
      click('Save');
      expect(screen.queryByRole('alert')?.textContent ?? '').toContain('Cancel this edit');
      expect(screen.queryByLabelText('Name')?.getAttribute('value')).toBe('Draft name');
    }
    await expectBlocked(write, 'Cancel');
    click('Cancel');
    expect(screen.queryByRole('alert')).toBeNull();
    await apply();
    expect(write).toHaveBeenCalledTimes(1);
    expectWrite({ ...remote, images: { cat, dog, bird } });
    expect(client.uploadContent).toHaveBeenCalledTimes(1);
  }
);

it.each(['room', 'personal'])(
  'opens a fresh %s image editor while old metadata is open',
  async (kind) => {
    const { sync, expectWrite } = openPack(kind, base);
    click('Edit');
    act(() => sync(added));
    editBody('New label');
    click('Cancel');
    await apply();
    expectWrite({ ...added, images: { dog, cat: { ...cat, body: 'New label' } } });
  }
);

it('replaces a rejected row editor without carrying its conflict forward', async () => {
  const { client, sync, expectWrite } = openPack('room', added);
  click('Edit :cat:');
  act(() => sync({ ...added, images: { cat: { ...cat, body: 'Synced label' }, dog } }));
  await (
    await beginUpload(client)
  )();
  click('Save');
  expect(screen.queryByLabelText('Body:')?.getAttribute('value')).toBe('Original label');
  editBody('New dog label', 'dog');
  expect(screen.queryByRole('alert')).toBeNull();
  await apply();
  expectWrite({
    ...added,
    images: { cat: { ...cat, body: 'Synced label' }, dog: { ...dog, body: 'New dog label' }, bird },
  });
});

it('saves form fields into an upload draft from the same base', async () => {
  const { client, expectWrite } = openPack('personal', base);
  click('Edit');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Draft name' } });
  const finish = await beginUpload(client);
  await finish();
  click('Save');
  await apply();
  expectWrite({ pack: { display_name: 'Draft name' }, images: { cat, bird } });
});

it('keeps an open row after remote deletion and a fresh upload', async () => {
  const { client, sync, expectWrite } = openPack('room', base);
  click('Edit :cat:');
  fireEvent.change(screen.getByLabelText('Body:'), { target: { value: 'Draft label' } });
  const remote = { ...base, images: { dog } };
  act(() => sync(remote));
  const finish = await beginUpload(client);
  await finish();
  click('Save');
  expect(screen.queryByRole('alert')?.textContent ?? '').toMatch(/Pack changed/);
  expect(screen.queryByLabelText('Body:')?.getAttribute('value')).toBe('Draft label');
  click('Cancel');
  expect(screen.queryByRole('alert')).toBeNull();
  await apply();
  expectWrite({ ...remote, images: { dog, bird } });
});

it.each(['personal', 'room'])('adds uploads to the latest live %s pack', async (kind) => {
  const { client, sync, expectWrite } = openPack(kind, base);
  const finish = await beginUpload(client);
  act(() => sync(added));
  await finish();
  await apply();
  expectWrite({ ...base, images: { cat, dog, bird } });
});

it.each([true, false])('keeps an upload stale after room deletion (form=%s)', async (form) => {
  const { client, sync, write } = openPack('room', base);
  const finish = await beginUpload(client);
  act(() => sync({}));
  if (form) click('Edit');
  await finish();
  await expectBlocked(write, 'Reset');
  expect(screen.getByText(':bird:')).toBeTruthy();
  click('Reset');
  expect(screen.queryByText(':bird:')).toBeNull();
  expect(screen.queryByText(':cat:')).toBeNull();
});

it.each(['personal', 'room'])('can upload the first image in an empty %s pack', async (kind) => {
  const { client, expectWrite } = openPack(kind, {});
  const finish = await beginUpload(client);
  await finish();
  await apply();
  expectWrite({ images: { bird } });
});

it.each(['personal', 'room'])(
  'blocks %s Apply from picker start through media upload',
  async (kind) => {
    const { client, write, expectWrite } = openPack(kind, base);
    const picker = deferred<File[]>();
    vi.spyOn(dom, 'selectFile').mockReturnValue(picker.promise);
    const media = mockMedia(client);
    editBody('First label');
    await act(async () => {
      click('Select');
      click('Apply Changes');
    });
    expect(write).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Apply Changes' }).matches(':disabled')).toBe(true);
    await act(async () => picker.finish([birdFile()]));
    expect(client.uploadContent).toHaveBeenCalledTimes(1);
    editBody('Final label');
    await apply();
    expect(write).not.toHaveBeenCalled();
    await act(async () => media.finish({ content_uri: bird.url }));
    await apply();
    expect(write).toHaveBeenCalledTimes(1);
    expectWrite({ ...base, images: { cat: { ...cat, body: 'Final label' }, bird } });
  }
);

it.each(['personal', 'room'])('blocks %s picker and open forms during Apply', async (kind) => {
  const { set, send, sync, write, expectWrite } = openPack(kind, {
    ...added,
    images: { ...added.images, bird },
  });
  const pending = deferred<{ event_id: string }>();
  set.mockReturnValueOnce(pending.promise.then(() => ({})));
  send.mockReturnValueOnce(pending.promise);
  const select = vi.spyOn(dom, 'selectFile').mockResolvedValue([]);
  editBody('First label');
  click('Edit');
  click('Edit :cat:');
  click('Remove :bird:');
  formField('Name', 'New name');
  formField('Body:', 'Second label');
  const nameForm = screen.getByLabelText('Name').closest('form')!;
  const rowForm = screen.getByLabelText('Body:').closest('form')!;
  const first = { ...added, images: { ...added.images, cat: { ...cat, body: 'First label' } } };
  await act(async () => {
    click('Apply Changes');
    click('Apply Changes');
    click('Select');
    click('Upload');
    fireEvent.submit(nameForm);
    fireEvent.submit(rowForm);
    click('Remove :dog:');
    click('Keep :bird:');
    click('Reset');
  });
  expect(write).toHaveBeenCalledTimes(1);
  expectWrite(first);
  expect(select).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Keep :bird:' }).matches(':disabled')).toBe(true);
  expect(screen.getByRole('button', { name: 'Remove :dog:' }).matches(':disabled')).toBe(true);
  expect(screen.getByRole('button', { name: 'Both' }).matches(':disabled')).toBe(true);
  for (const form of [nameForm, rowForm]) {
    expect(within(form).getByRole('button', { name: 'Save' }).matches(':disabled')).toBe(true);
    fireEvent.submit(form);
  }
  expect(screen.getByLabelText('Name')).toHaveProperty('value', 'New name');
  expect(screen.getByLabelText('Body:')).toHaveProperty('value', 'Second label');
  act(() => sync(first, '$first'));
  await act(async () => pending.finish({ event_id: '$first' }));
  expect(screen.queryByRole('button', { name: 'Apply Changes' })).toBeNull();
  expect(screen.queryByText(':bird:')).toBeNull();
  fireEvent.submit(nameForm);
  fireEvent.submit(rowForm);
  await apply();
  expect(write).toHaveBeenCalledTimes(2);
  expectWrite({
    pack: { display_name: 'New name' },
    images: { cat: { ...cat, body: 'Second label' }, dog },
  });
});

it.each(['cancel', 'picker error', 'media error'])(
  'releases Apply on upload %s',
  async (outcome) => {
    const { client, write, expectWrite } = openPack('personal', base);
    const picker = deferred<File[]>();
    vi.spyOn(dom, 'selectFile').mockReturnValue(picker.promise);
    const media = mockMedia(client);
    editBody('Draft label');
    await act(async () => click('Select'));
    await apply();
    expect(write).not.toHaveBeenCalled();
    await act(async () => {
      if (outcome === 'picker error') picker.fail(new Error(outcome));
      else picker.finish(outcome === 'cancel' ? [] : [birdFile()]);
    });
    if (outcome === 'media error') await act(async () => media.fail(new Error(outcome)));
    await apply();
    expect(write).toHaveBeenCalledTimes(1);
    expectWrite({ ...base, images: { cat: { ...cat, body: 'Draft label' } } });
  }
);

it('serializes an avatar upload without closing the metadata editor', async () => {
  const { client, write, expectWrite } = openPack('personal', base);
  const picker = deferred<File | undefined>();
  vi.spyOn(dom, 'selectFile').mockReturnValue(picker.promise);
  const media = mockMedia(client);
  editBody('Draft label');
  click('Edit');
  formField('Name', 'Draft name');
  await act(async () => {
    click('Upload');
    click('Apply Changes');
    click('Save');
  });
  expect(write).not.toHaveBeenCalled();
  await act(async () => picker.finish(birdFile()));
  await act(async () => media.finish({ content_uri: bird.url }));
  expect(screen.getByLabelText('Name')).toHaveProperty('value', 'Draft name');
  click('Save');
  await apply();
  expectWrite({
    pack: { display_name: 'Draft name', avatar_url: bird.url },
    images: { cat: { ...cat, body: 'Draft label' } },
  });
});

it.each([
  ['personal', 'picker'],
  ['room', 'picker'],
  ['personal', 'media'],
  ['room', 'media'],
  ['room', 'media error'],
])('does not restage a %s image after Reset during %s', async (kind, stage) => {
  const { client, write, expectWrite } = openPack(kind, base);
  const picker = deferred<File[]>();
  vi.spyOn(dom, 'selectFile').mockReturnValueOnce(picker.promise);
  const media = mockMedia(client);
  editBody('Discarded label');
  await act(async () => click('Select'));
  if (stage !== 'picker') await act(async () => picker.finish([birdFile()]));
  click('Reset');
  expect(screen.getByText('Original label')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Apply Changes' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Select' }).matches(':disabled')).toBe(false);
  if (stage === 'picker') await act(async () => picker.finish([birdFile()]));
  else if (stage === 'media error')
    await act(async () => media.fail(new Error('discarded upload')));
  else await act(async () => media.finish({ content_uri: bird.url }));
  expect(client.uploadContent).toHaveBeenCalledTimes(stage === 'picker' ? 0 : 1);
  expect(screen.queryByText(':bird:')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  editBody('Kept label');
  await apply();
  expect(write).toHaveBeenCalledTimes(1);
  expectWrite({ ...base, images: { cat: { ...cat, body: 'Kept label' } } });
});

it.each(['Cancel', 'Reset'])(
  'releases an abandoned avatar on %s without unlocking newer Apply',
  async (action) => {
    const { client, set, sync, expectWrite } = openPack('personal', base);
    const pending = deferred<Record<string, never>>();
    set.mockReturnValueOnce(pending.promise);
    const select = vi.spyOn(dom, 'selectFile').mockResolvedValueOnce(birdFile());
    const media = mockMedia(client);
    editBody('Draft label');
    click('Edit');
    await act(async () => click('Upload'));
    expect(client.uploadContent).toHaveBeenCalledTimes(1);
    click(action);
    expect(screen.queryByLabelText('Name')).toBeNull();
    expect(screen.getByRole('button', { name: 'Select' }).matches(':disabled')).toBe(false);
    if (action === 'Reset') {
      expect(screen.getByText('Original label')).toBeTruthy();
      editBody('Draft label');
    }
    await apply();
    expect(set).toHaveBeenCalledTimes(1);
    await act(async () => media.finish({ content_uri: bird.url }));
    await act(async () => {
      click('Apply Changes');
      click('Select');
    });
    expect(set).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Apply Changes' }).matches(':disabled')).toBe(true);
    const submitted = { ...base, images: { cat: { ...cat, body: 'Draft label' } } };
    act(() => sync(submitted));
    await act(async () => pending.finish({}));
    expectWrite(submitted);
    expect(screen.queryByRole('button', { name: 'Apply Changes' })).toBeNull();
  }
);

it('allows Cancel after a room permission downgrade while the row stays open', () => {
  const { room, sync, send } = openPack('room', base);
  if (!room) throw new Error('Expected a room');
  click('Edit :cat:');
  const form = formField('Body:', 'Draft label');
  act(() => {
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: StateEvent.RoomPowerLevels,
        room_id: room.roomId,
        state_key: '',
        content: { state_default: 50, users: { '@viewer:example.org': 0 } },
      }),
    ]);
    sync({ ...base, pack: { display_name: 'Remote name' } });
  });
  expect(screen.getByLabelText('Body:')).toHaveProperty('value', 'Draft label');
  expect(form.getByRole('button', { name: 'Save' }).matches(':disabled')).toBe(true);
  expect(screen.queryByRole('button', { name: 'Reset' })).toBeNull();
  fireEvent.click(form.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByLabelText('Body:')).toBeNull();
  expect(screen.getByText('Remote name')).toBeTruthy();
  expect(send).not.toHaveBeenCalled();
});

it.each([false, true])(
  'unlocks a failed Apply and rereads on retry (new sync=%s)',
  async (remote) => {
    const { set, sync, expectWrite } = openPack('personal', added);
    const pending = deferred<Record<string, never>>();
    set.mockReturnValueOnce(pending.promise);
    editBody('Draft label');
    click('Edit');
    formField('Name', 'Draft name');
    await apply();
    const form = screen.getByLabelText('Name').closest('form')!;
    fireEvent.submit(form);
    await act(async () => pending.fail(new Error('write rejected')));
    expect(screen.getByText('Draft label')).toBeTruthy();
    expect(screen.getByLabelText('Name')).toHaveProperty('value', 'Draft name');
    expect(within(form).getByRole('button', { name: 'Save' }).matches(':disabled')).toBe(false);
    fireEvent.submit(form);
    await act(async () => {
      if (remote) sync({ ...added, images: { ...added.images, bird } });
      click('Apply Changes');
    });
    expect(set).toHaveBeenCalledTimes(remote ? 1 : 2);
    if (remote)
      expect(
        screen
          .getAllByRole('alert')
          .map((node) => node.textContent)
          .join(' ')
      ).toContain('Reset');
    else
      expectWrite({
        pack: { display_name: 'Draft name' },
        images: { cat: { ...cat, body: 'Draft label' }, dog },
      });
  }
);
