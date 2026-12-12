import type { MatrixClient } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { AccountDataEvent } from '../matrix/types/accountData';
import {
  getPinnedSidebarItems,
  getSidebarSpaceOrder,
  parseSidebarItems,
  pinSpaceToSidebar,
  sortSpacesByAge,
  unpinSpaceFromSidebar,
} from './sidebarSpaces';
import { getHomeSpaceSections, getOrderedSpaceEntries } from './spaceRoomSections';

const joined = (...ids: string[]) => {
  const set = new Set(ids);
  return (roomId: string) => set.has(roomId);
};

describe('parseSidebarItems', () => {
  it('keeps space IDs and folders and drops malformed entries', () => {
    expect(
      parseSidebarItems({
        sidebar: [
          '!a',
          7,
          { id: 'f1', name: 'Work', content: ['!b', 3, '!c'] },
          { name: 'no id', content: ['!d'] },
          null,
        ],
      })
    ).toEqual(['!a', { id: 'f1', name: 'Work', content: ['!b', '!c'] }]);
    expect(parseSidebarItems({ sidebar: 'nope' })).toEqual([]);
    expect(parseSidebarItems(undefined)).toEqual([]);
  });
});

describe('the rail shortcut projection', () => {
  it('shows only explicit joined pins, including in folders', () => {
    const folder = { id: 'f1', name: 'Work', content: ['!a'] };
    const isJoinedSpace = joined('!a', '!b', '!c');
    expect(getPinnedSidebarItems({ saved: [], isJoinedSpace })).toEqual([]);
    expect(getPinnedSidebarItems({ saved: ['!c', folder], isJoinedSpace })).toEqual([
      '!c',
      folder,
    ]);
    expect(getSidebarSpaceOrder(['!c', folder], ['!a', '!b', '!c'], isJoinedSpace)).toEqual([
      '!c',
      '!a',
      '!b',
    ]);
  });

  it('hides spaces the user left and folders left empty, and keeps pinned subspaces', () => {
    expect(
      getPinnedSidebarItems({
        saved: ['!left', { id: 'f', content: ['!left-too'] }, '!pinned-sub', '!a'],
        isJoinedSpace: joined('!a', '!pinned-sub'),
      })
    ).toEqual(['!pinned-sub', '!a']);
  });

  it('lists a space once even when the saved list repeats it', () => {
    expect(
      getPinnedSidebarItems({
        saved: ['!a', { id: 'f', content: ['!a', '!b'] }],
        isJoinedSpace: joined('!a', '!b'),
      })
    ).toEqual(['!a', { id: 'f', content: ['!b'] }]);
  });
});

describe('editing rail shortcuts', () => {
  it('unpins a root without changing Home membership or other saved folder entries', async () => {
    const folder = { id: 'work', name: 'Work', content: ['!a', '!b', '!left'] };
    let accountData: Record<string, unknown> = { sidebar: [folder, '!other'], unrelated: true };
    const setAccountData = vi.fn(async (_type: string, content: Record<string, unknown>) => {
      accountData = content;
      return {};
    });
    const mx = {
      getRoom: (roomId: string) => ({
        roomId,
        name: roomId,
        getLiveTimeline: () => ({
          getState: () => ({
            getStateEvents: () => ({
              getContent: () => (roomId === '!room' ? {} : { type: 'm.space' }),
            }),
          }),
        }),
      }),
      getAccountData: () => ({ getContent: () => accountData }),
      setAccountData,
    } as unknown as MatrixClient;
    const isJoinedSpace = joined('!a', '!b', '!other', '!sub', '!new');
    const topLevelSpaces = ['!a', '!b', '!other', '!new'];
    const joinedRooms = [...topLevelSpaces, '!sub', '!room'];
    const parents = new Map([
      ['!sub', new Set(['!a'])],
      ['!room', new Set(['!a', '!sub'])],
    ]);
    const order = () =>
      getSidebarSpaceOrder(parseSidebarItems(accountData), topLevelSpaces, isJoinedSpace);
    const home = () =>
      getHomeSpaceSections(
        mx,
        order(),
        joinedRooms,
        ['!room'],
        ['!room'],
        new Set(),
        parents,
        new Set()
      );
    const pins = () =>
      getPinnedSidebarItems({ saved: parseSidebarItems(accountData), isJoinedSpace });

    expect(pins()).toEqual([{ ...folder, content: ['!a', '!b'] }, '!other']);
    const before = home();
    await unpinSpaceFromSidebar(mx, '!a');
    expect(pins()).toEqual([{ ...folder, content: ['!b'] }, '!other']);
    expect(setAccountData).toHaveBeenLastCalledWith(AccountDataEvent.MindroomSpaces, {
      unrelated: true,
      sidebar: [{ ...folder, content: ['!b', '!left'] }, '!other'],
    });
    const after = home();
    expect(after.unspacedByName).toEqual(before.unspacedByName);
    expect(after.sections.find(({ spaceId }) => spaceId === '!sub')).toMatchObject({
      parentSpaceId: '!a',
      ownRoomsByName: ['!room'],
    });
    expect(
      getOrderedSpaceEntries(mx, order(), joinedRooms, parents).map(({ spaceId }) => spaceId)
    ).toEqual(['!b', '!other', '!a', '!sub', '!new']);

    await pinSpaceToSidebar(mx, '!a');
    await pinSpaceToSidebar(mx, '!a');
    expect(pins()).toEqual([{ ...folder, content: ['!b'] }, '!other', '!a']);
    expect(setAccountData).toHaveBeenCalledTimes(2);
  });
});

describe('sortSpacesByAge', () => {
  /** A client whose rooms were made at the given times; a room without a time has no create event. */
  const clientWith = (createdAt: Record<string, number | undefined>) =>
    ({
      getRoom: (roomId: string) => ({
        getLiveTimeline: () => ({
          getState: () => ({
            getStateEvents: () => {
              const ts = createdAt[roomId];
              return ts === undefined ? null : { getTs: () => ts };
            },
          }),
        }),
      }),
    }) as unknown as MatrixClient;

  it('puts the oldest space first, whatever order the client got them in', () => {
    // The server's first sync lists rooms by room ID.
    const client = clientWith({ '!a': 300, '!b': 100, '!c': 200 });
    expect(sortSpacesByAge(client, ['!a', '!b', '!c'])).toEqual(['!b', '!c', '!a']);
  });

  it('puts a space without a create event last, and ties in room ID order', () => {
    const client = clientWith({ '!x': undefined, '!b': 100, '!a': 100 });
    expect(sortSpacesByAge(client, ['!x', '!b', '!a'])).toEqual(['!a', '!b', '!x']);
  });
});
