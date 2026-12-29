import { describe, expect, it, vi } from 'vitest';
import type { MatrixClient } from 'matrix-js-sdk';
import { fakeStateRoom } from '../../test-utils/fakeStateRoom';
import { moveSpaceLinks } from './moveSpaceLinks';

type Content = Record<string, unknown>;

type FakeRoom = ReturnType<typeof fakeStateRoom>;

/** A restricted room's allow condition for the members of `roomId`. */
const member = (roomId: string) => ({ type: 'm.room_membership', room_id: roomId });

const fakeClient = (
  rooms: Record<string, FakeRoom>,
  send: (
    roomId: string,
    type: string,
    content: Content,
    stateKey: string
  ) => Promise<unknown> = () => Promise.resolve({})
) => {
  const sendStateEvent = vi.fn(send);
  const client = {
    getDomain: () => 'home.example',
    getRoom: (id: string) => rooms[id] ?? null,
    sendStateEvent,
  } as unknown as MatrixClient;
  return { client, sendStateEvent };
};

describe('moveSpaceLinks', () => {
  it('moves the space child to the new room and copies the parent links', async () => {
    const { client, sendStateEvent } = fakeClient({
      '!space': fakeStateRoom({ 'm.space.child': { '!old': { via: ['s'], suggested: true } } }),
      '!old': fakeStateRoom({ 'm.space.parent': { '!space': { via: ['s'], canonical: true } } }),
    });

    await expect(moveSpaceLinks(client, '!old', '!new', ['!space'])).resolves.toEqual([]);

    expect(sendStateEvent.mock.calls).toEqual(
      expect.arrayContaining([
        ['!space', 'm.space.child', { via: ['s'], suggested: true }, '!new'],
        ['!space', 'm.space.child', {}, '!old'],
        ['!new', 'm.space.parent', { via: ['s'], canonical: true }, '!space'],
      ])
    );
    expect(sendStateEvent).toHaveBeenCalledTimes(3);
  });

  it('keeps a Space link when the replacement add fails without blocking other Spaces', async () => {
    const link = { via: ['s', 't'], order: 'a', suggested: true, 'org.example.extra': { x: 1 } };
    let rejectAdd: (error: Error) => void = () => undefined;
    const add = new Promise<never>((_, reject) => {
      rejectAdd = reject;
    });
    const { client, sendStateEvent } = fakeClient(
      {
        '!a': fakeStateRoom({ 'm.space.child': { '!old': link } }),
        '!b': fakeStateRoom({ 'm.space.child': { '!old': link } }),
        '!empty': fakeStateRoom({ 'm.space.child': { '!old': {} } }),
      },
      (roomId, _type, _content, key) =>
        roomId === '!a' && key === '!new' ? add : Promise.resolve({})
    );

    const moved = moveSpaceLinks(client, '!old', '!new', ['!a', '!b', '!empty']);
    await vi.waitFor(() =>
      expect(sendStateEvent).toHaveBeenCalledWith('!b', 'm.space.child', {}, '!old')
    );
    rejectAdd(new Error('Bad Gateway'));
    await expect(moved).resolves.toEqual([]);
    expect(sendStateEvent.mock.calls).toEqual([
      ['!a', 'm.space.child', link, '!new'],
      ['!b', 'm.space.child', link, '!new'],
      ['!b', 'm.space.child', {}, '!old'],
    ]);
  });

  it('keeps the replacement when only the old link clear fails', async () => {
    const link = { via: ['s'] };
    const { client, sendStateEvent } = fakeClient(
      { '!space': fakeStateRoom({ 'm.space.child': { '!old': link } }) },
      (_roomId, _type, _content, key) =>
        key === '!old' ? Promise.reject(new Error('M_FORBIDDEN')) : Promise.resolve({})
    );

    await expect(moveSpaceLinks(client, '!old', '!new', ['!space'])).resolves.toEqual([]);
    expect(sendStateEvent.mock.calls).toEqual([
      ['!space', 'm.space.child', link, '!new'],
      ['!space', 'm.space.child', {}, '!old'],
    ]);
  });

  // The new parent link names this account's server, the one surely in the new room.
  it("lists the old room's children in the new room, and moves sub-rooms' parent to it", async () => {
    const { client, sendStateEvent } = fakeClient({
      '!old': fakeStateRoom({
        'm.space.child': {
          '!sub': { via: ['s'], order: 'a' },
          '!plain': { via: ['s'] },
          '!removed': {},
        },
      }),
      '!sub': fakeStateRoom({ 'm.space.parent': { '!old': { via: ['s'], canonical: true } } }),
      '!plain': fakeStateRoom({}),
    });

    await expect(moveSpaceLinks(client, '!old', '!new', [])).resolves.toEqual([]);

    expect(sendStateEvent.mock.calls).toEqual(
      expect.arrayContaining([
        ['!new', 'm.space.child', { via: ['s'], order: 'a' }, '!sub'],
        ['!new', 'm.space.child', { via: ['s'] }, '!plain'],
      ])
    );
    // The old link goes only once the new one is in place.
    expect(sendStateEvent.mock.calls.filter(([roomId]) => roomId === '!sub')).toEqual([
      ['!sub', 'm.space.parent', { via: ['home.example'], canonical: true }, '!new'],
      ['!sub', 'm.space.parent', {}, '!old'],
    ]);
    // A room that did not name the old room gets no parent, and a removed child stays removed.
    expect(sendStateEvent).toHaveBeenCalledTimes(4);
  });

  it("admits the new room's members to a restricted sub-room, besides the old room's", async () => {
    const parent = { '!old': { via: ['s'], canonical: true } };
    const { client, sendStateEvent } = fakeClient({
      '!old': fakeStateRoom({
        'm.space.child': {
          '!sub': { via: ['s'] },
          '!knock': { via: ['s'] },
          '!elsewhere': { via: ['s'] },
          '!invite': { via: ['s'] },
        },
      }),
      '!sub': fakeStateRoom({
        'm.space.parent': parent,
        'm.room.join_rules': { '': { join_rule: 'restricted', allow: [member('!old')] } },
      }),
      '!knock': fakeStateRoom({
        'm.space.parent': parent,
        'm.room.join_rules': {
          '': { join_rule: 'knock_restricted', allow: [member('!team'), member('!old')] },
        },
      }),
      '!elsewhere': fakeStateRoom({
        'm.space.parent': parent,
        'm.room.join_rules': {
          '': {
            join_rule: 'restricted',
            allow: [member('!team'), { type: 'org.example.other', room_id: '!old' }],
          },
        },
      }),
      '!invite': fakeStateRoom({
        'm.space.parent': parent,
        'm.room.join_rules': { '': { join_rule: 'invite', allow: [member('!old')] } },
      }),
    });

    await expect(moveSpaceLinks(client, '!old', '!new', [])).resolves.toEqual([]);

    // Before it names the new parent.
    expect(sendStateEvent.mock.calls.filter(([roomId]) => roomId === '!sub')).toEqual([
      [
        '!sub',
        'm.room.join_rules',
        { join_rule: 'restricted', allow: [member('!old'), member('!new')] },
        '',
      ],
      ['!sub', 'm.space.parent', { via: ['home.example'], canonical: true }, '!new'],
      ['!sub', 'm.space.parent', {}, '!old'],
    ]);
    expect(sendStateEvent).toHaveBeenCalledWith(
      '!knock',
      'm.room.join_rules',
      { join_rule: 'knock_restricted', allow: [member('!team'), member('!old'), member('!new')] },
      ''
    );
    // A room that does not admit the old room's members, or admits no one by membership, keeps
    // its rule.
    expect(
      sendStateEvent.mock.calls.filter(([, type]) => type === 'm.room.join_rules')
    ).toHaveLength(2);
  });

  it('reports a sub-room that refused to admit the new room, which keeps only its old parent', async () => {
    const { client, sendStateEvent } = fakeClient(
      {
        '!old': fakeStateRoom({ 'm.space.child': { '!sub': { via: ['s'] } } }),
        '!sub': fakeStateRoom({
          'm.space.parent': { '!old': { via: ['s'], canonical: true } },
          'm.room.join_rules': { '': { join_rule: 'restricted', allow: [member('!old')] } },
        }),
      },
      (_roomId, type) =>
        type === 'm.room.join_rules'
          ? Promise.reject(new Error('M_FORBIDDEN'))
          : Promise.resolve({})
    );

    await expect(moveSpaceLinks(client, '!old', '!new', [])).resolves.toEqual(['!sub']);
    // Nor does it name the new room, as when it refuses the new parent.
    expect(sendStateEvent.mock.calls.filter(([roomId]) => roomId === '!sub')).toEqual([
      ['!sub', 'm.room.join_rules', expect.anything(), ''],
    ]);
  });

  it('reports the children it could not point at the new room', async () => {
    const { client, sendStateEvent } = fakeClient(
      {
        '!old': fakeStateRoom({
          'm.space.child': {
            '!theirs': { via: ['s'] },
            '!unjoined': { via: ['s'] },
            '!left': { via: ['s'] },
            '!mine': { via: ['s'] },
          },
        }),
        '!theirs': fakeStateRoom({ 'm.space.parent': { '!old': { via: ['s'], canonical: true } } }),
        '!left': fakeStateRoom(
          { 'm.space.parent': { '!old': { via: ['s'], canonical: true } } },
          'leave'
        ),
        '!mine': fakeStateRoom({ 'm.space.parent': { '!old': { via: ['s'], canonical: true } } }),
      },
      (roomId) =>
        roomId === '!theirs' ? Promise.reject(new Error('M_FORBIDDEN')) : Promise.resolve({})
    );

    const unmoved = await moveSpaceLinks(client, '!old', '!new', []);

    expect([...unmoved].sort()).toEqual(['!left', '!theirs', '!unjoined']);
    // Each child is still listed in the new room; only rooms this account is in are written to.
    expect(sendStateEvent.mock.calls.filter(([roomId]) => roomId === '!new')).toHaveLength(4);
    expect(sendStateEvent.mock.calls.map(([roomId]) => roomId)).not.toContain('!left');
    expect(sendStateEvent.mock.calls.map(([roomId]) => roomId)).not.toContain('!unjoined');
    // A room that refused the new parent keeps its old one.
    expect(sendStateEvent.mock.calls).not.toContainEqual(['!theirs', 'm.space.parent', {}, '!old']);
  });

  it("lists a Space's rooms in the new Space; their own links to it are best effort", async () => {
    const { client, sendStateEvent } = fakeClient(
      {
        '!old': fakeStateRoom(
          {
            'm.space.child': {
              '!room': { via: ['s'] },
              '!theirs': { via: ['s'] },
              '!unjoined': { via: ['s'] },
              '!locked': { via: ['s'] },
            },
          },
          'join',
          true
        ),
        '!room': fakeStateRoom({ 'm.space.parent': { '!old': { via: ['s'], canonical: true } } }),
        '!theirs': fakeStateRoom({ 'm.space.parent': { '!old': { via: ['s'] } } }),
        '!locked': fakeStateRoom({
          'm.space.parent': { '!old': { via: ['s'] } },
          'm.room.join_rules': { '': { join_rule: 'restricted', allow: [member('!old')] } },
        }),
      },
      (roomId, type) =>
        roomId === '!theirs' || type === 'm.room.join_rules'
          ? Promise.reject(new Error('M_FORBIDDEN'))
          : Promise.resolve({})
    );

    await expect(moveSpaceLinks(client, '!old', '!new', [])).resolves.toEqual([]);

    expect(sendStateEvent.mock.calls).toEqual(
      expect.arrayContaining([
        ['!new', 'm.space.child', { via: ['s'] }, '!room'],
        ['!new', 'm.space.child', { via: ['s'] }, '!theirs'],
        ['!new', 'm.space.child', { via: ['s'] }, '!unjoined'],
        ['!room', 'm.space.parent', { via: ['home.example'], canonical: true }, '!new'],
        ['!room', 'm.space.parent', {}, '!old'],
        ['!theirs', 'm.space.parent', { via: ['home.example'] }, '!new'],
        // A room that refuses to admit the new Space's members still moves its links.
        ['!locked', 'm.room.join_rules', expect.anything(), ''],
        ['!locked', 'm.space.parent', { via: ['home.example'] }, '!new'],
        ['!locked', 'm.space.parent', {}, '!old'],
      ])
    );
  });

  it('reports a child the new room could not list, which keeps its old parent', async () => {
    const { client, sendStateEvent } = fakeClient(
      {
        '!old': fakeStateRoom({ 'm.space.child': { '!sub': { via: ['s'] } } }),
        '!sub': fakeStateRoom({ 'm.space.parent': { '!old': { via: ['s'], canonical: true } } }),
      },
      (roomId) =>
        roomId === '!new' ? Promise.reject(new Error('M_LIMIT_EXCEEDED')) : Promise.resolve({})
    );

    await expect(moveSpaceLinks(client, '!old', '!new', [])).resolves.toEqual(['!sub']);
    // Nor does it name the new room, which does not list it.
    expect(sendStateEvent.mock.calls.map(([roomId]) => roomId)).not.toContain('!sub');
  });
});
