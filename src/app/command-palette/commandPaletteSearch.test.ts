import { describe, expect, it } from 'vitest';
import type {
  CommandPaletteActionItem,
  CommandPaletteRoomItem,
  CommandPaletteThreadItem,
  CommandPaletteUserItem,
} from './commandPaletteTypes';
import { rankCommandPaletteThreads } from './commandPaletteThreadItems';
import { withRecentVisits } from './commandPaletteRecentVisits';
import { commandPaletteSearchConfig, matchCommandPaletteSection } from './commandPaletteSearch';

const action = (
  id: string,
  title: string,
  rest: Partial<CommandPaletteActionItem> = {}
): CommandPaletteActionItem => ({ id, kind: 'action', title, ...rest });

const room = (
  id: string,
  name: string,
  rest: Partial<CommandPaletteRoomItem> = {}
): CommandPaletteRoomItem => ({ id, kind: 'room', name, ...rest });

const user = (
  id: string,
  displayName: string,
  userId: string,
  rest: Partial<CommandPaletteUserItem> = {}
): CommandPaletteUserItem => ({
  id,
  kind: 'user',
  displayName,
  userId,
  localpart: userId.slice(1, userId.indexOf(':')),
  isAgent: userId.startsWith('@mindroom_'),
  ...rest,
});

const thread = (
  id: string,
  summaryText: string,
  rest: Partial<CommandPaletteThreadItem> = {}
): CommandPaletteThreadItem => ({
  id,
  kind: 'thread',
  roomId: '!a:example.org',
  threadId: id,
  summaryText,
  hasTitle: true,
  roomName: 'Product',
  ...rest,
});

const ids = (items: readonly { id: string }[]) => items.map((item) => item.id);

const searchRooms = (items: CommandPaletteRoomItem[], query: string) =>
  ids(
    matchCommandPaletteSection({ items, query, config: commandPaletteSearchConfig.rooms }).map(
      ({ item }) => item
    )
  );

const searchUsers = (items: CommandPaletteUserItem[], query: string) =>
  ids(
    matchCommandPaletteSection({ items, query, config: commandPaletteSearchConfig.users }).map(
      ({ item }) => item
    )
  );

const searchActions = (items: CommandPaletteActionItem[], query: string) =>
  ids(
    matchCommandPaletteSection({ items, query, config: commandPaletteSearchConfig.actions }).map(
      ({ item }) => item
    )
  );

const searchThreads = (items: CommandPaletteThreadItem[], query: string) =>
  ids(
    matchCommandPaletteSection({ items, query, config: commandPaletteSearchConfig.threads }).map(
      ({ item }) => item
    )
  );

describe('commandPaletteSearchConfig', () => {
  const shape = (config: { fields: readonly { key: string; weight: number; name?: boolean }[] }) =>
    config.fields.map(({ key, weight, name }) => [key, weight, !!name]);

  it('searches each list by its fields, the names at full weight', () => {
    expect(shape(commandPaletteSearchConfig.actions)).toEqual([
      ['title', 1, true],
      ['keywords', 0.7, false],
      ['spaceName', 1, true],
      ['spaceCommand', 0.95, false],
      ['title', 0.5, false],
      ['description', 0.5, false],
      ['tag', 0.5, false],
    ]);
    expect(shape(commandPaletteSearchConfig.rooms)).toEqual([
      ['name', 1, true],
      ['canonicalAlias', 0.7, false],
      ['topic', 0.5, false],
      ['parentNames', 0.5, false],
      ['tag', 0.4, false],
    ]);
    expect(shape(commandPaletteSearchConfig.users)).toEqual([
      ['displayName', 1, true],
      ['userName', 0.8, true],
      ['userId', 0.5, false],
      ['agentId', 0.5, false],
      ['dmRoomName', 0.5, false],
    ]);
    expect(shape(commandPaletteSearchConfig.threads)).toEqual([
      ['summaryText', 1, false],
      ['tags', 0.7, false],
      ['roomName', 0.5, false],
      ['participantNames', 0.5, false],
    ]);
  });
});

describe('matchCommandPaletteSection rows', () => {
  it('keeps the starter order without text, up to the limit', () => {
    const items = [
      action('logout', 'Logout', { sortRank: 10 }),
      action('settings', 'Open Settings', { sortRank: 20 }),
      action('home', 'Go Home', { sortRank: 30 }),
    ];

    const results = matchCommandPaletteSection({
      items,
      query: '   ',
      config: { ...commandPaletteSearchConfig.actions, limit: 2 },
    }).map(({ item }) => item);

    expect(ids(results)).toEqual(['home', 'settings']);
  });

  it('finds a room by the name of its parent space', () => {
    const items = [
      room('!eng:example.org', 'Engineering', { parentNames: ['Platform'] }),
      room('!sales:example.org', 'Sales'),
    ];

    expect(searchRooms(items, 'platform')).toEqual(['!eng:example.org']);
  });

  it('finds a thread by a tag', () => {
    const items = [
      thread('$thread-1', 'Investigate login issue', { roomName: 'Support', tags: ['urgent'] }),
      thread('$thread-2', 'Review docs', { roomName: 'Docs', tags: ['docs'] }),
    ];

    expect(searchThreads(items, 'urgent')).toEqual(['$thread-1']);
  });

  it('breaks equal matches by boost, then rank, then ID', () => {
    const items = [
      user('@older:example.org', 'Alice', '@older:example.org', { boost: 10 }),
      user('@recent:example.org', 'Alice', '@recent:example.org', { boost: 100 }),
    ];
    expect(searchUsers(items, 'alice')).toEqual(['@recent:example.org', '@older:example.org']);

    const ranked = [
      room('!b:example.org', 'Team B', { sortRank: 1 }),
      room('!c:example.org', 'Team C', { sortRank: 2 }),
      room('!a:example.org', 'Team A', { sortRank: 1 }),
    ];
    expect(searchRooms(ranked, 'team')).toEqual([
      '!c:example.org',
      '!a:example.org',
      '!b:example.org',
    ]);
  });

  it('ranks a better match above a boosted one', () => {
    const items = [
      room('!boosted:example.org', 'Engineering Platform', { boost: 25 }),
      room('!named:example.org', 'Platform'),
    ];

    expect(searchRooms(items, 'platform')).toEqual(['!named:example.org', '!boosted:example.org']);
  });

  it('needs every typed word, in any order, in any of the fields', () => {
    const items = [
      room('!eng:example.org', 'Engineering', { topic: 'Deploys', parentNames: ['MindRoom'] }),
      room('!design:example.org', 'Design', { parentNames: ['MindRoom'] }),
    ];

    expect(searchRooms(items, 'mindroom eng')).toEqual(['!eng:example.org']);
    expect(searchRooms(items, 'deploy engineering')).toEqual(['!eng:example.org']);
    expect(searchRooms(items, 'eng zebra')).toEqual([]);
  });

  it('ranks a name that holds the typed words in order above one that holds them apart', () => {
    const items = [
      action('other', 'Room to create', { sortRank: 9 }),
      action('create-room', 'Create Room'),
    ];

    expect(searchActions(items, 'create room')).toEqual(['create-room', 'other']);
  });

  it('ranks a match in the name above one in the search words, above one in the description', () => {
    const items = [
      action('description', 'Toggle', { description: 'Switch the theme' }),
      action('keyword', 'Appearance', { keywords: ['theme'] }),
      action('title', 'Theme'),
    ];

    expect(searchActions(items, 'theme')).toEqual(['title', 'keyword', 'description']);
  });

  it('matches initials and abbreviations in names only', () => {
    const items = [
      action('create-room', 'Create Room'),
      action('other', 'Other', { description: 'Create Room', keywords: ['create room'] }),
    ];

    expect(searchActions(items, 'cr')).toContain('create-room');
    expect(searchActions(items, 'crm')).toEqual(['create-room']);
  });

  it('finds a row by its tag only beside a word that matches the row itself', () => {
    const items = [
      action('page-theme', 'Theme'),
      action('theme:dark', 'Dark', { tag: 'Theme' }),
      action('theme:dracula', 'Dracula', { tag: 'Theme' }),
      action('setting:zoom', 'Page Zoom', { tag: 'Settings' }),
    ];

    expect(searchActions(items, 'theme')).toEqual(['page-theme']);
    expect(searchActions(items, 'theme dracula')).toEqual(['theme:dracula']);
    expect(searchActions(items, 'dark theme')).toEqual(['theme:dark']);
    expect(searchActions(items, 'settings')).toEqual([]);
    expect(searchActions(items, 'settings zoom')).toEqual(['setting:zoom']);
    expect(searchActions(items, 'theme settings')).toEqual([]);
  });

  it('tells a space from a room of the same name by the word for its kind', () => {
    const items = [
      room('!garden-room:example.org', 'Garden', { tag: 'Room' }),
      room('!garden-space:example.org', 'Garden', { kind: 'space', tag: 'Space' }),
      room('!gardening:example.org', 'Gardening', { tag: 'Room' }),
    ];

    expect(searchRooms(items, 'spa garden')).toEqual(['!garden-space:example.org']);
    expect(searchRooms(items, 'space garden')).toEqual(['!garden-space:example.org']);
    expect(searchRooms(items, 'room garden')).toEqual([
      '!garden-room:example.org',
      '!gardening:example.org',
    ]);
    expect(searchRooms(items, 'space')).toEqual([]);
  });

  it('puts a word a room holds above the word for its kind', () => {
    const sprint = room('!sprint:example.org', 'Garden', {
      tag: 'Room',
      topic: 'Current sprint plans',
    });
    const space = room('!space:example.org', 'Garden', { kind: 'space', tag: 'Space' });
    const progress = room('!progress:example.org', 'Garden Progress', { tag: 'Room' });
    const plain = room('!plain:example.org', 'Garden', { tag: 'Room' });
    const gardening = room('!gardening:example.org', 'Gardening', {
      tag: 'Room',
      topic: 'Current sprint plans',
    });

    // One or two letters of a kind are not the kind: the rows are the ones the words find.
    expect(searchRooms([space, sprint, gardening], 'garden sp')).toEqual([
      '!sprint:example.org',
      '!gardening:example.org',
    ]);
    expect(searchRooms([plain, progress], 'garden ro')).toEqual(['!progress:example.org']);
    // Nor is a word that is only inside it, or a typo of it.
    expect(searchRooms([space], 'garden pace')).toEqual([]);
    expect(searchRooms([space], 'garden spare')).toEqual([]);
    // A kind word of one letter, such as Korean 룸, counts typed in full.
    const korean = room('!korean:example.org', 'Garden', { tag: '룸' });
    expect(searchRooms([korean, space], '룸 garden')).toEqual(['!korean:example.org']);

    const weekly = room('!weekly:example.org', 'Garden', {
      tag: 'Room',
      topic: 'Weekly room schedule',
    });
    const [match] = matchCommandPaletteSection({
      items: [weekly],
      query: 'room garden',
      config: commandPaletteSearchConfig.rooms,
    });
    expect(Object.keys(match?.marks ?? {}).sort()).toEqual(['name', 'topic']);
  });

  it('takes no initials of a thread title, which is a sentence', () => {
    const items = [thread('$dialog', 'Create room dialog loses focus', { roomName: 'Frontend' })];

    expect(searchThreads(items, 'crd')).toEqual([]);
    expect(searchThreads(items, 'dialog')).toEqual(['$dialog']);
  });

  it.each(['camera config', 'config camera'])('marks the longest title words for %s', (query) => {
    const [match] = matchCommandPaletteSection({
      items: [thread('$sheet', 'Cam conf Came sheet')],
      query,
      config: commandPaletteSearchConfig.threads,
    });
    expect(match?.phrase).toBe(0);
    expect(
      match?.marks.summaryText?.map(([start, end]) => match.item.summaryText.slice(start, end))
    ).toEqual(['conf', 'Came']);
  });

  it('ranks a title with one shortened word below normal matches in other fields', () => {
    const items = [
      thread('$short', 'Cam config sheet', { boost: 100 }),
      thread('$normal', 'Weekly notes', { participantNames: ['Cameras', 'Config'] }),
      thread('$both', 'Cam config sheet', { roomName: 'Cameras' }),
    ];
    expect(searchThreads(items, 'camera config')).toEqual(['$both', '$normal', '$short']);
  });

  it('limits shortened words to unquoted title searches and requires every typed word', () => {
    const items = [
      thread('$three', 'Cam conf sheet'),
      thread('$four', 'Came sheet'),
      thread('$room', 'Config sheet', { roomName: 'Came' }),
      thread('$tag', 'Config sheet', { tags: ['Came'], participantNames: ['Came'] }),
    ];
    expect(searchThreads(items, 'camera')).toEqual(['$four']);
    expect(searchThreads(items, 'camera config')).toEqual(['$three']);
    expect(searchThreads(items, '"camera config"')).toEqual([]);
    expect(searchThreads(items, 'camera "sheet"')).toEqual([]);
  });

  it.each([
    ['follow-up notes', 'Follow up notes'],
    ['notes follow-up', 'Follow the notes'],
    ['follow-up', 'Follow up notes'],
    ['カメラ設定ガイド', 'カメラ設定 ガイド'],
    ['cameraの設定', 'Camera の設定'],
    ['fix: login bug', 'Fix login bug'],
    ['win-win deal', 'Win win deal'],
    ['win-win deal', 'A deal to win'],
    ['how to use git?', 'How to use GitHub'],
    ['camera config?!', 'Camera configuration guide (Conf)'],
    ['fix: straße', 'Fix Straße'],
    ['hva er søk?', 'Hva er søk'],
  ])('leaves %s to history search, which ranks %s by more than a shorter form', (query, title) => {
    expect(searchThreads([thread('$history', title)], query)).toEqual([]);
  });

  it.each(['camera, config?', 'camera-config sheets', 'sheet: camera config'])(
    'finds a shortened title for %s',
    (query) => {
      expect(searchThreads([thread('$sheet', 'Cam conf sheet')], query)).toEqual(['$sheet']);
    }
  );

  it('matches a label or excerpt normally, but not as a shortened title', () => {
    const items = [thread('$fallback', 'Thread in Conf', { hasTitle: false })];
    expect(searchThreads(items, 'thread conf')).toEqual(['$fallback']);
    expect(searchThreads(items, 'configuration')).toEqual([]);
  });

  it('ranks recent and unresolved threads ahead of older or pinned resolved ones', () => {
    const entry = (
      id: string,
      summaryText: string,
      lastActivityTs: number,
      isUnread = false,
      isResolved = false
    ) => ({
      ...thread(id, summaryText, { isResolved }),
      threadRootId: id,
      lastActivityTs,
      isUnread,
      isResolved,
    });
    const items = withRecentVisits(
      rankCommandPaletteThreads([
        entry('$resolved', 'Widget layout glitch', 500, true, true),
        entry('$active', 'Platform widget cleanup', 300),
        entry('$older', 'Widget metrics audit', 100),
        entry('$recent', 'Mobile widget rollout', 50),
      ]).map(({ entry: item, sortRank, boost }) => ({ ...item, sortRank, boost })),
      ['$resolved', '$recent'],
      undefined
    );

    expect(searchThreads(items, 'widg')).toEqual(['$recent', '$active', '$older', '$resolved']);
  });

  it('leads with a phrase in a title, not in the name of the room a thread is in', () => {
    const items = [
      thread('$room', 'Weekly notes', { roomName: 'Blue spark' }),
      thread('$partial', 'Spark behind blue glass'),
      thread('$phrase', 'The blue spark appeared', { boost: -1 }),
    ];
    expect(searchThreads(items, 'blue spark')).toEqual(['$phrase', '$partial', '$room']);
  });

  it('keeps a phrase first while its last word is typed, after one that has the whole word', () => {
    const items = [
      thread('$partial', 'Spark behind blue glass'),
      thread('$longer', 'Blue sparkler'),
      thread('$phrase', 'The blue spark appeared', { boost: -1 }),
    ];
    expect(searchThreads(items, 'blue spar')).toEqual(['$longer', '$phrase', '$partial']);
    expect(searchThreads(items, 'blue spark')).toEqual(['$phrase', '$longer', '$partial']);
  });

  it('finds a person by name, user name and user ID, with or without the @', () => {
    const items = [
      user('john', 'John Smith', '@jsmith:example.org'),
      user('anna', 'Anna Lee', '@anna:matrix.org'),
    ];

    expect(searchUsers(items, 'jsmith')).toEqual(['john']);
    expect(searchUsers(items, '@jsmith')).toEqual(['john']);
    expect(searchUsers(items, '@jsmith:example.org')).toEqual(['john']);
    expect(searchUsers(items, 'matrix.org')).toEqual(['anna']);
    expect(searchUsers(items, '@')).toEqual(['anna', 'john']);
  });

  it("finds an agent by its user name without MindRoom's prefix, typed with it or not", () => {
    const items = [
      user('code', 'Code', '@mindroom_code:example.org'),
      user('helper', 'Helper', '@mindroom_assistant:example.org'),
      user('mindy', 'Mindy Room', '@mindy:example.org'),
    ];

    expect(searchUsers(items, 'assistant')).toEqual(['helper']);
    expect(searchUsers(items, 'mindroom_assistant')).toEqual(['helper']);
    expect(searchUsers(items, '@mindroom_code:example.org')).toEqual(['code']);
    expect(searchUsers(items, 'mind')).toEqual(['mindy']);
    expect(searchUsers(items, 'room')).toEqual(['mindy']);
  });

  it('finds a room by its name or alias typed with the # of an alias', () => {
    const items = [
      room('!gen:example.org', 'General'),
      room('!eng:example.org', 'Engineering', { canonicalAlias: '#eng-team:example.org' }),
    ];

    expect(searchRooms(items, '#general')).toEqual(['!gen:example.org']);
    expect(searchRooms(items, '#eng-team')).toEqual(['!eng:example.org']);
    expect(searchRooms(items, '#eng-team:example.org')).toEqual(['!eng:example.org']);
    // The sign alone is no text.
    expect(searchRooms(items, '#')).toHaveLength(2);
  });

  it('ignores a field that is missing, empty or an empty list', () => {
    const items = [
      room('!bare:example.org', 'Bare', { topic: '', parentNames: [], canonicalAlias: undefined }),
      room('!empty:example.org', ''),
    ];

    expect(searchRooms(items, 'bare')).toEqual(['!bare:example.org']);
    expect(searchRooms(items, 'topic')).toEqual([]);
  });

  it('answers a pasted paragraph', () => {
    const items = [room('!a:example.org', 'General', { topic: 'lorem ipsum dolor sit amet' })];
    const paragraph = 'lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(10);

    expect(searchRooms(items, paragraph)).toEqual([]);
    expect(searchRooms(items, 'x'.repeat(500))).toEqual([]);
  });

  it('searches a list by what it holds now, not by one that looked the same before', () => {
    const before = [room('!a:example.org', 'General')];
    const after = [room('!a:example.org', 'Random')];

    expect(searchRooms(before, 'general')).toEqual(['!a:example.org']);
    expect(searchRooms(after, 'general')).toEqual([]);
    expect(searchRooms([...before], 'general')).toEqual(['!a:example.org']);
  });
});

describe('matchCommandPaletteSection', () => {
  const matchRooms = (items: CommandPaletteRoomItem[], query: string, ordered = false) =>
    matchCommandPaletteSection({
      items,
      query,
      config: commandPaletteSearchConfig.rooms,
      ordered,
    });

  it('marks what matched in each field, as ranges of the text as written', () => {
    const [match] = matchRooms(
      [room('!cafe:example.org', 'Café Français', { topic: 'On parle français' })],
      'francais cafe'
    );

    expect(match?.marks).toEqual({
      name: [
        [0, 4],
        [5, 13],
      ],
    });
  });

  it('marks the field a word matched best, not every field that holds it', () => {
    const [match] = matchRooms(
      [room('!eng:example.org', 'Engineering', { topic: 'Engineering deploys' })],
      'deploys eng'
    );

    expect(match?.marks).toEqual({ name: [[0, 3]], topic: [[12, 19]] });
  });

  it('marks letters that two typed words matched once', () => {
    const [prefix] = matchRooms([room('!create:example.org', 'Create Room')], 'create c');
    expect(prefix?.marks).toEqual({ name: [[0, 6]] });

    const [twice] = matchRooms([room('!general:example.org', 'General')], 'gen gen');
    expect(twice?.marks).toEqual({ name: [[0, 3]] });
  });

  it('marks nothing in a field that is a list', () => {
    const [match] = matchRooms(
      [room('!eng:example.org', 'Engineering', { parentNames: ['Platform'] })],
      'platform'
    );

    expect(match?.marks).toEqual({});
  });

  it('gives no marks and no score without text', () => {
    expect(matchRooms([room('!a:example.org', 'General')], '')).toEqual([
      { item: expect.objectContaining({ id: '!a:example.org' }), score: 0, marks: {} },
    ]);
  });

  it('keeps rows nothing matches after the others, in their order, when asked', () => {
    const items = [
      room('!x:example.org', 'Xylophone'),
      room('!gen:example.org', 'General'),
      room('!y:example.org', 'Yacht'),
    ];

    expect(ids(matchRooms(items, 'gen', true).map(({ item }) => item))).toEqual([
      '!gen:example.org',
      '!x:example.org',
      '!y:example.org',
    ]);
    expect(matchRooms(items, 'gen', true)[1]?.score).toBe(0);
  });

  it('keeps equal rows in their order, and the order itself without text, when asked', () => {
    const items = [room('!z:example.org', 'Team'), room('!a:example.org', 'Team')];

    expect(ids(matchRooms(items, 'team').map(({ item }) => item))).toEqual([
      '!a:example.org',
      '!z:example.org',
    ]);
    expect(ids(matchRooms(items, 'team', true).map(({ item }) => item))).toEqual([
      '!z:example.org',
      '!a:example.org',
    ]);
    expect(ids(matchRooms(items, '', true).map(({ item }) => item))).toEqual([
      '!z:example.org',
      '!a:example.org',
    ]);
  });

  it('scores a name that only starts with the typed words under one that is them', () => {
    const [longer, exact] = [
      matchRooms([room('!a:example.org', 'Url Preview in Encrypted Room')], 'url preview'),
      matchRooms([room('!b:example.org', 'Url Preview')], 'url preview'),
    ];

    expect(exact[0]?.score).toBe(100);
    expect(longer[0]?.score).toBeLessThan(100);
  });

  it('ranks a room named by the typed text above one whose alias starts with it', () => {
    const items = [
      room('!alias:example.org', 'Engineering Platform', {
        canonicalAlias: '#eng-platform:example.org',
        sortRank: 1,
      }),
      room('!named:example.org', 'Engineering', { sortRank: 2 }),
    ];

    expect(ids(matchRooms(items, 'eng').map(({ item }) => item))).toEqual([
      '!named:example.org',
      '!alias:example.org',
    ]);
  });

  it('scores a name that is the typed text 100', () => {
    expect(matchRooms([room('!a:example.org', 'Design System')], 'design system')[0]?.score).toBe(
      100
    );
  });
});
