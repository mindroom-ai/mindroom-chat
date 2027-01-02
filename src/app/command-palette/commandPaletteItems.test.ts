import type { TFunction } from 'i18next';
import { translateFromEn } from '../../test/utils/i18n';
import { describe, expect, it, vi } from 'vitest';
import { createClient, EventType, MatrixEvent, Room } from 'matrix-js-sdk';
import { installEventContentGuard } from '../matrix/protocol/untrustedContent';
import { makeSpaceThreadEntry } from '../threads/all/allThreads.test.shared';
import {
  buildCommandPaletteThreadItems,
  rankCommandPaletteThreads,
} from './commandPaletteThreadItems';
import { withRecentVisits } from './commandPaletteRecentVisits';
import {
  buildCommandPaletteDmRoomMap,
  COMMAND_PALETTE_USER_LIMIT,
  COMMAND_PALETTE_USER_ROOM_LIMIT,
  collectCommandPaletteUserCandidates,
  getCommandPaletteDmUserDetails,
} from './commandPaletteUserCandidates';

const makeRoom = (roomId: string, userIds: string[], space = false) =>
  ({
    roomId,
    isSpaceRoom: () => space,
    getJoinedMembers: vi.fn(() =>
      userIds.map((userId) => ({ userId, rawDisplayName: `Name ${userId}` }))
    ),
  }) as unknown as Room;

describe('collectCommandPaletteUserCandidates', () => {
  it('prioritizes the selected room and direct users while deduplicating self', () => {
    const selected = makeRoom('!selected:example.org', [
      '@me:example.org',
      '@direct:example.org',
      '@selected:example.org',
    ]);
    const other = makeRoom('!other:example.org', ['@other:example.org']);
    const rooms = new Map([
      [selected.roomId, selected],
      [other.roomId, other],
    ]);

    const result = collectCommandPaletteUserCandidates({
      directUsers: ['@direct:example.org'],
      getRoom: (roomId) => rooms.get(roomId),
      includeRelatedRooms: true,
      myUserId: '@me:example.org',
      orderedRoomIds: [other.roomId, selected.roomId],
      selectedRoomId: selected.roomId,
    });

    expect(result.candidates.map((candidate) => candidate.userId)).toEqual([
      '@direct:example.org',
      '@selected:example.org',
      '@other:example.org',
    ]);
    expect(result.currentRoomMemberIds).toEqual(
      new Set(['@me:example.org', '@direct:example.org', '@selected:example.org'])
    );
  });

  it('caps both room walks and the total candidate set', () => {
    const rooms = Array.from({ length: COMMAND_PALETTE_USER_ROOM_LIMIT + 5 }, (_, index) =>
      makeRoom(`!room-${index}:example.org`, [`@room-${index}:example.org`])
    );
    const largeRoom = makeRoom(
      '!large:example.org',
      Array.from(
        { length: COMMAND_PALETTE_USER_LIMIT + 20 },
        (_, index) => `@large-${index}:example.org`
      )
    );
    const roomMap = new Map([...rooms, largeRoom].map((room) => [room.roomId, room]));

    const roomCapped = collectCommandPaletteUserCandidates({
      directUsers: [],
      getRoom: (roomId) => roomMap.get(roomId),
      includeRelatedRooms: true,
      myUserId: '@me:example.org',
      orderedRoomIds: rooms.map((room) => room.roomId),
    });
    expect(roomCapped.candidates).toHaveLength(COMMAND_PALETTE_USER_ROOM_LIMIT);
    expect(rooms[COMMAND_PALETTE_USER_ROOM_LIMIT]!.getJoinedMembers).not.toHaveBeenCalled();

    const userCapped = collectCommandPaletteUserCandidates({
      directUsers: [],
      getRoom: (roomId) => roomMap.get(roomId),
      includeRelatedRooms: true,
      myUserId: '@me:example.org',
      orderedRoomIds: [largeRoom.roomId],
    });
    expect(userCapped.candidates).toHaveLength(COMMAND_PALETTE_USER_LIMIT);

    vi.mocked(largeRoom.getJoinedMembers).mockClear();
    const directUsers = Array.from(
      { length: COMMAND_PALETTE_USER_LIMIT + 20 },
      (_, index) => `@direct-${index}:example.org`
    );
    const pastCapAccess = vi.fn(() => `@past-cap:example.org`);
    Object.defineProperty(directUsers, COMMAND_PALETTE_USER_LIMIT, {
      configurable: true,
      get: pastCapAccess,
    });
    const directCapped = collectCommandPaletteUserCandidates({
      directUsers,
      getRoom: (roomId) => roomMap.get(roomId),
      includeRelatedRooms: true,
      myUserId: '@me:example.org',
      orderedRoomIds: [largeRoom.roomId],
    });
    expect(directCapped.candidates).toHaveLength(COMMAND_PALETTE_USER_LIMIT);
    expect(pastCapAccess).not.toHaveBeenCalled();
    expect(largeRoom.getJoinedMembers).not.toHaveBeenCalled();
  });

  it('does not let a full direct-user list starve selected-room members', () => {
    const selected = makeRoom('!selected:example.org', [
      '@me:example.org',
      '@selected-a:example.org',
      '@selected-b:example.org',
    ]);
    const directUsers = Array.from(
      { length: COMMAND_PALETTE_USER_LIMIT },
      (_, index) => `@direct-${index}:example.org`
    );

    const result = collectCommandPaletteUserCandidates({
      directUsers,
      getRoom: (roomId) => (roomId === selected.roomId ? selected : undefined),
      includeRelatedRooms: false,
      myUserId: '@me:example.org',
      orderedRoomIds: [],
      selectedRoomId: selected.roomId,
    });

    expect(result.candidates).toHaveLength(COMMAND_PALETTE_USER_LIMIT);
    expect(result.candidates.slice(0, 2).map(({ userId }) => userId)).toEqual([
      '@selected-a:example.org',
      '@selected-b:example.org',
    ]);
    expect(result.currentRoomMemberIds).toContain('@selected-a:example.org');
  });

  it('does not enumerate space membership', () => {
    const space = makeRoom('!space:example.org', ['@space-member:example.org'], true);

    const result = collectCommandPaletteUserCandidates({
      directUsers: [],
      getRoom: () => space,
      includeRelatedRooms: true,
      myUserId: '@me:example.org',
      orderedRoomIds: [space.roomId],
    });

    expect(result.candidates).toEqual([]);
    expect(space.getJoinedMembers).not.toHaveBeenCalled();
  });

  it('does not visit unrelated rooms for the empty default palette', () => {
    const selected = makeRoom('!selected:example.org', ['@selected:example.org']);
    const unrelated = makeRoom('!unrelated:example.org', ['@unrelated:example.org']);
    const rooms = new Map([
      [selected.roomId, selected],
      [unrelated.roomId, unrelated],
    ]);

    const result = collectCommandPaletteUserCandidates({
      directUsers: ['@direct:example.org'],
      getRoom: (roomId) => rooms.get(roomId),
      includeRelatedRooms: false,
      myUserId: '@me:example.org',
      orderedRoomIds: [unrelated.roomId, selected.roomId],
      selectedRoomId: selected.roomId,
    });

    expect(result.candidates.map((candidate) => candidate.userId)).toEqual([
      '@selected:example.org',
      '@direct:example.org',
    ]);
    expect(unrelated.getJoinedMembers).not.toHaveBeenCalled();
  });

  it('searches beyond the default room cap for an explicit query', () => {
    const rooms = Array.from({ length: COMMAND_PALETTE_USER_ROOM_LIMIT + 1 }, (_, index) =>
      makeRoom(`!room-${index}:example.org`, [`@user-${index}:example.org`])
    );
    const roomMap = new Map(rooms.map((room) => [room.roomId, room]));

    const result = collectCommandPaletteUserCandidates({
      directUsers: [],
      exhaustive: true,
      getRoom: (roomId) => roomMap.get(roomId),
      includeRelatedRooms: true,
      myUserId: '@me:example.org',
      orderedRoomIds: rooms.map((room) => room.roomId),
    });

    expect(result.candidates).toContainEqual(
      expect.objectContaining({ userId: `@user-${COMMAND_PALETTE_USER_ROOM_LIMIT}:example.org` })
    );
  });
});

describe('getCommandPaletteDmUserDetails', () => {
  it('uses a known direct-room member display name without scanning other rooms', () => {
    const userId = '@bob:example.org';
    const room = {
      name: 'Bob chat',
      getMember: vi.fn(() => ({ userId, rawDisplayName: 'Bobby' })),
    } as unknown as Room;

    expect(getCommandPaletteDmUserDetails(room, userId)).toEqual({
      roomName: 'Bob chat',
      displayName: 'Bobby',
    });
    expect(room.getMember).toHaveBeenCalledWith(userId);
  });

  it('leaves MXID-shaped names to the existing localpart fallback', () => {
    const userId = '@bob:example.org';
    const room = {
      name: 'Bob chat',
      getMember: vi.fn(() => ({ userId, rawDisplayName: userId })),
    } as unknown as Room;

    expect(getCommandPaletteDmUserDetails(room, userId).displayName).toBeUndefined();
    expect(getCommandPaletteDmUserDetails(undefined, userId)).toEqual({
      roomName: undefined,
      displayName: undefined,
    });
  });
});

describe('buildCommandPaletteDmRoomMap', () => {
  const makeDmRoom = (
    roomId: string,
    userId: string,
    encrypted = true,
    historicalUserIds: string[] = []
  ) => {
    const joinedMembers = [
      { userId: '@me:example.org', events: {} },
      { userId, events: {} },
    ];
    const members = [
      ...joinedMembers,
      ...historicalUserIds.map((historicalUserId) => ({ userId: historicalUserId, events: {} })),
    ];
    return {
      roomId,
      getMember: (candidateId: string) => members.find((member) => member.userId === candidateId),
      getMembers: () => members,
      getJoinedMemberCount: () => joinedMembers.length,
      getJoinedMembers: () => joinedMembers,
      hasEncryptionStateEvent: () => encrypted,
    } as unknown as Room;
  };

  it('recognizes encrypted two-member DMs even when m.direct is missing', () => {
    const fallbackRoom = makeDmRoom('!fallback:example.org', '@fallback:example.org');

    expect(
      buildCommandPaletteDmRoomMap({
        directRoomIds: [],
        getRoom: () => fallbackRoom,
        joinedRoomIds: [fallbackRoom.roomId],
        myUserId: '@me:example.org',
      }).get('@fallback:example.org')
    ).toBe(fallbackRoom.roomId);
  });

  it('does not infer an unencrypted room as a DM', () => {
    const room = makeDmRoom('!room:example.org', '@bob:example.org', false);

    expect(
      buildCommandPaletteDmRoomMap({
        directRoomIds: [],
        getRoom: () => room,
        joinedRoomIds: [room.roomId],
        myUserId: '@me:example.org',
      })
    ).toEqual(new Map());
  });

  it('ignores departed members when inferring an encrypted two-person DM', () => {
    const room = makeDmRoom('!room:example.org', '@bob:example.org', true, [
      '@departed:example.org',
    ]);

    expect(
      buildCommandPaletteDmRoomMap({
        directRoomIds: [],
        getRoom: () => room,
        joinedRoomIds: [room.roomId],
        myUserId: '@me:example.org',
      }).get('@bob:example.org')
    ).toBe(room.roomId);
  });
});

describe('rankCommandPaletteThreads', () => {
  const entry = (
    threadRootId: string,
    lastActivityTs: number,
    isUnread = false,
    isResolved = false
  ) => ({ roomId: '!room:example.org', threadRootId, lastActivityTs, isUnread, isResolved });

  it('orders unresolved first, demotes resolved by -40, and drops open-thread unread boost', () => {
    const ranked = rankCommandPaletteThreads(
      [
        entry('$resolved-newer', 500, true, true),
        entry('$resolved-older', 100, false, true),
        entry('$open-unread', 400, true),
        entry('$active-unread', 200, true),
        entry('$active-read', 300),
      ],
      '!room:example.org',
      '$open-unread'
    );

    expect(
      ranked.map(({ entry: item, sortRank, boost }) => [item.threadRootId, sortRank, boost])
    ).toEqual([
      ['$open-unread', 0, 0],
      ['$active-read', 4, 0],
      ['$active-unread', 3, 10],
      ['$resolved-newer', 2, -30],
      ['$resolved-older', 1, -40],
    ]);
  });

  it('keeps unresolved unvisited threads ahead of pinned unread resolved threads', () => {
    const rows: Array<{ id: string; sortRank: number; boost: number; recentVisit?: boolean }> =
      rankCommandPaletteThreads([
        entry('$resolved-hot', 500, true, true),
        entry('$unresolved-read', 100),
      ]).map(({ entry: item, sortRank, boost }) => ({ id: item.threadRootId, sortRank, boost }));

    const visited = withRecentVisits(rows, ['$resolved-hot'], undefined);
    expect(visited.find((row) => row.id === '$resolved-hot')).toMatchObject({
      recentVisit: true,
      boost: -10,
    });
    expect(visited.find((row) => row.id === '$unresolved-read')?.boost).toBe(0);
  });
});

describe('buildCommandPaletteThreadItems', () => {
  it('keeps translation direction isolates in indexed titles after a visit', () => {
    const roomId = '!room:example.org';
    const threadId = '$voice';
    const room = new Room(
      roomId,
      createClient({ baseUrl: 'https://example.org' }),
      '@me:example.org'
    );
    vi.spyOn(room, 'getMyMembership').mockReturnValue('join');
    const entry = makeSpaceThreadEntry({
      roomId,
      threadRootId: threadId,
      summaryText: 'Voice message',
    });
    entry.threadRecord.presentation.summaryText = undefined;
    entry.threadRecord.presentation.rootPreviewText = 'Voice message';
    entry.threadRecord.presentation.rootPreviewLocalization = { kind: 'voice' };
    const title = '\u2068Voice message\u2069';
    const options = {
      index: new Map([[entry.key, entry]]),
      t: (() => title) as unknown as TFunction,
      getRoom: () => room,
      isVisible: () => true,
      onOpenThread: vi.fn(),
      onOpenRecentThread: vi.fn(),
    };
    expect(buildCommandPaletteThreadItems({ ...options, visits: [] })[0]?.summaryText).toBe(title);
    const visited = buildCommandPaletteThreadItems({
      ...options,
      visits: [{ roomId, threadId, openedAt: 1 }],
    });
    expect(visited[0]).toMatchObject({ summaryText: title, recentVisit: true });
  });

  it('recovers unindexed and encrypted visits without inventing or fetching a title', () => {
    const room = (roomId: string, encrypted = false, membership = 'join') =>
      ({
        roomId,
        name: roomId.slice(1),
        getMyMembership: () => membership,
        hasEncryptionStateEvent: () => encrypted,
        getThread: () => undefined,
        findEventById: () => undefined,
      }) as unknown as Room;
    const plain = room('!plain:example.org');
    plain.name = 'Tea \u200Fشاي';
    const encrypted = room('!private:example.org', true);
    const left = room('!left:example.org', false, 'leave');
    const archived = room('!archived:example.org');
    const rooms = new Map([plain, encrypted, left, archived].map((item) => [item.roomId, item]));
    const onOpenRecentThread = vi.fn();
    const items = buildCommandPaletteThreadItems({
      index: new Map(),
      t: translateFromEn as unknown as TFunction,
      visits: [
        { roomId: plain.roomId, threadId: '$saved', openedAt: 5, summaryText: 'Saved title' },
        { roomId: encrypted.roomId, threadId: '$encrypted', openedAt: 4 },
        { roomId: plain.roomId, threadId: '$id-only', openedAt: 3 },
        { roomId: left.roomId, threadId: '$left', openedAt: 2 },
        { roomId: archived.roomId, threadId: '$archived', openedAt: 1 },
      ],
      getRoom: (id) => rooms.get(id),
      isVisible: (id) => id !== archived.roomId,
      onOpenThread: vi.fn(),
      onOpenRecentThread,
    });
    expect(
      items.map(({ threadId, summaryText, isFallbackSummary }) => ({
        threadId,
        summaryText,
        isFallbackSummary,
      }))
    ).toEqual([
      { threadId: '$saved', summaryText: 'Saved title', isFallbackSummary: false },
      { threadId: '$encrypted', summaryText: 'Encrypted thread', isFallbackSummary: true },
      { threadId: '$id-only', summaryText: 'Thread in Tea <U+200F>شاي', isFallbackSummary: true },
    ]);
    items[1]?.onSelect?.();
    expect(onOpenRecentThread).toHaveBeenCalledWith(encrypted.roomId, '$encrypted');
  });

  it('does not show a saved visit title for a root known to be deleted', () => {
    installEventContentGuard();
    const userId = '@me:example.org';
    const roomId = '!garden:example.org';
    const room = new Room(roomId, createClient({ baseUrl: 'https://example.org', userId }), userId);
    room.name = 'Garden';
    room.updateMyMembership('join');
    const root = room.addKnownEvent(
      new MatrixEvent({
        event_id: '$root',
        room_id: roomId,
        type: EventType.RoomMessage,
        content: {},
        sender: userId,
      })
    );
    room.tryApplyRedaction(
      new MatrixEvent({ type: EventType.RoomRedaction, sender: userId, redacts: root.getId()! })
    );
    const items = buildCommandPaletteThreadItems({
      index: new Map(),
      t: translateFromEn as unknown as TFunction,
      visits: [{ roomId, threadId: root.getId()!, openedAt: 1, summaryText: 'Sow the poppies' }],
      getRoom: () => room,
      isVisible: () => true,
      onOpenThread: vi.fn(),
      onOpenRecentThread: vi.fn(),
    });
    expect(items[0]).toMatchObject({ summaryText: 'Thread in Garden', isFallbackSummary: true });
  });

  it('uses an in-memory encrypted root title and canonical thread ID when available', () => {
    const roomId = '!encrypted:example.org';
    const root = new MatrixEvent({
      type: EventType.RoomMessage,
      event_id: '$root',
      room_id: roomId,
      content: { msgtype: 'm.text', body: 'Available only in memory' },
    });
    const room = {
      roomId,
      name: 'Encrypted room',
      getMyMembership: () => 'join',
      hasEncryptionStateEvent: () => true,
      getThread: () => undefined,
      findEventById: (id: string) => (id === '$root' ? root : { threadRootId: '$root' }),
    } as unknown as Room;
    const items = buildCommandPaletteThreadItems({
      index: new Map(),
      t: translateFromEn as unknown as TFunction,
      visits: [
        { roomId, threadId: '$reply', openedAt: 2 },
        { roomId, threadId: '$root', openedAt: 1 },
      ],
      getRoom: () => room,
      isVisible: () => true,
      onOpenThread: vi.fn(),
      onOpenRecentThread: vi.fn(),
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      threadId: '$root',
      summaryText: 'Available only in memory',
      recentVisit: true,
    });
  });
});
