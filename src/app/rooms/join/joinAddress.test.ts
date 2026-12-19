// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { getJoinedHomeRoomPath, parseJoinAddress } from './joinAddress';

describe('parseJoinAddress', () => {
  it('reads a room alias and a room ID, ignoring spaces around them', () => {
    expect(parseJoinAddress('#lounge:example.org')).toEqual({
      roomIdOrAlias: '#lounge:example.org',
    });
    expect(parseJoinAddress('  !abc123:example.org \n')).toEqual({
      roomIdOrAlias: '!abc123:example.org',
    });
  });

  it('reads matrix.to links to a room, with their routing servers, and to an event', () => {
    expect(parseJoinAddress('https://matrix.to/#/#lounge:example.org')).toEqual({
      roomIdOrAlias: '#lounge:example.org',
      viaServers: [],
    });
    expect(
      parseJoinAddress('https://matrix.to/#/!abc123:example.org?via=example.org&via=other.net')
    ).toEqual({ roomIdOrAlias: '!abc123:example.org', viaServers: ['example.org', 'other.net'] });
    expect(
      parseJoinAddress('https://matrix.to/#/!abc123:example.org/$event1?via=example.org')
    ).toEqual({
      roomIdOrAlias: '!abc123:example.org',
      eventId: '$event1',
      viaServers: ['example.org'],
    });
  });

  it('reads canonical Universal Links to a room or event with routing servers', () => {
    expect(
      parseJoinAddress('https://chat.mindroom.chat/!abc123:example.org?via=example.org')
    ).toEqual({
      roomIdOrAlias: '!abc123:example.org',
      viaServers: ['example.org'],
    });
    expect(
      parseJoinAddress('https://chat.mindroom.chat/!abc123:example.org/$event1?via=example.org')
    ).toEqual({
      roomIdOrAlias: '!abc123:example.org',
      eventId: '$event1',
      viaServers: ['example.org'],
    });
  });

  it('reads a link into the app whose query says more than its routing servers', () => {
    [window.location.origin, 'https://chat.mindroom.chat'].forEach((origin) => {
      expect(
        parseJoinAddress(`${origin}/!abc123:example.org?via=example.org&utm_source=share`),
        origin
      ).toEqual({ roomIdOrAlias: '!abc123:example.org', viaServers: ['example.org'] });
      expect(
        parseJoinAddress(
          `${origin}/!abc123:example.org/$event1?via=example.org&via=other.net&threadId=$root1&focusEvent=1`
        ),
        origin
      ).toEqual({
        roomIdOrAlias: '!abc123:example.org',
        eventId: '$event1',
        viaServers: ['example.org', 'other.net'],
      });
      expect(parseJoinAddress(`${origin}/%23lounge:example.org?threadId=$root1`), origin).toEqual({
        roomIdOrAlias: '#lounge:example.org',
        viaServers: [],
      });
      // The address the app itself shows for a room names its servers in `viaServers`.
      expect(
        parseJoinAddress(
          `${origin}/!abc123:example.org/?viaServers=example.org%2Cother.net&via=example.org`
        ),
        origin
      ).toEqual({ roomIdOrAlias: '!abc123:example.org', viaServers: ['example.org', 'other.net'] });
      // A space's own page is still no room or event to join.
      expect(
        parseJoinAddress(`${origin}/!space:example.org/lobby?utm_source=share`),
        origin
      ).toBeUndefined();
    });
  });

  it('leaves search words, half-typed aliases, users and other links as a search', () => {
    ['lounge', '#lounge', 'lounge:example.org', '@ada:example.org', 'https://example.org/#/x', '']
      .concat(['https://matrix.to/#/@ada:example.org'])
      .forEach((text) => expect(parseJoinAddress(text), text).toBeUndefined());
  });
});

it('keeps the linked event and routing servers in the Home room path', () => {
  expect(getJoinedHomeRoomPath('!room:x', ['x', 'y'], '$event')).toBe(
    '/home/!room%3Ax/%24event?viaServers=x%2Cy'
  );
  expect(getJoinedHomeRoomPath('#room:x', [])).toBe('/home/%23room%3Ax');
});
