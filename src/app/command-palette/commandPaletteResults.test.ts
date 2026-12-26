import { parseRecallQuery } from '../search/recallIndex';
import type { TFunction } from 'i18next';
import { describe, expect, it, vi } from 'vitest';
import { translateFromEn } from '../../test/utils/i18n';
import { getSpaceLobbyPath, getSpaceThreadsPath } from '../routes/pathUtils';
import { getCommandPaletteSpaceCommands } from './commandPaletteActions';
import { withRecentVisits } from './commandPaletteRecentVisits';
import { getCommandPaletteLocalSections, rankCommandPalettePeople } from './commandPaletteResults';
import type {
  CommandPaletteActionItem,
  CommandPaletteRoomItem,
  CommandPaletteTab,
  CommandPaletteThreadItem,
  CommandPaletteUserItem,
} from './commandPaletteTypes';

const action = (id: string, title: string, sortRank = 0): CommandPaletteActionItem => ({
  id,
  kind: 'action',
  title,
  sortRank,
});

const room = (
  id: string,
  name: string,
  rest: Partial<CommandPaletteRoomItem> = {}
): CommandPaletteRoomItem => ({ id, kind: 'room', name, ...rest });

const thread = (id: string, summaryText: string): CommandPaletteThreadItem => ({
  id,
  kind: 'thread',
  roomId: '!room:example.org',
  threadId: id,
  summaryText,
  roomName: 'Room',
});

const user = (id: string, displayName: string, boost = 0): CommandPaletteUserItem => ({
  id,
  kind: 'user',
  displayName,
  userId: `@${id}:example.org`,
  localpart: id,
  boost,
});

const SOURCE = {
  actions: [action('page-theme', 'Theme', 25), action('logout', 'Logout', 10)],
  commands: [action('theme:dark', 'Dark'), action('setting:zoom', 'Page Zoom')],
  rooms: [
    room('room:dark', 'Dark Mode Feedback', { sortRank: 3 }),
    room('room:general', 'General', { sortRank: 2 }),
    room('space:team', 'Team', { kind: 'space', sortRank: 1 }),
  ],
  threads: [thread('thread:contrast', 'Theme contrast in dark mode')],
  getUsers: () => [user('darko', 'Darko Milic'), user('gen', 'Gen Tanaka')],
};

const sections = (searchText: string, tab: CommandPaletteTab = 'all', source = SOURCE) =>
  getCommandPaletteLocalSections({ source, tab, query: parseRecallQuery(searchText) }).map(
    ({ id, items }) => [id, ...items.map((item) => item.id)]
  );

describe('getCommandPaletteLocalSections', () => {
  it('lists threads, rooms, the first actions and people before anything is typed', () => {
    expect(sections('')).toEqual([
      ['threads', 'thread:contrast'],
      ['rooms', 'room:dark', 'room:general'],
      ['actions', 'page-theme', 'logout'],
      ['users', 'darko', 'gen'],
    ]);
  });

  it('lists spaces on the Rooms tab, and commands only for typed text', () => {
    expect(sections('', 'rooms')).toEqual([['rooms', 'room:dark', 'room:general', 'space:team']]);
    expect(sections('', 'actions')).toEqual([['actions', 'page-theme', 'logout']]);
    expect(sections('zoom', 'actions')).toEqual([['actions', 'setting:zoom']]);
  });

  it('ranks actions and commands as one list', () => {
    expect(sections('dark', 'actions')).toEqual([['actions', 'theme:dark']]);
    expect(sections('t', 'actions')[0]?.slice(0, 2)).toEqual(['actions', 'page-theme']);
  });

  it('puts the section whose first row is named as typed first on All', () => {
    // "Dark" is the theme's whole name; the room and the thread only hold the word.
    expect(sections('dark').map(([id]) => id)).toEqual(['actions', 'threads', 'rooms', 'users']);
  });

  it.each([
    ['homebridge', 'Home setup', 'rooms'],
    ['createroom', 'Create checklist', 'actions'],
    ['marastone', 'Mara notes', 'users'],
  ])('ranks a normal abbreviation above a shortened thread for %s', (query, title, section) => {
    const source = {
      ...SOURCE,
      rooms: [room('bridge', 'Home Bridge')],
      actions: [action('create', 'Create Room')],
      getUsers: () => [user('mara', 'Mara Stone')],
      threads: [{ ...thread('shortened', title), hasTitle: true }],
    };
    expect(
      sections(query, 'all', source)
        .slice(0, 2)
        .map(([id]) => id)
    ).toEqual([section, 'threads']);
  });

  it('puts a name that holds the phrase above names that only hold its words on All', () => {
    const source = {
      ...SOURCE,
      threads: [thread('thread:apart', 'Spark Blue')],
      rooms: [room('room:phrase', 'Blue Spark Launch')],
    };
    expect(sections('blue spark', 'all', source)[0]).toEqual(['rooms', 'room:phrase']);
    expect(sections('blue spa', 'all', source)[0]).toEqual(['rooms', 'room:phrase']);
    const half = { ...source, threads: [thread('thread:half', 'Blue sparkler')] };
    expect(sections('blue spark', 'all', half)[0]).toEqual(['rooms', 'room:phrase']);
  });

  it.each([
    ['Cedar Lab threads', 'threads', getSpaceThreadsPath],
    ['overview Cedar Lab', 'overview', getSpaceLobbyPath],
  ] as const)(
    'ranks the exact scoped command "%s" between exact and partial thread names',
    (query, destination, path) => {
      const roomId = '!cedar-lab:example.org';
      const navigate = vi.fn();
      const source = {
        ...SOURCE,
        commands: getCommandPaletteSpaceCommands(
          { roomId, name: 'Cedar Lab', idOrAlias: roomId, current: false },
          navigate,
          translateFromEn as unknown as TFunction
        ),
        threads: [thread('thread:partial', `${query} for December`)],
      };
      const [first] = getCommandPaletteLocalSections({
        source,
        tab: 'all',
        query: parseRecallQuery(query),
      });
      expect(first?.items[0]?.id).toBe(`space-${destination}:${roomId}`);
      first?.items[0]?.onSelect?.();
      expect(navigate).toHaveBeenCalledWith(path(roomId));

      expect(sections(query.slice(0, -1), 'all', source)[0]).toEqual(['threads', 'thread:partial']);
      const exactThread = { ...source, threads: [thread('thread:exact', query)] };
      expect(sections(query, 'all', exactThread)[0]).toEqual(['threads', 'thread:exact']);
    }
  );

  it('puts a section that holds the text at a word start above one that holds it inside a word', () => {
    const source = {
      ...SOURCE,
      rooms: [room('room:kindred', 'Kindred')],
      threads: [],
      getUsers: () => [user('ingrid', 'Ingrid Berg')],
    };
    expect(sections('in', 'all', source).map(([id]) => id)).toEqual(['users', 'rooms']);
  });

  it('puts a section that holds a typo of the text above one that only abbreviates it', () => {
    const source = {
      ...SOURCE,
      rooms: [room('room:crab', 'Crab Eaters')],
      threads: [],
      getUsers: () => [user('bot', 'Create Bot')],
    };
    // "Create" with two letters swapped, and "CRAb EaTErs".
    expect(sections('craete', 'all', source).map(([id]) => id)).toEqual(['users', 'rooms']);
  });

  it('keeps threads, rooms, people, actions in that order when they match alike', () => {
    expect(sections('gen').map(([id]) => id)).toEqual(['rooms', 'users']);
    expect(sections('the').map(([id]) => id)).toEqual(['threads', 'actions', 'users']);
  });

  it('keeps an empty People section for typed text, which the server may still fill', () => {
    expect(sections('zoom')).toEqual([['actions', 'setting:zoom'], ['users']]);
    expect(sections('zoom', 'users')).toEqual([['users']]);
    expect(sections('zoom', 'rooms')).toEqual([]);
  });

  const directHistorySource = {
    ...SOURCE,
    rooms: withRecentVisits(
      [
        room('room:!dm', 'Alice', { recentDirectRoom: true }),
        room('room:!group', 'Alice', { recentDirectRoom: true, sortRank: 8 }),
        room('room:!outside', 'Alice', { recentDirectRoom: true, sortRank: 7 }),
        ...Array.from({ length: 4 }, (_, index) =>
          room(`room:${index}`, 'Alice', { sortRank: 4 - index })
        ),
      ],
      ['room:!dm'],
      undefined
    ),
    getUsers: () => [
      { ...user('alice', 'Alice', 10), existingDmRoomId: '!dm' },
      user('second', 'Alice', 8),
      user('third', 'Alice', 7),
      { ...user('outside', 'Alice', 1), existingDmRoomId: '!outside' },
      user('fourth', 'Alice'),
    ],
  };

  it('keeps the leading room visit in empty All and fills People after deduplicating', () => {
    const all = sections('', 'all', directHistorySource);
    expect(all.find(([id]) => id === 'rooms')).toEqual([
      'rooms',
      'room:!dm',
      'room:!group',
      'room:!outside',
      'room:0',
      'room:1',
    ]);
    expect(all.find(([id]) => id === 'users')).toEqual(['users', 'second', 'third', 'fourth']);
    expect(sections('', 'rooms', directHistorySource)[0]?.slice(0, 2)).toEqual([
      'rooms',
      'room:!dm',
    ]);
  });

  it('keeps typed People hits in All and fills Rooms without losing unmatched DM history', () => {
    const all = sections('alice', 'all', directHistorySource);
    expect(all.find(([id]) => id === 'users')).toEqual(['users', 'alice', 'second', 'third']);
    expect(all.find(([id]) => id === 'rooms')).toEqual([
      'rooms',
      'room:!group',
      'room:!outside',
      'room:0',
      'room:1',
      'room:2',
    ]);
    expect(sections('alice', 'rooms', directHistorySource)[0]).toContain('room:!dm');
    expect(sections('alice', 'users', directHistorySource)[0]).toContain('alice');
  });

  it('lists nothing local on the Messages tab', () => {
    expect(sections('dark', 'messages')).toEqual([]);
  });

  it('takes the first few of each section on All, and up to fifty on a tab of its own', () => {
    const rooms = Array.from({ length: 60 }, (_, index) =>
      room(`room:${String(index).padStart(2, '0')}`, `Team ${index}`)
    );
    const source = { ...SOURCE, rooms };
    expect(sections('team', 'all', source)[0]).toHaveLength(1 + 5);
    expect(sections('team', 'rooms', source)[0]).toHaveLength(1 + 50);
  });

  it('carries the marks of each row by its ID', () => {
    const [first] = getCommandPaletteLocalSections({
      source: SOURCE,
      tab: 'rooms',
      query: parseRecallQuery('gen'),
    });
    expect(first?.marks.get('room:general')).toEqual({ name: [[0, 3]] });
  });
});

describe('rankCommandPalettePeople', () => {
  const rank = (people: CommandPaletteUserItem[], query: string) =>
    rankCommandPalettePeople(people, parseRecallQuery(query)).map(({ item }) => item.id);

  it('ranks local and server people together by how well they match', () => {
    const local = [user('johnny', 'Johnny Appleseed', 10), user('alice', 'Alice Johnson')];
    const server = [user('john', 'John')];
    expect(rank([...local, ...server], 'john')).toEqual(['john', 'johnny', 'alice']);
  });

  it('keeps equal matches in the order given, so local rows stay above the server ones', () => {
    const local = [user('zed', 'Sam Stone')];
    const server = [user('abe', 'Sam Stone')];
    expect(rank([...local, ...server], 'sam')).toEqual(['zed', 'abe']);
  });

  it('keeps people the server found its own way after the others, in its order', () => {
    const people = [user('x', 'Xavier'), user('sam', 'Sam Stone'), user('y', 'Yusuf')];
    expect(rank(people, 'sam')).toEqual(['sam', 'x', 'y']);
  });

  it('keeps the order given without text', () => {
    const people = [user('b', 'Bea'), user('a', 'Abe')];
    expect(rank(people, '  ')).toEqual(['b', 'a']);
  });
});

describe('blank dedicated history tabs', () => {
  it.each(['rooms', 'threads'] as const)(
    'keeps the full remembered %s list above unrelated search items',
    (tab) => {
      const make = (id: string) => (tab === 'rooms' ? room(id, id) : thread(id, id));
      const visits = Array.from({ length: 50 }, (_, index) => `visit-${index}`);
      const offHistory = Array.from({ length: 70 }, (_, index) => ({
        ...make(`elsewhere-${index}`),
        sortRank: 1000 - index,
      }));
      const items = withRecentVisits([...offHistory, ...visits.map(make)], visits, undefined);
      const source =
        tab === 'rooms'
          ? {
              ...SOURCE,
              rooms: items.filter((item): item is CommandPaletteRoomItem => item.kind === 'room'),
            }
          : {
              ...SOURCE,
              threads: items.filter(
                (item): item is CommandPaletteThreadItem => item.kind === 'thread'
              ),
            };
      expect(sections('', tab, source)).toEqual([[tab, ...visits]]);
      expect(sections('elsewhere-69', tab, source)[0]?.slice(0, 2)).toEqual([tab, 'elsewhere-69']);
    }
  );
});
