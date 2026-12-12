import { describe, expect, it } from 'vitest';
import {
  getOrdinaryRooms,
  isOrdinaryRoom,
  mergeHomeSearchRoomSources,
} from './useHomeRooms';

/** A room whose m.room.create event has the given `type`. */
const roomOfType = (type: string) =>
  ({
    getLiveTimeline: () => ({
      getState: () => ({ getStateEvents: () => ({ getContent: () => ({ type }) }) }),
    }),
  }) as never;

const mxWithTypes = (types: Record<string, string>) =>
  ({
    getRoom: (roomId: string) => (types[roomId] ? roomOfType(types[roomId]) : null),
  }) as never;

describe('isOrdinaryRoom', () => {
  it('excludes direct messages, spaces, and the server emoji room', () => {
    const mx = mxWithTypes({
      '!space:example.org': 'm.space',
      '!emoji:example.org': 'io.mindroom.emoji',
    });
    const directs = new Set(['!dm:example.org']);

    expect(isOrdinaryRoom(mx, '!room:example.org', directs)).toBe(true);
    expect(isOrdinaryRoom(mx, '!dm:example.org', directs)).toBe(false);
    expect(isOrdinaryRoom(mx, '!space:example.org', directs)).toBe(false);
    expect(isOrdinaryRoom(mx, '!emoji:example.org', directs)).toBe(false);
  });
});

describe('getOrdinaryRooms', () => {
  it('includes both unspaced and spaced ordinary rooms while excluding directs, spaces, and emoji', () => {
    const mx = mxWithTypes({
      '!space:example.org': 'm.space',
      '!emoji:example.org': 'io.mindroom.emoji',
    });

    expect(
      getOrdinaryRooms(
        mx,
        [
          '!root:example.org',
          '!space:example.org',
          '!child:example.org',
          '!dm:example.org',
          '!emoji:example.org',
        ],
        new Set(['!dm:example.org'])
      )
    ).toEqual(['!root:example.org', '!child:example.org']);
  });

  it('deduplicates room ids when multiple room sources are merged upstream', () => {
    expect(
      mergeHomeSearchRoomSources(
        ['!root:example.org', '!sdk-only:example.org'],
        ['!root:example.org', '!other:example.org']
      )
    ).toEqual(['!root:example.org', '!sdk-only:example.org', '!other:example.org']);
  });
});
