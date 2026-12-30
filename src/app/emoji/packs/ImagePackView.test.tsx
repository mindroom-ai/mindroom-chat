// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import {
  ClientEvent,
  createClient,
  MatrixError,
  MatrixEvent,
  Method,
  Room,
  RoomEvent,
  RoomStateEvent,
} from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import * as dom from '../../lib/dom';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { markClientDeactivated } from '../../matrix/client/closeClient';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { StateEvent } from '../../matrix/types/room';
import type { PackAddress, PackContent } from '../custom/types';
import { ImagePackView } from './ImagePackView';
import { RoomPacksPage } from '../../rooms/settings/RoomPacksPage';
import { Chats } from '../../settings/pages/Chats';
import { useServerEmojiRoom } from '../server/useServerEmojiRoom';
import { addToServerPack } from '../server/addToServerPack';
import { AddCustomEmoji } from '../board/components/AddCustomEmoji';
import * as imagePackUpload from './imagePackUpload';

vi.mock('../server/useServerEmojiRoom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/useServerEmojiRoom')>()),
  useServerEmojiRoom: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.mocked(useServerEmojiRoom).mockReset();
});

const userId = '@viewer:example.org';
const powerLevels = (roomId: string, level: number) =>
  new MatrixEvent({
    type: StateEvent.RoomPowerLevels,
    room_id: roomId,
    state_key: '',
    content: { state_default: 50, users: { [userId]: level } },
  });

function openPack(kind: string, content?: PackContent, roomKey = 'party', roomReady = true) {
  const client = createClient({ baseUrl: 'https://example.org', userId });
  const address = kind === 'room' ? { roomId: '!room:example.org', stateKey: roomKey } : undefined;
  const room = address && new Room(address.roomId, client, userId);
  if (room) {
    room.updateMyMembership('join');
    client.store.storeRoom(room);
    client.reEmitter.reEmit(room, [
      RoomStateEvent.Events,
      RoomEvent.TimelineReset,
      RoomEvent.MyMembership,
    ]);
    room.currentState.setStateEvents([
      ...(roomReady
        ? [
            new MatrixEvent({
              type: StateEvent.RoomCreate,
              room_id: room.roomId,
              state_key: '',
              sender: '@moderator:example.org',
              content: { creator: '@moderator:example.org', room_version: '10' },
            }),
          ]
        : []),
      powerLevels(room.roomId, 100),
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
  const sync = (
    content: PackContent,
    event_id = `$remote${++sequence}`,
    stateKey = address?.stateKey
  ) => {
    const event = new MatrixEvent({
      content,
      ...(address
        ? {
            event_id,
            type: StateEvent.PoniesRoomEmotes,
            room_id: address.roomId,
            state_key: stateKey,
          }
        : { type: AccountDataEvent.PoniesUserEmotes }),
    });
    if (room) room.currentState.setStateEvents([event]);
    else {
      client.store.storeAccountDataEvents([event]);
      client.emit(ClientEvent.AccountData, event);
    }
  };
  if (content) sync(content);
  const send = vi.spyOn(client, 'sendStateEvent').mockResolvedValue({ event_id: '$saved' });
  const set = vi.spyOn(client, 'setAccountDataRaw').mockResolvedValue({});
  const readRoom = vi
    .spyOn(client, 'getStateEvent')
    .mockImplementation(
      async (_roomId, type, key) =>
        room?.currentState.getStateEvents(type, key ?? '')?.getContent<PackContent>() ?? {}
    );
  const readPersonal = vi
    .spyOn(client.http, 'authedRequest')
    .mockImplementation(
      async () =>
        client
          .getAccountData(AccountDataEvent.PoniesUserEmotes as never)
          ?.getContent<PackContent>() ?? {}
    );
  const editor = (selected: PackAddress | undefined) => (
    <MatrixClientProvider value={client}>
      <ImagePackView address={selected} requestClose={() => undefined} />
    </MatrixClientProvider>
  );
  const { rerender } = render(editor(address));
  const close = () => rerender(<div />);
  const reopen = () => rerender(editor(address));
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
    read: address ? readRoom : readPersonal,
    write: address ? send : set,
    expectWrite,
    close,
    reopen,
    showBoard: (onAdd: (mxc: string, shortcode: string) => void) =>
      rerender(
        <MatrixClientProvider value={client}>
          <AddCustomEmoji
            file={new File(['gif'], 'new.gif', { type: 'image/gif' })}
            onAdd={onAdd}
            onCancel={() => undefined}
          />
        </MatrixClientProvider>
      ),
    showChats: () => {
      vi.mocked(useServerEmojiRoom).mockReturnValue(room);
      rerender(
        <MatrixClientProvider value={client}>
          <Chats requestClose={() => undefined} />
        </MatrixClientProvider>
      );
    },
    showRoomPacks: () => {
      if (!room) throw new Error('Expected a room pack');
      rerender(
        <MatrixClientProvider value={client}>
          <RoomPacksPage room={room} requestClose={() => undefined} />
        </MatrixClientProvider>
      );
    },
  };
}

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const viewLastPack = () => fireEvent.click(screen.getAllByRole('button', { name: 'View' }).at(-1)!);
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
  expect(screen.getByRole('button', { name: 'Save' }).matches(':disabled')).toBe(true);
  expect(screen.getByText('No Packs')).toBeTruthy();
  click('Cancel');
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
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

it.each(['room', 'personal'])('explains when sync overtakes a %s removal Apply', async (kind) => {
  const { sync, read, write, expectWrite } = openPack(kind, base);
  const checked = deferred<PackContent>();
  read.mockReturnValueOnce(checked.promise);
  click('Remove :cat:');
  await apply();
  act(() => sync(added));
  await act(async () => checked.finish(base));
  expect(write).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Keep :cat:' })).toBeTruthy();
  expect(screen.queryByRole('alert')?.textContent).toContain('Failed to apply changes');
  await apply();
  expect(write).toHaveBeenCalledOnce();
  expectWrite({ ...base, images: { dog } });
  expect(screen.queryByRole('button', { name: 'Keep :cat:' })).toBeNull();
  expect(screen.queryByText(/Failed to apply changes/)).toBeNull();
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

it.each([false, true])(
  'creates the first server emoji after Back (old tombstone=%s)',
  async (oldTombstone) => {
    const { client, send, showChats, sync } = openPack('room', oldTombstone ? {} : undefined, '');
    const firstRead = deferred<PackContent>();
    vi.mocked(client.getStateEvent).mockReturnValueOnce(firstRead.promise);
    showChats();
    viewLastPack();
    const finish = await beginUpload(client);
    await finish();
    await apply();
    expect(send).not.toHaveBeenCalled();
    click('Back');
    await act(async () => {
      if (oldTombstone) firstRead.finish({});
      else firstRead.fail(new MatrixError({ errcode: 'M_NOT_FOUND' }, 404));
    });
    expect(send).toHaveBeenCalledWith(
      '!room:example.org',
      StateEvent.PoniesRoomEmotes,
      { images: { bird } },
      ''
    );
    viewLastPack();
    expect(screen.getByText(':bird:')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Select' }).matches(':disabled')).toBe(false);
    await act(async () => sync({}));
    expect(screen.queryByRole('button', { name: 'Select' })).toBeNull();
  }
);

it('makes an open live pack read-only on a tombstone or power-only sync', async () => {
  const { client, room, sync, send, showChats } = openPack('room', added);
  showChats();
  viewLastPack();
  click('Remove :dog:');
  act(() => room!.currentState.setStateEvents([powerLevels(room!.roomId, 0)]));
  expect(screen.getByRole('button', { name: 'Apply Changes' }).matches(':disabled')).toBe(true);
  await apply();
  expect(client.getStateEvent).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  click('Reset');
  act(() => room!.currentState.setStateEvents([powerLevels(room!.roomId, 100)]));
  act(() => sync({}));
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Select' })).toBeNull();
  expect(screen.getByRole('alert').textContent).toContain('No Packs');
});

it.each([
  ['personal', true],
  ['personal', false],
  ['room', true],
  ['room', false],
] as const)(
  'shows a coalesced %s pack without manual retry (before ACK=%s)',
  async (kind, early) => {
    const { close, reopen, sync, send, set } = openPack(kind, added);
    const pending = deferred<{ event_id: string }>();
    send.mockReturnValueOnce(pending.promise);
    set.mockReturnValueOnce(pending.promise.then(() => ({})));
    const combined = {
      pack: { display_name: 'Combined name' },
      images: { ...added.images, cat: { ...cat, body: 'First label' } },
    };
    editBody('First label');
    await apply();
    close();
    if (early) act(() => sync(combined));
    await act(async () => pending.finish({ event_id: '$accepted' }));
    if (!early) await act(async () => sync(combined));
    reopen();
    expect(screen.getByText('Combined name')).toBeTruthy();
    expect(screen.getByText('First label')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  }
);

it('does not let the board replace a room pack whose edit PUT is outstanding', async () => {
  const { client, room, send, close } = openPack('room', added);
  const pending = deferred<{ event_id: string }>();
  send.mockReturnValueOnce(pending.promise);
  editBody('First label');
  await apply();
  close();
  await expect(addToServerPack(client, room!, 'bird', bird)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  await act(async () => pending.finish({ event_id: '$saved' }));
});

it('does not let the personal board replace an outstanding editor PUT', async () => {
  const { client, set, showBoard } = openPack('personal', added);
  const pending = deferred<Record<string, never>>();
  set.mockReturnValueOnce(pending.promise);
  editBody('First label');
  await apply();
  const onAdd = vi.fn();
  vi.spyOn(dom, 'loadImageElement').mockResolvedValue(new Image(32, 32));
  vi.spyOn(client, 'uploadContent').mockResolvedValue({ content_uri: bird.url });
  showBoard(onAdd);
  const input = screen.getByRole('textbox');
  await act(async () => fireEvent.submit(input.closest('form')!));
  expect(client.uploadContent).toHaveBeenCalledOnce();
  expect(client.http.authedRequest).toHaveBeenCalledOnce();
  expect(set).toHaveBeenCalledOnce();
  expect(onAdd).not.toHaveBeenCalled();
  await act(async () => pending.finish({}));
});

it.each([
  ['room', true],
  ['room', false],
  ['personal', true],
  ['personal', false],
] as const)('keeps a %s write through Back before its echo (acked=%s)', async (kind, acked) => {
  const { read: fresh, close, reopen, sync, send, set, write, expectWrite } = openPack(kind, added);
  const response = deferred<{ event_id: string }>();
  send.mockReturnValueOnce(response.promise);
  set.mockReturnValueOnce(response.promise.then(() => ({})));
  const accepted = { ...added, images: { ...added.images, cat: { ...cat, body: 'First label' } } };
  fresh.mockResolvedValueOnce(added).mockResolvedValue(accepted);
  editBody('First label');
  await apply();
  if (acked) await act(async () => response.finish({ event_id: '$first' }));
  close();
  reopen();
  if (!acked) {
    editBody('Before ACK', 'dog');
    await apply();
    expect(write).toHaveBeenCalledTimes(1);
    await act(async () => response.finish({ event_id: '$first' }));
    click('Reset');
  }
  await act(async () => sync({ ...added, pack: { display_name: 'Queued name' } }));
  expect(screen.getByText('First label')).toBeTruthy();
  click('Remove :dog:');
  await apply();
  const second = { ...accepted, images: { cat: accepted.images.cat } };
  fresh.mockResolvedValueOnce(second);
  await act(async () => sync(accepted, '$first'));
  expect(screen.queryByText(':dog:')).toBeNull();
  expect(fresh).toHaveBeenCalledTimes(4);
  expect(write).toHaveBeenCalledTimes(2);
  expectWrite({ ...accepted, images: { cat: accepted.images.cat } });
});

it.each(['missing', 'old tombstone', 'tombstone during GET'])(
  'edits a created room pack before Create reaches sync (%s)',
  async (initial) => {
    const key = initial === 'missing' ? '' : '2';
    const { client, send, showRoomPacks, sync, read } = openPack('room', added, key ? '' : 'party');
    if (key) act(() => sync({}, '$old-tombstone', key));
    showRoomPacks();
    const checked = deferred<PackContent>();
    if (initial === 'tombstone during GET') read.mockReturnValueOnce(checked.promise);
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
      target: { value: 'New pack' },
    });
    await act(async () => click('Create'));
    if (initial === 'tombstone during GET') {
      expect(send).not.toHaveBeenCalled();
      act(() => sync({}, '$new-tombstone', key));
      await act(async () => checked.finish({}));
    }
    const created = { pack: { display_name: 'New pack' }, images: {} };
    expect(send).toHaveBeenLastCalledWith(
      '!room:example.org',
      StateEvent.PoniesRoomEmotes,
      created,
      key
    );
    expect(screen.getByText('New pack')).toBeTruthy();
    vi.mocked(client.getStateEvent).mockResolvedValueOnce(created);
    const finish = await beginUpload(client);
    await finish();
    await apply();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(
      '!room:example.org',
      StateEvent.PoniesRoomEmotes,
      { ...created, images: { bird } },
      key
    );
  }
);

it('refuses to create over a room pack that has not synced', async () => {
  const { client, send, showRoomPacks } = openPack('room', added);
  const checked = deferred<PackContent>();
  showRoomPacks();
  vi.mocked(client.getStateEvent).mockReturnValueOnce(checked.promise);
  const name = screen.getByRole('textbox', { name: 'Name' });
  fireEvent.change(name, { target: { value: 'New pack' } });
  await act(async () => click('Create'));
  expect(name).toHaveProperty('readOnly', true);
  await act(async () => checked.finish(added));
  expect(send).not.toHaveBeenCalled();
  expect(name).toHaveProperty('value', 'New pack');
  expect(name).toHaveProperty('readOnly', false);
});

it.each(['unchanged', 'occupied', 'revoked'])(
  'checks confirmed Create after opening a different pack during validation (%s)',
  async (outcome) => {
    const { client, room, send, showRoomPacks } = openPack('room', added);
    const checked = deferred<PackContent>();
    vi.mocked(client.getStateEvent).mockReturnValueOnce(checked.promise);
    showRoomPacks();
    formField('Name', 'New pack');
    await act(async () => click('Create'));
    expect(client.getStateEvent).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    click('View');
    if (outcome === 'revoked') act(() => room!.updateMyMembership('leave'));
    await act(async () => checked.finish(outcome === 'occupied' ? base : {}));
    if (outcome === 'unchanged') {
      expect(send).toHaveBeenCalledExactlyOnceWith(
        '!room:example.org',
        StateEvent.PoniesRoomEmotes,
        {
          pack: { display_name: 'New pack' },
          images: {},
        },
        ''
      );
    } else expect(send).not.toHaveBeenCalled();
    expect(screen.getByText('Original label')).toBeTruthy();
  }
);

it.each(['unchanged', 'changed'])(
  'validates each confirmed Delete after leaving Room Packs (%s)',
  async (outcome) => {
    const { client, room, send, showRoomPacks, showChats, sync } = openPack('room', added);
    const second = { ...base, pack: { display_name: 'Second pack' } };
    act(() => sync(second, '$second', '2'));
    const checked = deferred<PackContent>();
    vi.mocked(client.getStateEvent).mockImplementation(async (_room, _type, key) =>
      key === '2' ? second : checked.promise
    );
    showRoomPacks();
    screen
      .getAllByRole('button', { name: /^Delete (Animals|Second pack)$/ })
      .forEach((row) => fireEvent.click(row));
    await act(async () => click('Delete'));
    expect(send).toHaveBeenCalledExactlyOnceWith(
      room!.roomId,
      StateEvent.PoniesRoomEmotes,
      {},
      '2'
    );
    showChats();
    if (outcome === 'changed') act(() => sync({ ...added, pack: { display_name: 'Remote name' } }));
    await act(async () => checked.finish(added));
    expect(send).toHaveBeenCalledTimes(outcome === 'changed' ? 1 : 2);
    if (outcome === 'unchanged')
      expect(send).toHaveBeenLastCalledWith(room!.roomId, StateEvent.PoniesRoomEmotes, {}, 'party');
  }
);

it('shares Room Packs readiness with the writer before RoomCreate sync', () => {
  const { room, showRoomPacks } = openPack('room', added, 'party', false);
  showRoomPacks();
  expect(screen.getByRole('button', { name: 'View' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Create' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Delete Animals' })).toBeNull();
  act(() =>
    room!.currentState.setStateEvents([
      new MatrixEvent({
        type: StateEvent.RoomCreate,
        room_id: room!.roomId,
        state_key: '',
        sender: '@moderator:example.org',
        content: { room_version: '10' },
      }),
    ])
  );
  expect(screen.getByRole('button', { name: 'Create' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Delete Animals' })).toBeTruthy();
});

it('keeps Cancel available but disables a marked Delete after permission drops', async () => {
  const { client, room, send, showRoomPacks } = openPack('room', added);
  showRoomPacks();
  click('Delete Animals');
  act(() => room!.updateMyMembership('leave'));
  expect(screen.getByRole('button', { name: 'Delete' }).matches(':disabled')).toBe(true);
  expect(screen.queryByRole('button', { name: 'Create' })).toBeNull();
  await act(async () => click('Delete'));
  expect(client.getStateEvent).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  click('Cancel');
  expect(screen.getByRole('button', { name: 'View' })).toBeTruthy();
});

it('does not transfer a failed delete mark to a replacement at the first pack key', async () => {
  const { client, room, send, showRoomPacks, sync } = openPack('room', added, '');
  const replacement = { ...base, pack: { display_name: 'Replacement' } };
  vi.mocked(client.getStateEvent).mockResolvedValueOnce(replacement);
  showRoomPacks();
  click('Delete Animals');
  await act(async () => click('Delete'));
  expect(send).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toContain('Failed to remove packs');
  act(() => sync(replacement, '$replacement'));
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  expect(screen.getByRole('button', { name: 'View' })).toBeTruthy();
  act(() => sync(added, '$remote1'));
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  act(() => sync(replacement, '$replacement'));
  click('Delete Replacement');
  await act(async () => click('Delete'));
  expect(send).toHaveBeenCalledExactlyOnceWith(room!.roomId, StateEvent.PoniesRoomEmotes, {}, '');
});

it.each(['deleted', 'replacement', 'revoked', 'read error'])(
  'validates a second Delete before the first tombstone sync (%s)',
  async (outcome) => {
    const { client, room, send, showRoomPacks } = openPack('room', added, '');
    showRoomPacks();
    click('Delete Animals');
    await act(async () => click('Delete'));
    expect(send).toHaveBeenCalledExactlyOnceWith(room!.roomId, StateEvent.PoniesRoomEmotes, {}, '');
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();

    const checked = deferred<PackContent>();
    const get = vi.mocked(client.getStateEvent);
    get.mockClear().mockReturnValueOnce(checked.promise);
    click('Delete Animals');
    await act(async () => click('Delete'));
    expect(get).toHaveBeenCalledExactlyOnceWith(room!.roomId, StateEvent.PoniesRoomEmotes, '');
    if (outcome === 'revoked') act(() => room!.updateMyMembership('leave'));
    await act(async () => {
      if (outcome === 'read error') checked.fail(new Error('Offline'));
      else
        checked.finish(outcome === 'replacement' ? { pack: { display_name: 'Replacement' } } : {});
    });
    expect(send).toHaveBeenCalledOnce();
    if (outcome === 'deleted') {
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Delete Animals' })).toBeTruthy();
    } else {
      expect(screen.getByRole('alert').textContent).toContain('Failed to remove packs');
      expect(screen.getByRole('button', { name: 'Undo' }).matches(':disabled')).toBe(false);
    }
  }
);

it('retries only failed selections before delete sync and after a same-key replacement', async () => {
  const { client, room, send, showRoomPacks, sync } = openPack('room', added, '');
  const second = { ...base, pack: { display_name: 'Second' } };
  const third = { ...base, pack: { display_name: 'Third' } };
  const replacement = { ...base, pack: { display_name: 'Replacement' } };
  act(() => {
    sync(second, '$second', '2');
    sync(third, '$third', '3');
  });
  const get = vi.mocked(client.getStateEvent);
  const read = get.getMockImplementation()!;
  get.mockImplementation(async (roomId, type, key) => {
    if (key === '3') throw new Error('Offline');
    return key === '' ? replacement : read(roomId, type, key);
  });
  showRoomPacks();
  ['Animals', 'Second', 'Third'].forEach((name) => click(`Delete ${name}`));
  await act(async () => click('Delete'));
  expect(send).toHaveBeenCalledExactlyOnceWith(room!.roomId, StateEvent.PoniesRoomEmotes, {}, '2');
  act(() => sync(replacement, '$replacement'));
  expect(screen.getByRole('button', { name: 'Delete Replacement' })).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('Failed to remove packs');
  get
    .mockClear()
    .mockImplementation(async (roomId, type, key) => (key === '2' ? {} : read(roomId, type, key)));
  await act(async () => click('Delete'));
  expect(get).toHaveBeenCalledExactlyOnceWith(room!.roomId, StateEvent.PoniesRoomEmotes, '3');
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith(room!.roomId, StateEvent.PoniesRoomEmotes, {}, '3');
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('locks confirmed Undo through validation and settlement but keeps other marks editable', async () => {
  const { client, send, showRoomPacks, sync } = openPack('room', added, '');
  const second = { ...base, pack: { display_name: 'Second' } };
  act(() => {
    sync(second, '$second', '2');
    sync({ ...base, pack: { display_name: 'Third' } }, '$third', '3');
  });
  const checked = deferred<PackContent>();
  const ack = deferred<{ event_id: string }>();
  vi.mocked(client.getStateEvent).mockImplementation(async (_room, _type, key) =>
    key === '2' ? checked.promise : added
  );
  send.mockImplementation(async (_room, _type, _content, key) => {
    if (key === '2') return ack.promise;
    throw new Error('Offline');
  });
  showRoomPacks();
  click('Delete Animals');
  click('Delete Second');
  await act(async () => click('Delete'));
  expect(send).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: 'Delete' }).matches(':disabled')).toBe(true);
  const undo = () => screen.getAllByRole('button', { name: 'Undo' });
  expect(undo()).toHaveLength(2);
  undo().forEach((button) => {
    expect(button.matches(':disabled')).toBe(true);
    fireEvent.click(button);
  });
  click('Delete Third');
  fireEvent.click(undo().find((button) => !button.matches(':disabled'))!);
  click('Delete Third');
  await act(async () => checked.finish(second));
  expect(send).toHaveBeenCalledTimes(2);
  expect(undo().filter((button) => button.matches(':disabled'))).toHaveLength(2);
  await act(async () => ack.finish({ event_id: '$deleted' }));
  expect(screen.getByRole('button', { name: 'Delete Second' })).toBeTruthy();
  expect(undo()).toHaveLength(2);
  expect(undo().every((button) => !button.matches(':disabled'))).toBe(true);
  expect(screen.getByRole('button', { name: 'Delete' }).matches(':disabled')).toBe(false);
  expect(screen.getByRole('alert').textContent).toContain('Failed to remove packs');
});

it.each(['Cancel', 'Undo', 'replacement'])(
  'drops a failed delete error with its selection (%s)',
  async (action) => {
    const { client, showRoomPacks, sync } = openPack('room', added, '');
    const get = vi.mocked(client.getStateEvent);
    get.mockRejectedValueOnce(new Error('Offline'));
    showRoomPacks();
    click('Delete Animals');
    await act(async () => click('Delete'));
    expect(screen.getByRole('alert').textContent).toContain('Failed to remove packs');
    const retry = deferred<PackContent>();
    get.mockReturnValueOnce(retry.promise);
    await act(async () => click('Delete'));
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => retry.fail(new Error('Still offline')));
    expect(screen.getByRole('alert').textContent).toContain('Failed to remove packs');
    if (action === 'replacement') act(() => sync(added, '$replacement'));
    else click(action);
    click('Delete Animals');
    expect(screen.queryByRole('alert')).toBeNull();
  }
);

it('recognizes an identical-content replacement while Delete validation is held', async () => {
  const { client, send, showRoomPacks, sync } = openPack('room', added, '');
  const checked = deferred<PackContent>();
  vi.mocked(client.getStateEvent).mockReturnValueOnce(checked.promise);
  showRoomPacks();
  click('Delete Animals');
  await act(async () => click('Delete'));
  act(() => sync(added, '$replacement'));
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  click('Delete Animals');
  expect(screen.getByRole('button', { name: 'Delete' }).matches(':disabled')).toBe(true);
  click('Undo');
  await act(async () => checked.finish(added));
  expect(send).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Delete Animals' })).toBeTruthy();
});

it('does not mark room packs without a known event version', () => {
  const { showRoomPacks, sync } = openPack('room', undefined, '');
  act(() => {
    sync(added, '');
    sync({ ...base, pack: { display_name: 'Second' } }, '', '2');
  });
  showRoomPacks();
  expect(screen.getAllByRole('button', { name: 'View' })).toHaveLength(2);
  expect(screen.queryByRole('button', { name: /^Delete / })).toBeNull();
});

it('does not offer a no-op Reset when only an accepted write is waiting', async () => {
  openPack('room', added);
  editBody('First label');
  await apply();
  expect(screen.getByText('First label')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('Waiting for sync');
  expect(screen.queryByRole('button', { name: 'Reset' })).toBeNull();
});

it('observes room deletion and replacement after Back during an Apply PUT', async () => {
  const { showRoomPacks, read, send, sync } = openPack('room', base);
  showRoomPacks();
  click('View');
  const response = deferred<{ event_id: string }>();
  send.mockReturnValueOnce(response.promise);
  editBody('Accepted label');
  await apply();
  expect(send).toHaveBeenCalledOnce();
  click('Back');

  const replacement = { ...base, pack: { display_name: 'Replacement' } };
  act(() => {
    sync({}, '$deleted');
    sync(replacement, '$replacement');
  });
  read.mockRejectedValueOnce(new Error('Confirmation offline'));
  await act(async () => response.finish({ event_id: '$accepted' }));
  click('View');
  expect(screen.queryByRole('button', { name: 'Select' })).toBeNull();
  await act(async () => click('Retry'));
  expect(screen.getByText('Replacement')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Select' }).matches(':disabled')).toBe(false);
  expect(send).toHaveBeenCalledOnce();
});

it('keeps a contradicted room Apply preview read-only until its replacement is confirmed', async () => {
  const { client, read, sync, send } = openPack('room', base);
  editBody('Accepted label');
  await apply();
  expect(send).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: 'Select' }).matches(':disabled')).toBe(false);

  const deleted = deferred<PackContent>();
  read.mockReturnValueOnce(deleted.promise);
  act(() => sync({}, '$deleted'));
  const select = vi.spyOn(dom, 'selectFile').mockResolvedValueOnce([birdFile()]);
  const media = mockMedia(client);
  const afterDelete = screen.queryByRole('button', { name: 'Select' });
  if (afterDelete) await act(async () => fireEvent.click(afterDelete));
  await act(async () => deleted.fail(new Error('Confirmation offline')));

  const replacement = { ...base, pack: { display_name: 'Replacement' } };
  const checked = deferred<PackContent>();
  read.mockReturnValueOnce(checked.promise);
  act(() => sync(replacement, '$replacement'));
  const whileUnconfirmed = screen.queryByRole('button', { name: 'Select' });
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  await act(async () => checked.finish(replacement));
  await act(async () => media.finish({ content_uri: bird.url }));
  if (screen.queryByRole('button', { name: 'Apply Changes' })) await apply();

  expect(send).toHaveBeenCalledOnce();
  expect(select).not.toHaveBeenCalled();
  expect(afterDelete).toBeNull();
  expect(whileUnconfirmed).toBeNull();
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  expect(screen.getByText('Replacement')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Select' }).matches(':disabled')).toBe(false);
});

it.each(['room', 'personal'])(
  'clears %s sync status after a failed confirmation Retry',
  async (kind) => {
    const { read, sync, write, expectWrite } = openPack(kind, added);
    const accepted = {
      ...added,
      images: { ...added.images, cat: { ...cat, body: 'First label' } },
    };
    editBody('First label');
    await apply();
    expectWrite(accepted);
    read.mockRejectedValueOnce(new Error('Offline'));
    await act(async () => click('Retry'));
    expect(read).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Retry' }).matches(':disabled')).toBe(false);
    const retryStatus = screen.getByRole('alert').textContent;
    await act(async () => sync(accepted, '$saved'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(retryStatus).toContain('Waiting for sync');
    expect(write).toHaveBeenCalledOnce();
  }
);

it.each([
  ['room', 'PUT'],
  ['personal', 'PUT'],
  ['room', 'GET'],
  ['personal', 'GET'],
] as const)(
  'keeps a %s Apply %s error through sync Retry for an earlier write',
  async (kind, failure) => {
    const { read, send, sync, write, expectWrite } = openPack(kind, added);
    const first = { ...added, images: { ...added.images, cat: { ...cat, body: 'First label' } } };
    const draft = { ...first, images: { ...first.images, dog: { ...dog, body: 'Draft label' } } };
    editBody('First label');
    await apply();
    expectWrite(first);
    if (failure === 'GET') read.mockRejectedValueOnce(new Error('Validation failed'));
    else {
      read.mockResolvedValueOnce(first);
      write.mockRejectedValueOnce(new Error('Write failed'));
    }
    editBody('Draft label', 'dog');
    await apply();
    const attempts = failure === 'GET' ? 1 : 2;
    expect(write).toHaveBeenCalledTimes(attempts);
    expect(screen.getByRole('alert').textContent).toContain('Failed to apply changes');

    const check = deferred<PackContent>();
    read.mockReturnValueOnce(check.promise);
    await act(async () => click('Retry'));
    expect(read).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('button', { name: 'Apply Changes' }).matches(':disabled')).toBe(true);
    await act(async () => check.fail(new Error('Confirmation failed')));
    const retryError = screen.queryByRole('alert')?.textContent;
    await act(async () => sync(first, '$saved'));
    expect(screen.getByText('Draft label')).toBeTruthy();
    expect(write).toHaveBeenCalledTimes(attempts);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.queryByRole('alert')?.textContent).toContain('Failed to apply changes');
    expect(retryError).toContain('Failed to apply changes');

    send.mockResolvedValueOnce({ event_id: '$second' });
    await apply();
    expect(write).toHaveBeenCalledTimes(attempts + 1);
    expectWrite(draft);
    await act(async () => sync(draft, '$second'));
    expect(screen.queryByRole('alert')).toBeNull();
  }
);

it.each(['Remove', 'Reset'])('honors avatar %s while an upload is pending', async (action) => {
  const original = { ...base, pack: { ...base.pack, avatar_url: 'mxc://example.org/original' } };
  const { client, expectWrite } = openPack('personal', original);
  const next = deferred<{ content_uri: string }>();
  vi.spyOn(dom, 'selectFile').mockResolvedValue(birdFile());
  vi.spyOn(client, 'uploadContent')
    .mockResolvedValueOnce({ content_uri: 'mxc://example.org/first' })
    .mockReturnValueOnce(next.promise);
  click('Edit');
  await act(async () => click('Upload'));
  await act(async () => click('Upload'));
  click(action);
  await act(async () => next.finish({ content_uri: bird.url }));
  click('Save');
  await apply();
  expectWrite({ ...original, pack: action === 'Reset' ? original.pack : base.pack });
});

it('clears an exact room echo while closed before showing the next update', async () => {
  const { close, reopen, sync } = openPack('room', added);
  const accepted = { ...added, images: { ...added.images, cat: { ...cat, body: 'First label' } } };
  editBody('First label');
  await apply();
  close();
  act(() => sync(accepted, '$saved'));
  act(() => sync({ ...accepted, pack: { display_name: 'Newest name' } }));
  reopen();
  expect(screen.getByText('Newest name')).toBeTruthy();
  expect(screen.getByText('First label')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['room', 'personal'])(
  'keeps a %s draft when a fresh read differs from sync',
  async (kind) => {
    const { read, sync, write, expectWrite } = openPack(kind, added);
    const first = {
      ...added,
      images: { ...added.images, cat: { ...cat, body: 'Accepted label' } },
    };
    const remote = { ...first, pack: { display_name: 'Newer name' } };
    editBody('Accepted label');
    await apply();
    read.mockResolvedValueOnce(remote).mockResolvedValueOnce(remote);
    await act(async () => sync({ ...added, pack: { display_name: 'Queued name' } }));
    editBody('Later draft', 'dog');
    await apply();
    expect(write).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Later draft')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Reset');
    act(() => sync(remote));
    click('Reset');
    expect(screen.getByText('Newer name')).toBeTruthy();
    expect(screen.getByText('Accepted label')).toBeTruthy();
    editBody('After confirmation', 'dog');
    await apply();
    expect(write).toHaveBeenCalledTimes(2);
    expectWrite({
      ...remote,
      images: { ...remote.images, dog: { ...dog, body: 'After confirmation' } },
    });
    if (kind === 'personal')
      expect(read).toHaveBeenLastCalledWith(
        Method.Get,
        '/user/%40viewer%3Aexample.org/account_data/im.ponies.user_emotes'
      );
  }
);

it('confirms coalesced personal sync without an exact echo or a draft', async () => {
  const { client, sync, write, expectWrite } = openPack('personal', added);
  editBody('First label');
  await apply();
  const combined = {
    pack: { display_name: 'Combined name' },
    images: { ...added.images, cat: { ...cat, body: 'First label' } },
  };
  vi.mocked(client.http.authedRequest).mockRejectedValueOnce(new Error('Offline'));
  await act(async () => sync(combined));
  expect(screen.queryByText('Combined name')).toBeNull();
  await act(async () => click('Retry'));
  expect(screen.getByText('Combined name')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  editBody('Next label', 'dog');
  await apply();
  expect(write).toHaveBeenCalledTimes(2);
  expectWrite({ ...combined, images: { ...combined.images, dog: { ...dog, body: 'Next label' } } });
});

it.each([
  ['room', 'Room Packs'],
  ['room', 'Chats'],
  ['personal', 'Chats'],
] as const)('finishes the %s Apply after Back during validation from %s', async (kind, host) => {
  const { read, showChats, showRoomPacks, write, expectWrite } = openPack(kind, added);
  const checked = deferred<PackContent>();
  read.mockReturnValueOnce(checked.promise);
  if (host === 'Chats') showChats();
  else showRoomPacks();
  viewLastPack();
  editBody('First label');
  await apply();
  expect(read).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
  click('Back');
  viewLastPack();
  editBody('Later label', 'dog');
  await apply();
  expect(write).not.toHaveBeenCalled();
  await act(async () => checked.finish(added));
  expect(write).toHaveBeenCalledOnce();
  expectWrite({ ...added, images: { ...added.images, cat: { ...cat, body: 'First label' } } });
  expect(screen.getByText('Later label')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('Reset');
  click('Reset');
  expect(screen.getByText('First label')).toBeTruthy();
  expect(screen.queryByText('Later label')).toBeNull();
});

it.each([
  ['room', 'Apply Changes'],
  ['room', 'Retry'],
  ['personal', 'Apply Changes'],
  ['personal', 'Retry'],
])('confirms %s sync when %s follows a failed automatic read', async (kind, action) => {
  const { read, sync, write } = openPack(kind, added);
  editBody('First label');
  await apply();
  const newer = {
    ...added,
    pack: { display_name: 'Combined name' },
    images: { ...added.images, cat: { ...cat, body: 'First label' } },
  };
  read.mockRejectedValueOnce(new Error('Offline'));
  await act(async () => sync(newer));
  expect(screen.queryByText('Combined name')).toBeNull();
  editBody('Later label', 'dog');
  await act(async () => click(action));
  expect(write).toHaveBeenCalledOnce();
  expect(screen.getByText('Later label')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('Reset');
  click('Reset');
  expect(screen.getByText('Combined name')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['room', 'personal'])(
  'refuses a %s Apply superseded by confirmation during its read',
  async (kind) => {
    const { read, sync, write } = openPack(kind, added);
    editBody('Accepted label');
    await apply();
    const accepted = {
      ...added,
      images: { ...added.images, cat: { ...cat, body: 'Accepted label' } },
    };
    const newer = { ...accepted, pack: { display_name: 'Combined name' } };
    const confirmation = deferred<PackContent>();
    const validation = deferred<PackContent>();
    read.mockReturnValueOnce(confirmation.promise).mockReturnValueOnce(validation.promise);
    await act(async () => sync(newer));
    editBody('Later label', 'dog');
    await apply();
    await act(async () => confirmation.finish(newer));
    await act(async () => validation.finish(accepted));
    expect(write).toHaveBeenCalledOnce();
    expect(screen.getByText('Later label')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Reset');
    click('Reset');
    expect(screen.getByText('Combined name')).toBeTruthy();
  }
);

it('keeps settings read-only until the room create event is available', () => {
  openPack('room', added, 'party', false);
  expect(screen.queryByRole('button', { name: 'Select' })).toBeNull();
});

it.each(['deactivate', 'sync', 'permission', 'membership'])(
  'rechecks after validation if %s occurs',
  async (outcome) => {
    const { client, close, reopen, room, sync, send } = openPack('room', added);
    const checked = deferred<PackContent>();
    vi.mocked(client.getStateEvent).mockReturnValueOnce(checked.promise);
    editBody('Unsent label');
    await apply();
    close();
    if (outcome === 'sync') {
      act(() => sync({ ...added, pack: { display_name: 'Remote name' } }));
    } else if (outcome === 'permission') {
      act(() => room!.currentState.setStateEvents([powerLevels(room!.roomId, 0)]));
    } else if (outcome === 'membership') room!.updateMyMembership('leave');
    else act(() => markClientDeactivated(client));
    reopen();
    await act(async () => checked.finish(added));
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByText('Original label')).toBeTruthy();
  }
);

it('ignores a late accepted write after client deactivation', async () => {
  const { client, close, reopen, send } = openPack('room', added);
  const response = deferred<{ event_id: string }>();
  send.mockReturnValueOnce(response.promise);
  editBody('First label');
  await apply();
  close();
  act(() => markClientDeactivated(client));
  await act(async () => response.finish({ event_id: '$first' }));
  reopen();
  expect(screen.getByText('Original label')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Edit :cat:' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Select' })).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
});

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

it.each(['addition', 'open form', 'saved draft', 'validation'])(
  'binds room metadata edits to the pack lifetime (%s)',
  async (phase) => {
    const original = { images: { cat } };
    const { client, sync, read, write, expectWrite } = openPack('room', original);
    click('Edit');
    const form = formField('Name', 'Name for original');
    const beforeSave = phase === 'open form' || phase === 'addition';
    if (!beforeSave) fireEvent.click(form.getByRole('button', { name: 'Save' }));
    const checked = deferred<PackContent>();
    if (phase === 'validation') {
      read.mockReturnValueOnce(checked.promise);
      await apply();
      expect(write).not.toHaveBeenCalled();
    }
    const replacement = phase === 'open form' ? { images: { dog } } : original;
    act(() => {
      if (phase === 'addition') sync({ images: { cat, dog } });
      else {
        sync({}, '$tombstone');
        sync(replacement, '$replacement');
      }
    });
    if (phase === 'validation') await act(async () => checked.finish(original));
    if (phase === 'open form') {
      expect(screen.queryByRole('button', { name: 'Select' })).toBeNull();
      expect(form.getByRole('button', { name: 'Save' }).matches(':disabled')).toBe(true);
    }
    if (beforeSave) fireEvent.click(form.getByRole('button', { name: 'Save' }));
    if (screen.queryByRole('button', { name: 'Apply Changes' })) await apply();

    if (phase === 'addition') {
      expect(write).toHaveBeenCalledOnce();
      expectWrite({ pack: { display_name: 'Name for original' }, images: { cat, dog } });
    } else {
      expect(write).not.toHaveBeenCalled();
      expect(screen.getByRole('alert').textContent).toMatch(/Pack changed/);
      click(phase === 'open form' ? 'Cancel' : 'Reset');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByText('Name for original')).toBeNull();
      if (phase === 'open form') {
        const finish = await beginUpload(client);
        await finish();
        await apply();
        expect(write).toHaveBeenCalledOnce();
        expectWrite({ images: { dog, bird } });
      }
    }
  }
);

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
  if (form) click('Edit');
  act(() => sync({}));
  await finish();
  await expectBlocked(write, 'Reset');
  expect(screen.getByText(':bird:')).toBeTruthy();
  click('Reset');
  expect(screen.queryByText(':bird:')).toBeNull();
  expect(screen.queryByText(':cat:')).toBeNull();
});

it.each(['picker', 'media'])(
  'keeps a room upload stale after delete and recreate during %s',
  async (stage) => {
    const { client, sync, write } = openPack('room', base);
    const picker = deferred<File[]>();
    vi.spyOn(dom, 'selectFile').mockReturnValueOnce(picker.promise);
    const media = mockMedia(client);
    await act(async () => click('Select'));
    if (stage === 'media') await act(async () => picker.finish([birdFile()]));
    expect(client.uploadContent).toHaveBeenCalledTimes(stage === 'media' ? 1 : 0);
    act(() => {
      sync({});
      sync({ ...base, images: { ...base.images } });
    });
    if (stage === 'picker') await act(async () => picker.finish([birdFile()]));
    await act(async () => media.finish({ content_uri: bird.url }));
    expect(screen.getByText(':bird:')).toBeTruthy();
    await expectBlocked(write, 'Reset');
    click('Reset');
    expect(screen.queryByText(':bird:')).toBeNull();
    expect(screen.getByText(':cat:')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  }
);

it.each(['picker', 'media'])('reserves the edit lifetime during a stale %s', async (phase) => {
  const { client, sync, write, expectWrite } = openPack('room', base);
  const picker = deferred<File[]>();
  vi.spyOn(dom, 'selectFile').mockReturnValueOnce(picker.promise);
  const media = mockMedia(client);
  await act(async () => click('Select'));
  if (phase === 'media') await act(async () => picker.finish([birdFile()]));
  const replacement = { images: { dog } };
  act(() => {
    sync({}, '$deleted');
    sync(replacement, '$replacement');
  });
  expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  expect(screen.getByRole('alert').textContent).toMatch(/Pack changed.*Reset/);
  click('Reset');
  click('Edit');
  fireEvent.click(formField('Name', 'Replacement name').getByRole('button', { name: 'Save' }));
  await act(async () => {
    if (phase === 'picker') picker.finish([birdFile()]);
    media.finish({ content_uri: bird.url });
  });
  expect(client.uploadContent).toHaveBeenCalledTimes(phase === 'picker' ? 0 : 1);
  expect(screen.queryByText(':bird:')).toBeNull();
  await apply();
  expect(write).toHaveBeenCalledOnce();
  expectWrite({ ...replacement, pack: { display_name: 'Replacement name' } });
});

it.each(['personal', 'room'])('can upload the first image in an empty %s pack', async (kind) => {
  const empty = kind === 'room' ? { pack: { display_name: 'Empty' }, images: {} } : {};
  const { client, expectWrite } = openPack(kind, empty);
  const finish = await beginUpload(client);
  await finish();
  await apply();
  expectWrite({ ...empty, images: { bird } });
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

it('releases the avatar token and reports a failed upload without losing the name form', async () => {
  const { client } = openPack('personal', base);
  vi.spyOn(dom, 'selectFile').mockResolvedValue(birdFile());
  vi.spyOn(client, 'uploadContent').mockRejectedValue(new Error('upload rejected'));
  click('Edit');
  formField('Name', 'Draft name');
  await act(async () => click('Upload'));
  expect(screen.getByRole('alert').textContent).toBe("Couldn't upload the images. Try again.");
  expect(screen.getByLabelText('Name')).toHaveProperty('value', 'Draft name');
  expect(screen.getByRole('button', { name: 'Upload' }).matches(':disabled')).toBe(false);
  click('Cancel');
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['Upload', 'Select'])(
  'shows a %s failure beside a conflicting metadata form',
  async (action) => {
    const { client, sync } = openPack('personal', base);
    vi.spyOn(dom, 'selectFile').mockResolvedValue(action === 'Select' ? [birdFile()] : birdFile());
    const media = mockMedia(client);
    click('Edit');
    formField('Name', 'Draft name');
    const rename = () => sync({ ...base, pack: { display_name: 'Remote name' } });
    if (action === 'Select') act(rename);
    await act(async () => click(action));
    if (action === 'Upload') act(rename);
    expect(client.uploadContent).toHaveBeenCalledOnce();
    await act(async () => media.fail(new Error('upload rejected')));
    expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toEqual([
      expect.stringContaining('Cancel this edit'),
      "Couldn't upload the images. Try again.",
    ]);
    expect(screen.getByLabelText('Name')).toHaveProperty('value', 'Draft name');
    click('Cancel');
    if (action === 'Select')
      expect(screen.getByRole('alert').textContent).toBe("Couldn't upload the images. Try again.");
    else expect(screen.queryByRole('alert')).toBeNull();
  }
);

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
    room.currentState.setStateEvents([powerLevels(room.roomId, 0)]);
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
