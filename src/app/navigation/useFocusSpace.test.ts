import type { MatrixClient, Room } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import {
  getHomePath,
  getHomeRoomPath,
  getSpaceLobbyPath,
  getSpacePath,
  getSpaceRoomPath,
  getSpaceThreadsPath,
} from '../routes/pathUtils';
import { getFocusedSpacePath } from './useFocusSpace';

const SPACE = '!work:example.org';
const ALIAS = '#work:example.org';
const SUBSPACE = '!design:example.org';
const ROOM = '!current:example.org';
const LAST = '!remembered:example.org';
const LAST_ALIAS = '#remembered:example.org';
const EVENT = '$focused-event';

const rooms = [SPACE, SUBSPACE, ROOM, LAST].map(
  (roomId) =>
    ({
      roomId,
      getCanonicalAlias: () => (roomId === SPACE ? ALIAS : roomId === LAST ? LAST_ALIAS : null),
      getLiveTimeline: () => ({
        getState: () => ({ getStateEvents: () => null }),
      }),
    }) as unknown as Room
);
const client = {
  getRoom: (roomId: string) => rooms.find((room) => room.roomId === roomId) ?? null,
  getRooms: () => rooms,
} as unknown as MatrixClient;

const path = (pathname: string, search = '', hash = '') => ({ pathname, search, hash });
const remembered = path(getSpaceRoomPath(ALIAS, LAST_ALIAS), '?threadId=%24previous');
const defaults = {
  client,
  spaceId: SPACE,
  current: path(getHomePath()),
  last: remembered,
  phone: false,
  joinedRoomIds: rooms.map((room) => room.roomId),
  directs: new Set<string>(),
  parents: new Map([
    [ROOM, new Set([SUBSPACE])],
    [SUBSPACE, new Set([SPACE])],
    [LAST, new Set([SPACE])],
  ]),
};
const focus = (overrides: Partial<Parameters<typeof getFocusedSpacePath>[0]> = {}) =>
  getFocusedSpacePath({ ...defaults, ...overrides });

describe('focusing a space', () => {
  it('keeps a current nested room, its event, query and fragment instead of opening the last room', () => {
    const current = path(getHomeRoomPath(ROOM, EVENT), '?threadId=%24working', '#anchor');
    const target = getSpaceRoomPath(ALIAS, ROOM, EVENT);
    expect(focus({ current })).toBe(`${target}${current.search}${current.hash}`);
    expect(focus({ current: { ...current, pathname: target } })).toBe(
      `${target}${current.search}${current.hash}`
    );
  });

  it('restores a remembered room or overview only while it is a valid destination for the space', () => {
    expect(focus()).toBe(`${remembered.pathname}${remembered.search}`);
    expect(focus({ parents: new Map() })).toBe(getSpacePath(ALIAS));
    expect(focus({ joinedRoomIds: [SPACE, SUBSPACE, ROOM] })).toBe(getSpacePath(ALIAS));
    expect(focus({ last: path(getHomeRoomPath(LAST)) })).toBe(getSpacePath(ALIAS));
    const overview = getSpaceLobbyPath(SPACE);
    expect(focus({ last: path(overview) })).toBe(overview);
    expect(focus({ current: path(overview) })).toBe(overview);
  });

  it.each([
    ['threads', getSpaceThreadsPath(ALIAS)],
    ['overview', getSpaceLobbyPath(ALIAS)],
  ] as const)('opens the canonical %s before phone and room restoration', (openingPage, target) => {
    const current = path(getHomeRoomPath(ROOM, EVENT), '?threadId=%24working', '#anchor');
    expect(focus({ openingPage, current, phone: true })).toBe(target);
    expect(focus({ openingPage, current })).toBe(target);
    expect(focus({ openingPage })).toBe(target);
    expect(focus({ openingPage, current: path(getSpaceRoomPath(ALIAS, ROOM)) })).toBe(target);
  });

  it('opens the list on a phone first and only returns to the remembered room on a second tap', () => {
    expect(focus({ phone: true, current: path(getHomeRoomPath(ROOM, EVENT)) })).toBe(
      getSpacePath(ALIAS)
    );
    expect(focus({ phone: true, current: path(getSpacePath(ALIAS)) })).toBe(
      `${remembered.pathname}${remembered.search}`
    );
  });
});
