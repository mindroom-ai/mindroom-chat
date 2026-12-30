import React from 'react';
import { act, create, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RecallIndex, type RecallQuery } from '../search/recallIndex';
import { recallTargetKey } from '../search/recallSources';
import type { ThreadSummaryInfo } from '../matrix/protocol/threadSummary';
import type { CommandPaletteSource } from './commandPaletteItems';
import { CommandPalette } from './CommandPalette';
import { CommandPaletteList, type CommandPaletteListSection } from './CommandPaletteList';
import {
  COMMAND_PALETTE_MESSAGE_SEARCH_DELAY_MS,
  type CommandPaletteMessages,
  useSettledText,
} from './useCommandPaletteMessages';
import type { CommandPalettePeople } from './useCommandPalettePeople';

const { matchCommandPaletteSectionCalls } = vi.hoisted(() => ({
  matchCommandPaletteSectionCalls: vi.fn(),
}));

vi.mock('../lib/user-agent', () => ({
  isMacOS: () => false,
  isIOS: () => false,
}));

vi.mock('./commandPaletteSearch', async () => {
  const actual =
    await vi.importActual<typeof import('./commandPaletteSearch')>('./commandPaletteSearch');

  return {
    ...actual,
    matchCommandPaletteSection: vi.fn((options) => {
      matchCommandPaletteSectionCalls(options);
      return actual.matchCommandPaletteSection(options);
    }),
  };
});

vi.mock('folds', async (importOriginal) => {
  const reactModule = await import('react');
  return {
    ...(await importOriginal<typeof import('folds')>()),
    Box: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) =>
      reactModule.createElement('div', props, children),
    Icon: ({ src, ...props }: React.HTMLAttributes<HTMLSpanElement> & { src?: string }) =>
      reactModule.createElement('span', { ...props, 'data-icon-src': src }),
    IconButton: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
      reactModule.createElement('button', props, children),
    Input: ({
      before,
      after,
      size: _size,
      radii: _radii,
      ...props
    }: Omit<React.ComponentPropsWithRef<'input'>, 'size'> & {
      before?: React.ReactNode;
      after?: React.ReactNode;
      size?: string;
      radii?: string;
    }) =>
      reactModule.createElement(
        'div',
        null,
        before,
        reactModule.createElement('input', props),
        after
      ),
    Scroll: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) =>
      reactModule.createElement('div', { 'data-testid': 'scroll', ...props }, children),
    Text: ({ children }: { children: React.ReactNode }) =>
      reactModule.createElement('span', null, children),
    Avatar: ({ children }: { children: React.ReactNode }) =>
      reactModule.createElement('span', { 'data-avatar': true }, children),
    AvatarImage: (props: React.ImgHTMLAttributes<HTMLImageElement>) =>
      reactModule.createElement('img', props),
    AvatarFallback: ({ children }: { children: React.ReactNode }) =>
      reactModule.createElement('span', null, children),
    Line: () => reactModule.createElement('hr'),
    Spinner: () => reactModule.createElement('span', { 'data-spinner': true }),
    Icons: {
      ChevronLeft: 'chevron-left',
      Cross: 'cross',
      Terminal: 'terminal',
      Message: 'message',
      Hash: 'hash',
      Space: 'space',
      User: 'user',
      Search: 'search',
      RecentClock: 'recent-clock',
    },
  };
});

vi.mock('../i18n/useRelativeTime', () => ({
  useRelativeTime: () => '2h',
}));

vi.mock('./CommandPalette.css', () => ({
  Palette: 'Palette',
  Search: 'Search',
  Input: 'Input',
  PageChip: 'PageChip',
  PageChipTitle: 'PageChipTitle',
  Tabs: 'Tabs',
  Tab: 'Tab',
  Results: 'Results',
  Group: 'Group',
  GroupTitle: 'GroupTitle',
  GroupCount: 'GroupCount',
  SubGroupTitle: 'SubGroupTitle',
  SubGroupDivider: 'SubGroupDivider',
  Row: 'Row',
  RowIcon: 'RowIcon',
  RowAvatar: 'RowAvatar',
  RowText: 'RowText',
  RowHeading: 'RowHeading',
  RowTitle: 'RowTitle',
  RowPlace: 'RowPlace',
  RowTime: 'RowTime',
  Tag: 'Tag',
  Match: 'Match',
  TitleMatch: 'TitleMatch',
  Note: 'Note',
  RowDescription: 'RowDescription',
  RowEnter: 'RowEnter',
  RowEnd: 'RowEnd',
  RowState: 'RowState',
  Key: 'Key',
  Footer: 'Footer',
  KeyboardHints: 'KeyboardHints',
  Hint: 'Hint',
  Empty: 'Empty',
  EmptyTitle: 'EmptyTitle',
  EmptyDescription: 'EmptyDescription',
}));

const getInput = (renderer: ReturnType<typeof create>) => renderer.root.findByType('input');
const getOptions = (renderer: ReturnType<typeof create>) =>
  renderer.root.findAll((node) => node.props.role === 'option');

const FIXTURE_ACTIONS: CommandPaletteSource['actions'] = [
  {
    id: 'action-settings',
    kind: 'action',
    title: 'Open Settings',
    description: 'Shared settings modal',
    keywords: ['preferences'],
    sortRank: 30,
  },
  {
    id: 'action-home',
    kind: 'action',
    title: 'Go Home',
    description: 'Jump back to the home view',
    keywords: ['home'],
    sortRank: 20,
  },
  {
    id: 'action-theme',
    kind: 'action',
    title: 'Toggle Theme',
    description: 'Switch between light and dark',
    keywords: ['theme', 'appearance'],
    sortRank: 10,
  },
  { id: 'page-theme', kind: 'action', title: 'Theme', page: 'theme', sortRank: 5 },
];

// The rows only typed text finds, and the Theme page's choices, each with a spy to choose it.
// What the pages' rows show for a look now, in order: each row adds its ID and takes it out.
const previewed: string[] = [];
const choice = (id: string, title: string, current: boolean, sortRank: number) => ({
  id,
  kind: 'action' as const,
  title,
  current,
  sortRank,
  onSelect: vi.fn(),
  preview: () => {
    previewed.push(id);
    return () => {
      previewed.splice(previewed.indexOf(id), 1);
    };
  },
});
const LIGHT = choice('theme:light', 'Light', false, 3);
const DARK = choice('theme:dark', 'Dark', true, 2);
const DRACULA = choice('theme:dracula', 'Dracula', false, 1);
const MARKDOWN = {
  id: 'setting:markdown',
  kind: 'action' as const,
  title: 'Markdown Formatting',
  state: 'on' as const,
  keepOpen: true,
  onSelect: vi.fn(),
};
const VIEW_SWITCH = {
  id: 'room-command:viewSwitch',
  kind: 'action' as const,
  title: 'Compact view',
  state: 'on' as const,
  onSelect: vi.fn(),
};

const FIXTURE_SOURCE: CommandPaletteSource = {
  actions: FIXTURE_ACTIONS,
  commands: [MARKDOWN, LIGHT, DARK, DRACULA],
  pages: {
    theme: { title: 'Theme', items: [LIGHT, DARK, DRACULA] },
    'message-layout': { title: 'Message Layout', items: [] },
    language: { title: 'App Language', items: [] },
  },
  rooms: [
    {
      id: '!general:example.org',
      kind: 'room',
      name: 'General',
      topic: 'Team chat',
      parentNames: ['MindRoom'],
      sortRank: 30,
      boost: 30,
    },
    {
      id: '!product:example.org',
      kind: 'room',
      name: 'Product',
      topic: 'Roadmap planning',
      parentNames: ['MindRoom'],
      sortRank: 20,
      boost: 20,
    },
    {
      id: '!space:example.org',
      kind: 'space',
      name: 'Engineering Space',
      topic: 'Nested engineering rooms',
      sortRank: 10,
      boost: 10,
    },
  ],
  getUsers: vi.fn<CommandPaletteSource['getUsers']>(() => [
    {
      id: '@alice:example.org',
      kind: 'user',
      displayName: 'Alice',
      userId: '@alice:example.org',
      localpart: 'alice',
      dmRoomName: 'Alice DM',
      sortRank: 30,
      boost: 30,
    },
    {
      id: '@bob:example.org',
      kind: 'user',
      displayName: 'Bob',
      userId: '@bob:example.org',
      localpart: 'bob',
      dmRoomName: 'Bob DM',
      sortRank: 20,
      boost: 20,
    },
  ]),
  threads: [
    {
      id: recallTargetKey('title', '!general:example.org', '$thread-incident'),
      kind: 'thread',
      roomId: '!general:example.org',
      threadId: '$thread-incident',
      summaryText: 'Investigate login incident',
      roomName: 'General',
      participantNames: ['Alice', 'Bob'],
      tags: ['urgent'],
      sortRank: 30,
      boost: 30,
    },
    {
      id: '$thread-release',
      kind: 'thread',
      roomId: '!product:example.org',
      threadId: '$thread-release',
      summaryText: 'Ship release checklist',
      roomName: 'Product',
      participantNames: ['Carmen'],
      tags: ['release'],
      sortRank: 20,
      boost: 20,
    },
  ],
};

// What the server search reports; tests change it and render again to deliver results.
const messageState: { current: CommandPaletteMessages } = {
  current: {
    status: 'idle',
    items: [],
    encryptedRooms: false,
    openSearchPage: vi.fn(),
  },
};
const useMessages = vi.fn((text: RecallQuery, enabled: boolean): CommandPaletteMessages => {
  void text;
  void enabled;
  return messageState.current;
});

const expectMessageQuery = (text: string, enabled: boolean) => {
  expect(useMessages).toHaveBeenLastCalledWith(
    expect.objectContaining({ text }),
    enabled,
    expect.objectContaining({ localRoomIds: ['!general:example.org', '!product:example.org'] })
  );
};

const setMessages = (change: Partial<CommandPaletteMessages>) => {
  messageState.current = { ...messageState.current, ...change };
};

const hit = (n: number) => ({
  id: `message:!general:example.org:$hit${n}`,
  kind: 'message' as const,
  senderName: 'Alice',
  roomName: 'General',
  snippet: `walrus sighting number ${n}`,
  highlights: ['walrus'],
  timestamp: 1_700_000_000_000 + n,
});
const messageHit = (n: number) => ({ ...hit(n), onSelect: vi.fn() });
const downloadedHit = (n: number) => ({ ...hit(n), openRecall: vi.fn(async () => true) });

// What the user directory reports, changed the same way.
const peopleState: { current: CommandPalettePeople } = { current: { status: 'idle', items: [] } };
const usePeople = vi.fn((text: string, enabled: boolean): CommandPalettePeople => {
  void text;
  void enabled;
  return peopleState.current;
});

const setPeople = (change: Partial<CommandPalettePeople>) => {
  peopleState.current = { ...peopleState.current, ...change };
};

/** Someone only the server knows, who has no direct chat with the account yet. */
const serverPerson = (
  name: string,
  change: Partial<CommandPalettePeople['items'][number]> = {}
) => {
  const localpart = name.toLowerCase();
  return {
    id: `user:@${localpart}:example.org`,
    kind: 'user' as const,
    displayName: name,
    userId: `@${localpart}:example.org`,
    localpart,
    startChat: vi.fn(async () => undefined),
    ...change,
  };
};

beforeEach(() => {
  messageState.current = {
    status: 'idle',
    items: [],
    encryptedRooms: false,
    openSearchPage: vi.fn(),
  };
  useMessages.mockClear();
  peopleState.current = { status: 'idle', items: [] };
  usePeople.mockClear();
  for (const row of [LIGHT, DARK, DRACULA, MARKDOWN, VIEW_SWITCH]) row.onSelect.mockClear();
});

const paletteElement = (props: Partial<React.ComponentProps<typeof CommandPalette>> = {}) =>
  React.createElement(CommandPalette, {
    requestClose: vi.fn(),
    source: FIXTURE_SOURCE,
    useMessages,
    usePeople,
    ...props,
  });

const palettes: ReturnType<typeof create>[] = [];
afterEach(() => act(() => palettes.splice(0).forEach((palette) => palette.unmount())));

const renderPalette = (props: Partial<React.ComponentProps<typeof CommandPalette>> = {}) => {
  let renderer!: ReturnType<typeof create>;
  act(() => {
    renderer = create(paletteElement(props));
  });
  palettes.push(renderer);
  return renderer;
};

const type = async (renderer: ReturnType<typeof create>, value: string) =>
  act(async () => getInput(renderer).props.onChange({ currentTarget: { value } }));

// A key in the field, with the caret at `caret` (default: the end of the text).
const press = async (
  renderer: ReturnType<typeof create>,
  key: string,
  {
    caret,
    shiftKey = false,
    repeat = false,
  }: { caret?: number; shiftKey?: boolean; repeat?: boolean } = {}
) => {
  const value: string = getInput(renderer).props.value;
  const at = caret ?? value.length;
  const event = {
    key,
    shiftKey,
    repeat,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    currentTarget: { value, selectionStart: at, selectionEnd: at, closest: () => null },
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
  await act(async () => getInput(renderer).props.onKeyDown(event));
  return event;
};

const getTabs = (renderer: ReturnType<typeof create>) =>
  renderer.root.findAll((node) => node.type === 'button' && node.props.role === 'tab');
const selectedTab = (renderer: ReturnType<typeof create>) =>
  getTabs(renderer).find((tab) => tab.props['aria-selected'])?.props['data-tab'];
const selectedId = (renderer: ReturnType<typeof create>) =>
  getOptions(renderer).find((option) => option.props['aria-selected'])?.props['data-item-id'];
const optionIds = (renderer: ReturnType<typeof create>) =>
  getOptions(renderer).map((option) => option.props['data-item-id']);

describe('CommandPalette', () => {
  it('shows a tab row with All, Rooms, Threads, People, Messages and Actions', () => {
    const renderer = renderPalette();
    const tablist = renderer.root.findByProps({ role: 'tablist' });
    expect(tablist.props['aria-label']).toBe('Result types');
    expect(getTabs(renderer).map((tab) => tab.children.join(''))).toEqual([
      'All',
      'Rooms',
      'Threads',
      'People',
      'Messages',
      'Actions',
    ]);
    expect(selectedTab(renderer)).toBe('all');
    const panel = renderer.root.findByProps({ role: 'tabpanel' });
    const allTab = getTabs(renderer)[0];
    expect(panel.props['aria-labelledby']).toBe(allTab?.props.id);
    expect(allTab?.props['aria-controls']).toBe(panel.props.id);
  });

  it('opens on the tab it is given, such as Messages from the search shortcut', () => {
    const renderer = renderPalette({ initialTab: 'messages' });
    expect(selectedTab(renderer)).toBe('messages');
    expectMessageQuery('', true);
    expect(JSON.stringify(renderer.toJSON())).toContain(
      'Type to search messages in all your rooms.'
    );
  });

  it('switches tabs with Tab and Shift+Tab and keeps focus in the field', async () => {
    const renderer = renderPalette();
    await type(renderer, 'gen');
    const tab = await press(renderer, 'Tab', { caret: 1 });
    expect(selectedTab(renderer)).toBe('rooms');
    expect(tab.preventDefault).toHaveBeenCalled();
    // The dialog's focus containment must not see the key.
    expect(tab.stopPropagation).toHaveBeenCalled();
    await press(renderer, 'Tab', { shiftKey: true });
    await press(renderer, 'Tab', { shiftKey: true });
    expect(selectedTab(renderer)).toBe('actions');
    expect(getInput(renderer).props.value).toBe('gen');
  });

  it('switches tabs with the arrows while the query is empty', async () => {
    const renderer = renderPalette();
    await press(renderer, 'ArrowRight');
    await press(renderer, 'ArrowRight');
    expect(selectedTab(renderer)).toBe('threads');
    await press(renderer, 'ArrowLeft');
    expect(selectedTab(renderer)).toBe('rooms');
  });

  it('moves the caret with left in the middle of typed text instead of switching', async () => {
    const renderer = renderPalette();
    await type(renderer, 'General');
    const left = await press(renderer, 'ArrowLeft', { caret: 3 });
    expect(selectedTab(renderer)).toBe('all');
    expect(left.preventDefault).not.toHaveBeenCalled();
    await press(renderer, 'ArrowRight', { caret: 0 });
    expect(selectedTab(renderer)).toBe('all');
    // At the edges of the text the arrows switch.
    await press(renderer, 'ArrowRight', { caret: 7 });
    expect(selectedTab(renderer)).toBe('rooms');
    await press(renderer, 'ArrowLeft', { caret: 0 });
    expect(selectedTab(renderer)).toBe('all');
  });

  it('switches with the arrows after the up or down arrow, until the text is edited', async () => {
    const renderer = renderPalette();
    await type(renderer, 'e');
    await press(renderer, 'ArrowDown');
    await press(renderer, 'ArrowLeft', { caret: 0 });
    await press(renderer, 'ArrowLeft', { caret: 1 });
    expect(selectedTab(renderer)).toBe('messages');
    await press(renderer, 'ArrowRight', { caret: 0 });
    expect(selectedTab(renderer)).toBe('actions');
    await press(renderer, 'x');
    await press(renderer, 'ArrowLeft', { caret: 1 });
    expect(selectedTab(renderer)).toBe('actions');
  });

  it('switches tabs by click without losing the search text', async () => {
    const renderer = renderPalette();
    await type(renderer, 'General');
    const roomsTab = getTabs(renderer).find((tab) => tab.props['data-tab'] === 'rooms');
    await act(async () => roomsTab?.props.onClick());
    expect(getInput(renderer).props.value).toBe('General');
    expect(selectedTab(renderer)).toBe('rooms');
    expect(getOptions(renderer).every((option) => option.props['data-kind'] === 'room')).toBe(true);
  });

  it('lists spaces, marked as spaces, on the Rooms tab', async () => {
    const renderer = renderPalette({ initialTab: 'rooms' });
    const kinds = getOptions(renderer).map((option) => option.props['data-kind']);
    expect(kinds).toEqual(['room', 'room', 'space']);
  });

  it('keeps spaces out of the starter rooms on All, below the threads', async () => {
    const renderer = renderPalette({
      source: {
        ...FIXTURE_SOURCE,
        rooms: FIXTURE_SOURCE.rooms.map((room) =>
          room.kind === 'space' ? { ...room, sortRank: 99 } : room
        ),
      },
    });
    const kinds = getOptions(renderer).map((option) => option.props['data-kind']);
    expect(kinds.indexOf('room')).toBeGreaterThan(kinds.lastIndexOf('thread'));
    expect(
      getOptions(renderer).find((option) => option.props['data-kind'] === 'room')?.props[
        'data-item-id'
      ]
    ).toBe('!general:example.org');
    expect(getOptions(renderer).some((option) => option.props['data-kind'] === 'space')).toBe(
      false
    );
    await type(renderer, 'Engineering');
    expect(getOptions(renderer)[0]?.props['data-kind']).toBe('space');
  });

  it('renders the starter sections for an empty query, threads first and no messages', () => {
    vi.mocked(FIXTURE_SOURCE.getUsers).mockClear();
    const renderer = renderPalette();
    const groups = renderer.root.findAll(
      (node) => node.props.role === 'group' && node.props['data-section']
    );
    expect(groups.map((group) => group.props['data-section'])).toEqual([
      'threads',
      'rooms',
      'actions',
      'users',
    ]);
    expect(getOptions(renderer)[0]?.props['data-selected']).toBe(true);
    expect(FIXTURE_SOURCE.getUsers).toHaveBeenCalledWith({
      exhaustive: false,
      includeRelatedRooms: false,
    });
  });

  it('shows the top few of each section on All and the rest on its own tab', async () => {
    const actions = Array.from({ length: 6 }, (_, n) => ({
      id: `action-${n}`,
      kind: 'action' as const,
      title: `Action ${n}`,
      sortRank: 10 - n,
    }));
    const renderer = renderPalette({ source: { ...FIXTURE_SOURCE, actions } });
    expect(optionIds(renderer).filter((id) => id.startsWith('action-'))).toHaveLength(3);
    await press(renderer, 'Tab', { shiftKey: true });
    expect(selectedTab(renderer)).toBe('actions');
    expect(optionIds(renderer)).toHaveLength(6);
  });

  it('asks People for related-room users on its tab and for any typed search', async () => {
    vi.mocked(FIXTURE_SOURCE.getUsers).mockClear();
    const renderer = renderPalette({ initialTab: 'users' });
    expect(FIXTURE_SOURCE.getUsers).toHaveBeenLastCalledWith({
      exhaustive: false,
      includeRelatedRooms: true,
    });
    await type(renderer, 'ali');
    expect(FIXTURE_SOURCE.getUsers).toHaveBeenLastCalledWith({
      exhaustive: true,
      includeRelatedRooms: true,
    });
    expect(getOptions(renderer).map((option) => option.props['data-kind'])).toEqual(['user']);
  });

  it('only searches the active section on a single-section tab', async () => {
    const renderer = renderPalette({ initialTab: 'users' });
    matchCommandPaletteSectionCalls.mockClear();
    await type(renderer, 'alice');
    expect(matchCommandPaletteSectionCalls).toHaveBeenCalledTimes(1);
    expect(
      matchCommandPaletteSectionCalls.mock.calls[0]?.[0]?.items.every(
        (item: { kind: string }) => item.kind === 'user'
      )
    ).toBe(true);
  });

  it('asks the server only while messages are on screen', async () => {
    const renderer = renderPalette();
    await type(renderer, 'walrus');
    expectMessageQuery('walrus', true);
    await press(renderer, 'Tab');
    expectMessageQuery('walrus', false);
    await press(renderer, 'Tab', { shiftKey: true });
    await press(renderer, 'Tab', { shiftKey: true });
    await press(renderer, 'Tab', { shiftKey: true });
    expect(selectedTab(renderer)).toBe('messages');
    expectMessageQuery('walrus', true);
    await type(renderer, '');
    expectMessageQuery('', true);
  });

  it('shows local results at once, with a spinner beside Messages', async () => {
    const renderer = renderPalette();
    setMessages({ status: 'loading' });
    await type(renderer, 'e');
    const sections = renderer.root
      .findAll((node) => node.props.role === 'group' && node.props['data-section'])
      .map((group) => group.props['data-section']);
    expect(sections.at(-1)).toBe('messages');
    expect(sections.length).toBeGreaterThan(1);
    const loading = renderer.root.findByProps({ 'data-section': 'messages' });
    expect(loading.findAllByProps({ 'data-spinner': true })).toHaveLength(1);
    expect(
      getOptions(renderer).filter((option) => option.props['data-kind'] === 'message')
    ).toHaveLength(0);
  });

  it('keeps the highlighted row and the rows above it when message results arrive', async () => {
    const renderer = renderPalette();
    setMessages({ status: 'loading' });
    await type(renderer, 'e');
    await press(renderer, 'ArrowDown');
    const highlighted = selectedId(renderer);
    const before = optionIds(renderer);
    expect(highlighted).toBe(before[1]);

    setMessages({ status: 'done', items: [messageHit(1), messageHit(2)] });
    await act(async () => renderer.update(paletteElement()));

    expect(selectedId(renderer)).toBe(highlighted);
    expect(optionIds(renderer).slice(0, before.length)).toEqual(before);
    expect(optionIds(renderer).slice(before.length)).toEqual([
      'message:!general:example.org:$hit1',
      'message:!general:example.org:$hit2',
      'search-page',
    ]);
  });

  it('highlights the first hit when results arrive on an empty Messages tab', async () => {
    const requestClose = vi.fn();
    const props = { initialTab: 'messages' as const, requestClose };
    const renderer = renderPalette(props);
    setMessages({ status: 'loading' });
    await type(renderer, 'walrus');
    expect(getOptions(renderer)).toHaveLength(0);
    expect(getInput(renderer).props['aria-activedescendant']).toBeUndefined();

    setMessages({ status: 'done', items: [messageHit(1), messageHit(2)] });
    await act(async () => renderer.update(paletteElement(props)));
    expect(selectedId(renderer)).toBe('message:!general:example.org:$hit1');
    await press(renderer, 'Enter');
    expect(messageState.current.items[0]?.onSelect).toHaveBeenCalledOnce();
    expect(requestClose).toHaveBeenCalledOnce();
  });

  it('lists a thread once on a tab: All drops its title hit beside its row, Messages keeps it', async () => {
    const title = {
      ...messageHit(1),
      snippet: 'Investigate login incident',
      id: recallTargetKey('title', '!general:example.org', '$thread-incident'),
    };
    // Someone saying the same words is a message, never folded into the thread.
    const said = {
      ...messageHit(2),
      snippet: 'Investigate login incident',
      id: recallTargetKey('message', '!general:example.org', '$hit2'),
    };
    setMessages({ status: 'done', items: [title, said] });
    const all = renderPalette();
    await type(all, 'login incident');
    expect(optionIds(all).filter((id) => id.includes('incident') || id === said.id)).toEqual([
      recallTargetKey('title', '!general:example.org', '$thread-incident'),
      said.id,
    ]);
    const messages = renderPalette({ initialTab: 'messages' });
    await type(messages, 'login incident');
    expect(optionIds(messages)).toEqual([title.id, said.id, 'search-page']);
  });

  it('keeps independent local replies and only removes displayed server duplicates', async () => {
    const reply = { ...messageHit(1), id: 'reply-1' };
    const other = { ...messageHit(2), id: 'reply-2' };
    const openRecall = vi.fn(async () => false);
    const requestClose = vi.fn();
    setMessages({ status: 'done', items: [reply, other] });
    const renderer = renderPalette({
      initialTab: 'messages',
      requestClose,
      useRecall: ({ text }) =>
        text
          ? {
              items: [{ ...reply, openRecall }],
            }
          : undefined,
    });
    await type(renderer, 'walrus');
    expect(optionIds(renderer)).toEqual([reply.id, other.id, 'search-page']);
    await press(renderer, 'Enter');
    expect(openRecall).toHaveBeenCalledOnce();
    expect(requestClose).not.toHaveBeenCalled();
    expect(selectedId(renderer)).toBe(reply.id);
    await press(renderer, 'ArrowDown');
    await press(renderer, 'Enter');
    expect(other.onSelect).toHaveBeenCalledOnce();
    expect(requestClose).toHaveBeenCalledOnce();
  });

  const serverTitle = 'Harbor checklist';
  const localExcerpt = 'Notes from the pier';
  it.each([
    ['uses the server thread for a local room hit', undefined, serverTitle, serverTitle],
    ['uses an untitled server thread for a local room hit', undefined, '', 'Thread'],
    ['uses the server title for an untitled local thread', '', serverTitle, serverTitle],
    ['uses the server title over a local excerpt', localExcerpt, serverTitle, serverTitle],
    ['keeps the local row when both labels are empty', '', '', 'Thread'],
    ['keeps the local label when the server lacks a title', localExcerpt, '', localExcerpt],
    ['keeps the local row when the server knows no thread', localExcerpt, undefined, localExcerpt],
  ])('%s without moving the highlighted row', async (_case, localName, serverName, label) => {
    const local = {
      ...downloadedHit(1),
      threadName: localName,
      recallRank: { key: hit(1).id, start: 0, tier: 4, score: 0, ts: 1 },
    };
    const ahead = {
      ...downloadedHit(2),
      recallRank: { ...local.recallRank, key: hit(2).id, tier: 5, ts: 2 },
    };
    const server = {
      ...messageHit(1),
      threadName: serverName,
      snippet: 'Server preview of the walrus',
      recallRank: { ...local.recallRank, tier: 5, ts: 3 },
    };
    setMessages({ status: 'loading' });
    const props = {
      initialTab: 'messages' as const,
      useRecall: ({ text }: RecallQuery) => (text ? { items: [local, ahead] } : undefined),
    };
    const view = renderPalette(props);
    await type(view, 'walrus');
    expect(optionIds(view)).toEqual([ahead.id, local.id]);
    await press(view, 'ArrowDown');
    expect(selectedId(view)).toBe(local.id);

    setMessages({ status: 'done', items: [server] });
    await act(async () => view.update(paletteElement(props)));
    expect(optionIds(view)).toEqual([ahead.id, local.id, 'search-page']);
    expect(selectedId(view)).toBe(local.id);
    expect(
      getOptions(view)[1]!
        .findAllByType('bdi')
        .map(({ children }) => children)
    ).toContainEqual([label]);
    const fromServer = localName === undefined;
    const sections: CommandPaletteListSection[] =
      view.root.findByType(CommandPaletteList).props.sections;
    const row = sections
      .find(({ id }) => id === 'messages')
      ?.items.find(({ id }) => id === local.id);
    const { snippet, recallRank } = fromServer ? server : local;
    expect(row).toMatchObject({ snippet, recallRank });
    await press(view, 'Enter');
    expect(server.onSelect).toHaveBeenCalledTimes(fromServer ? 1 : 0);
    expect(local.openRecall).toHaveBeenCalledTimes(fromServer ? 0 : 1);
  });

  it('counts the matching reply once across history and server', async () => {
    const reply = { ...messageHit(1), threadName: 'Quarterly checklist', id: 'reply-1' };
    setMessages({ status: 'done', items: [reply] });
    const renderer = renderPalette({
      initialTab: 'messages',
      useRecall: ({ text }) =>
        text
          ? {
              items: [reply],
            }
          : undefined,
    });
    await type(renderer, 'walrus');
    expect(optionIds(renderer)).toEqual([reply.id, 'search-page']);
    expect(renderer.root.findByProps({ role: 'status' }).children).toEqual(['1 result']);
    const row = getOptions(renderer)[0]!;
    expect(row.findAllByType('bdi').map(({ children }) => children)).toContainEqual([
      'Quarterly checklist',
    ]);
  });

  it.each(['all', 'messages'] as const)(
    'ranks a server-only phrase before 25 history rivals on %s',
    async (initialTab) => {
      const phrase = {
        ...messageHit(0),
        id: 'phrase',
        recallRank: { key: 'phrase', start: 0, tier: 4, score: 0, ts: 1 },
      };
      const items = Array.from({ length: 25 }, (_, i) => ({
        ...messageHit(i + 1),
        id: `history:${i}`,
        recallRank: { key: `history:${i}`, start: 0, tier: 3, score: 0, ts: i + 2 },
      }));
      setMessages({ status: 'done', items: [phrase] });
      const renderer = renderPalette({
        initialTab,
        useRecall: ({ text }) => (text ? { items } : undefined),
      });
      await type(renderer, 'blue spark');
      expect(optionIds(renderer)[0]).toBe(phrase.id);
      await press(renderer, 'Enter');
      expect(phrase.onSelect).toHaveBeenCalledOnce();
    }
  );

  it('does not report no exact match with a downloaded phrase', async () => {
    const found = {
      ...messageHit(1),
      snippet: 'blue spark',
      recallRank: { key: 'phrase', start: 0, tier: 4, score: 0, ts: 1 },
    };
    setMessages({ status: 'done' });
    const renderer = renderPalette({
      initialTab: 'messages',
      useRecall: ({ text }) => (text ? { items: [found], ready: true } : undefined),
    });
    await type(renderer, '"blue spark"');
    expect(optionIds(renderer)).toContain(found.id);
    expect(renderer.root.findAllByProps({ 'data-note': 'messages-note' })).toHaveLength(0);
  });

  it('reports no results beside the link to full search', async () => {
    setMessages({ status: 'done' });
    const renderer = renderPalette({ initialTab: 'messages' });
    await type(renderer, 'walrus');
    expect(renderer.root.findByProps({ 'data-note': 'messages-note' }).children.join('')).toMatch(
      /no results/i
    );
    expect(optionIds(renderer)).toEqual(['search-page']);
  });

  it.each(['done', 'error'] as const)(
    'opens full search on Enter when Messages settles %s without a hit',
    async (status) => {
      const requestClose = vi.fn();
      const props = { initialTab: 'messages' as const, requestClose };
      setMessages({ status: 'loading' });
      const renderer = renderPalette(props);
      await type(renderer, ' walrus ');
      await press(renderer, 'Enter');
      expect(requestClose).not.toHaveBeenCalled();
      setMessages({ status });
      await act(async () => renderer.update(paletteElement(props)));
      await press(renderer, 'Enter');
      expect(messageState.current.openSearchPage).toHaveBeenCalledExactlyOnceWith('walrus');
      expect(requestClose).toHaveBeenCalledOnce();
    }
  );

  it.each([false, true])('pins See all results only when chosen (%s)', async (chosen) => {
    const reply = downloadedHit(1);
    let items: (typeof reply)[] = [];
    const props = { initialTab: 'messages' as const, useRecall: () => ({ items }) };
    setMessages({ status: 'done' });
    const renderer = renderPalette(props);
    await type(renderer, 'walrus');
    expect(selectedId(renderer)).toBe('search-page');
    if (chosen) await press(renderer, 'ArrowDown');
    items = [reply];
    await act(async () => renderer.update(paletteElement(props)));
    expect(selectedId(renderer)).toBe(chosen ? 'search-page' : reply.id);
    await press(renderer, 'Enter');
    if (chosen) expect(messageState.current.openSearchPage).toHaveBeenCalledWith('walrus');
    else expect(reply.openRecall).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'gives Related Enter unless See all results was chosen (%s)',
    async (chosen) => {
      const reply = { ...downloadedHit(1), related: true };
      let items: (typeof reply)[] = [];
      const props = { initialTab: 'messages' as const, useRecall: () => ({ items, ready: true }) };
      setMessages({ status: 'done' });
      const renderer = renderPalette(props);
      await type(renderer, 'walrus');
      expect(optionIds(renderer)).toEqual(['search-page']);
      expect(selectedId(renderer)).toBe('search-page');
      if (chosen) await press(renderer, 'ArrowDown');

      items = [reply];
      await act(async () => renderer.update(paletteElement(props)));
      expect(optionIds(renderer)).toEqual(['search-page', reply.id]);
      expect(selectedId(renderer)).toBe(chosen ? 'search-page' : reply.id);
      await press(renderer, 'Enter');
      if (chosen) expect(messageState.current.openSearchPage).toHaveBeenCalledOnce();
      else expect(reply.openRecall).toHaveBeenCalledOnce();
    }
  );

  it('does not open full message search from an empty Threads query result', async () => {
    setMessages({ status: 'done' });
    const renderer = renderPalette({ initialTab: 'threads' });
    await type(renderer, 'walrus');
    await press(renderer, 'Enter');
    expect(selectedId(renderer)).toBeUndefined();
    expectMessageQuery('walrus', false);
    expect(messageState.current.openSearchPage).not.toHaveBeenCalled();
  });

  it('ends the messages with See all results, which opens the search page', async () => {
    const requestClose = vi.fn();
    const renderer = renderPalette({ initialTab: 'messages', requestClose });
    setMessages({ status: 'done', items: [messageHit(1)] });
    await type(renderer, ' walrus ');
    expect(optionIds(renderer).at(-1)).toBe('search-page');
    // The count in the footer leaves out See all results.
    expect(renderer.root.findByProps({ role: 'status' }).children).toEqual(['1 result']);
    await press(renderer, 'ArrowUp');
    await press(renderer, 'Enter');
    expect(messageState.current.openSearchPage).toHaveBeenCalledWith('walrus');
    expect(requestClose).toHaveBeenCalledOnce();
  });

  it('shows a search error as one quiet line and keeps the other results', async () => {
    const renderer = renderPalette();
    setMessages({ status: 'error' });
    await type(renderer, 'General');
    expect(renderer.root.findByProps({ 'data-note': 'messages-note' }).children).toContain(
      'Search failed. Try again.'
    );
    expect(optionIds(renderer)[0]).toBe('!general:example.org');
  });

  it.each([
    ['recall.partial', 'Some older messages are searchable only after a room download.', false],
    ['recall.missingKeys', 'Some messages are waiting for encryption keys.', false],
    ['recall.limited', 'History search limited on this device.', false],
    ['recall.offline', 'Showing downloaded history', true],
    ['recall.messageUnavailable', 'Message unavailable.', true],
  ] as const)(
    'shows %s with two hits and checks whether it stays with three',
    async (note, text, stays) => {
      const props = { initialTab: 'messages' as const, useRecall: () => ({ items: [], note }) };
      const renderer = renderPalette(props);
      setMessages({ status: 'done', items: [messageHit(1), messageHit(2)] });
      await type(renderer, 'walrus');
      const notes = () =>
        renderer.root.findAllByProps({ 'data-note': 'messages-note' }).map(textOf);
      expect(notes()).toEqual([text]);
      setMessages({ items: [messageHit(1), messageHit(2), messageHit(3)] });
      await act(async () => renderer.update(paletteElement(props)));
      expect(notes()).toEqual(stays ? [text] : []);
    }
  );

  it.each([
    ['done', 0, 'walrus', false, 'No results found for “walrus”'],
    ['done', 0, 'walrus', true, undefined],
    ['loading', 0, 'walrus', false, undefined],
    ['done', 2, 'walrus', false, undefined],
    ['done', 0, '"walrus"', false, 'No exact match in the first server results.'],
  ] as const)(
    'orders notes with status %s, %s hits, query %s and Recall busy=%s',
    async (status, count, query, busy, empty) => {
      const renderer = renderPalette({
        initialTab: 'messages',
        useRecall: () => ({ items: [], note: 'recall.partial', busy }),
      });
      setMessages({ status, items: Array.from({ length: count }, (_, i) => messageHit(i)) });
      await type(renderer, query);
      const reason = 'Some older messages are searchable only after a room download.';
      const notes = renderer.root.findAll(
        (node) => typeof node.type === 'string' && node.props['data-note']?.startsWith('messages-')
      );
      expect(notes.map(textOf)).toEqual(empty ? [empty, reason] : [reason]);
      expect(notes.map((node) => node.props['data-note'])).toEqual(
        empty ? ['messages-note', 'messages-reason'] : ['messages-note']
      );
    }
  );

  it('says that encrypted rooms are not searched only when the user is in some', async () => {
    const renderer = renderPalette({ initialTab: 'messages' });
    expect(renderer.root.findAllByProps({ 'data-note': 'encrypted' })).toHaveLength(0);
    setMessages({ encryptedRooms: true });
    await type(renderer, 'walrus');
    expect(renderer.root.findByProps({ 'data-note': 'messages-note' }).children).toContain(
      "The server can't search encrypted rooms."
    );
  });

  it('exposes the keyboard selection to assistive technology', async () => {
    const renderer = renderPalette();
    const input = getInput(renderer);
    expect(input.props.role).toBe('combobox');
    const list = renderer.root.findByProps({ role: 'listbox' });
    expect(input.props['aria-controls']).toBe(list.props.id);
    const selected = () => renderer.root.findByProps({ role: 'option', 'aria-selected': true });
    expect(getInput(renderer).props['aria-activedescendant']).toBe(selected().props.id);
    const firstId = selected().props.id;
    await press(renderer, 'ArrowDown');
    expect(selected().props.id).not.toBe(firstId);
    expect(getInput(renderer).props['aria-activedescendant']).toBe(selected().props.id);
  });

  it('moves the selected row with the arrows and wraps around', async () => {
    const renderer = renderPalette({ initialTab: 'rooms' });
    expect(selectedId(renderer)).toBe(optionIds(renderer)[0]);
    await press(renderer, 'ArrowDown');
    expect(selectedId(renderer)).toBe(optionIds(renderer)[1]);
    await press(renderer, 'ArrowUp');
    await press(renderer, 'ArrowUp');
    expect(selectedId(renderer)).toBe(optionIds(renderer).at(-1));
  });

  it('executes the hovered result when Enter is pressed', async () => {
    const onSelect = vi.fn();
    const renderer = renderPalette({
      source: {
        ...FIXTURE_SOURCE,
        actions: [{ id: 'hover-action', kind: 'action', title: 'Hover me', onSelect }],
      },
    });
    const row = renderer.root.findByProps({ 'data-item-id': 'hover-action' });
    await act(async () => row.props.onPointerMove({ pointerType: 'mouse' }));
    await press(renderer, 'Enter');
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it('does not execute a result while confirming composed text', async () => {
    const requestClose = vi.fn();
    const renderer = renderPalette({ requestClose });
    await act(async () =>
      getInput(renderer).props.onKeyDown({
        key: 'Enter',
        nativeEvent: { isComposing: true },
        preventDefault: vi.fn(),
      })
    );
    expect(requestClose).not.toHaveBeenCalled();
  });

  it('closes the shell when the selected item is chosen with Enter, and on Escape', async () => {
    const requestClose = vi.fn();
    const renderer = renderPalette({ requestClose });
    await press(renderer, 'Enter');
    expect(requestClose).toHaveBeenCalledTimes(1);
    await press(renderer, 'Escape');
    expect(requestClose).toHaveBeenCalledTimes(2);
  });

  it('clears a search without results back to the starter results', async () => {
    const renderer = renderPalette({ initialTab: 'actions' });
    await type(renderer, 'zxqnotfound');
    expect(getOptions(renderer)).toHaveLength(0);
    expect(getInput(renderer).props['aria-activedescendant']).toBeUndefined();
    expect(renderer.root.findAllByProps({ className: 'EmptyDescription' })).toHaveLength(1);
    const clear = renderer.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Clear search'
    );
    await act(async () => clear.props.onClick());
    expect(getInput(renderer).props.value).toBe('');
    expect(getOptions(renderer).length).toBeGreaterThan(0);
  });
});

// Every text inside a row, joined with spaces.
const textOf = (node: ReactTestInstance): string =>
  node.children.map((child) => (typeof child === 'string' ? child : textOf(child))).join(' ');

const peopleSection = (renderer: ReturnType<typeof create>) =>
  renderer.root.find((node) => node.type === 'div' && node.props['data-section'] === 'users');

// The rows and quiet lines of People, in the order they are on screen.
const peopleLines = (renderer: ReturnType<typeof create>) =>
  peopleSection(renderer)
    .findAll(
      (node) =>
        typeof node.type === 'string' && (node.props.role === 'option' || !!node.props['data-note'])
    )
    .map((node) => node.props['data-item-id'] ?? `note:${node.props['data-note']}`);

describe('CommandPalette people from the server', () => {
  it('asks the directory only while People is on screen', async () => {
    const renderer = renderPalette();
    await type(renderer, 'quentin');
    expect(usePeople).toHaveBeenLastCalledWith('quentin', true);
    await press(renderer, 'Tab');
    expect(usePeople).toHaveBeenLastCalledWith('quentin', false);
    await press(renderer, 'Tab');
    await press(renderer, 'Tab');
    expect(selectedTab(renderer)).toBe('users');
    expect(usePeople).toHaveBeenLastCalledWith('quentin', true);
  });

  it('shows local people at once and adds the server ones below without moving the highlight', async () => {
    const renderer = renderPalette({ initialTab: 'users' });
    setPeople({ status: 'loading' });
    await type(renderer, 'example');
    expect(optionIds(renderer)).toEqual(['@alice:example.org', '@bob:example.org']);
    // Only People waits, with a spinner beside its title.
    expect(peopleSection(renderer).props['aria-busy']).toBe(true);
    expect(peopleSection(renderer).findAllByProps({ 'data-spinner': true })).toHaveLength(1);
    await press(renderer, 'ArrowDown');
    expect(selectedId(renderer)).toBe('@bob:example.org');

    setPeople({ status: 'done', items: [serverPerson('Quentin'), serverPerson('Rosa')] });
    await act(async () => renderer.update(paletteElement({ initialTab: 'users' })));
    expect(optionIds(renderer)).toEqual([
      '@alice:example.org',
      '@bob:example.org',
      'user:@quentin:example.org',
      'user:@rosa:example.org',
    ]);
    expect(selectedId(renderer)).toBe('@bob:example.org');
    expect(peopleSection(renderer).props['aria-busy']).toBeUndefined();
    expect(peopleSection(renderer).findAllByProps({ 'data-spinner': true })).toHaveLength(0);
  });

  it('lists nobody twice: the server leaves out the people the palette knows', async () => {
    const renderer = renderPalette({ initialTab: 'users' });
    setPeople({ status: 'done', items: [serverPerson('Alice'), serverPerson('Quentin')] });
    await type(renderer, 'example');
    expect(optionIds(renderer)).toEqual([
      '@alice:example.org',
      '@bob:example.org',
      'user:@quentin:example.org',
    ]);
  });

  it.each(['done', 'error'] as const)(
    'appends the %s directory answer on All without moving the rows above it',
    async (status) => {
      const action = {
        id: 'action-alice-settings',
        kind: 'action' as const,
        title: 'Alice settings',
        onSelect: vi.fn(),
      };
      const reply = { ...messageHit(1), snippet: 'I asked Alice' };
      const other = serverPerson('Alison', { displayName: 'Alice Alison' });
      const props = { source: { ...FIXTURE_SOURCE, actions: [action], threads: [] } };
      setMessages({ status: 'done', items: [reply] });
      setPeople({ status: 'loading' });
      const renderer = renderPalette(props);
      await type(renderer, 'alice');
      const before = ['@alice:example.org', action.id, reply.id, 'search-page'];
      expect(optionIds(renderer)).toEqual(before);
      expect(peopleSection(renderer).props['aria-busy']).toBe(true);
      const groups = () =>
        renderer.root.findAll((node) => node.type === 'div' && node.props.role === 'group');
      expect(groups().map((group) => group.props['data-section'])).toEqual([
        'users',
        'actions',
        'messages',
      ]);
      await press(renderer, 'ArrowDown');
      expect(selectedId(renderer)).toBe(action.id);

      setPeople({ status, items: status === 'done' ? [serverPerson('Alice'), other] : [] });
      await act(async () => renderer.update(paletteElement(props)));
      expect(optionIds(renderer)).toEqual(status === 'done' ? [...before, other.id] : before);
      expect(peopleLines(renderer)).toEqual(['@alice:example.org']);
      expect(peopleSection(renderer).props['aria-busy']).toBeUndefined();
      const last = groups().at(-1)!;
      expect(last.props['data-section']).not.toBe('users');
      expect(textOf(last.findByProps({ id: last.props['aria-labelledby'] }))).toContain(
        'More people'
      );
      if (status === 'error') {
        expect(textOf(last.findByProps({ 'data-note': 'people-error' }))).toContain(
          "Couldn't search the server for people."
        );
      }
      expect(selectedId(renderer)).toBe(action.id);
      await press(renderer, 'Enter');
      expect(action.onSelect).toHaveBeenCalledOnce();
    }
  );

  it('caps the separate directory section on All, plus a Matrix ID typed in full', async () => {
    const renderer = renderPalette();
    setMessages({ status: 'done' });
    setPeople({
      status: 'done',
      items: [
        serverPerson('Quentin'),
        serverPerson('Rosa'),
        serverPerson('Sam'),
        serverPerson('Tara'),
        serverPerson('Zed', { typedId: true }),
      ],
    });
    await type(renderer, 'example');
    expect(
      getOptions(renderer)
        .filter((option) => option.props['data-kind'] === 'user')
        .map((option) => option.props['data-item-id'])
    ).toEqual([
      '@alice:example.org',
      '@bob:example.org',
      'user:@quentin:example.org',
      'user:@rosa:example.org',
      'user:@sam:example.org',
      'user:@zed:example.org',
    ]);
  });

  it('offers to message a typed Matrix ID, with the name its profile has', async () => {
    const renderer = renderPalette({ initialTab: 'users' });
    setPeople({
      status: 'done',
      items: [serverPerson('Zed', { typedId: true, displayName: 'Zed Zimmer' })],
    });
    await type(renderer, '@zed:example.org');
    const row = renderer.root.findByProps({
      role: 'option',
      'data-item-id': 'user:@zed:example.org',
    });
    expect(textOf(row)).toContain('Message @zed:example.org');
    expect(textOf(row)).toContain('Zed Zimmer');
    // Without a profile name the row shows the ID alone.
    setPeople({
      status: 'done',
      items: [serverPerson('Zed', { typedId: true, displayName: 'zed' })],
    });
    await act(async () => renderer.update(paletteElement({ initialTab: 'users' })));
    const bare = renderer.root.findByProps({
      role: 'option',
      'data-item-id': 'user:@zed:example.org',
    });
    expect(textOf(bare)).toContain('Message @zed:example.org');
    expect(bare.findAllByProps({ className: 'RowDescription' })).toHaveLength(0);
  });

  it('shows each person with a picture or their first letter, and marks agents', async () => {
    const renderer = renderPalette({ initialTab: 'users' });
    setPeople({
      status: 'done',
      items: [
        serverPerson('Quentin', { avatarUrl: 'https://example.org/quentin.png' }),
        serverPerson('mindroom_helper', { displayName: 'Helper agent', isAgent: true }),
      ],
    });
    await type(renderer, 'example');
    const quentin = renderer.root.findByProps({
      role: 'option',
      'data-item-id': 'user:@quentin:example.org',
    });
    expect(quentin.findByType('img').props.src).toBe('https://example.org/quentin.png');
    expect(textOf(quentin)).not.toContain('Agent');
    const helper = renderer.root.findByProps({
      role: 'option',
      'data-item-id': 'user:@mindroom_helper:example.org',
    });
    expect(helper.findAllByType('img')).toHaveLength(0);
    expect(textOf(helper.findByProps({ 'data-avatar': true }))).toBe('H');
    expect(textOf(helper)).toContain('Agent');
  });

  it('shows a failed directory search as one quiet line after the people', async () => {
    const renderer = renderPalette({ initialTab: 'users' });
    setPeople({ status: 'error', items: [] });
    await type(renderer, 'example');
    expect(peopleLines(renderer)).toEqual([
      '@alice:example.org',
      '@bob:example.org',
      'note:people-error',
    ]);
    expect(renderer.root.findByProps({ 'data-note': 'people-error' }).children).toContain(
      "Couldn't search the server for people."
    );
  });

  it('asks before starting a chat, starts it on Enter, and goes back on Escape', async () => {
    const requestClose = vi.fn();
    const quentin = serverPerson('Quentin');
    const renderer = renderPalette({ initialTab: 'users', requestClose });
    setPeople({ status: 'done', items: [quentin] });
    await type(renderer, 'quentin');
    expect(selectedId(renderer)).toBe('user:@quentin:example.org');

    await press(renderer, 'Enter');
    expect(optionIds(renderer)).toEqual(['start-chat:@quentin:example.org']);
    const question = getOptions(renderer)[0]!;
    expect(question.props['aria-selected']).toBe(true);
    expect(textOf(question)).toContain('Start a chat with Quentin?');
    expect(textOf(question)).toContain('Sends an invite to @quentin:example.org.');
    expect(quentin.startChat).not.toHaveBeenCalled();
    expect(requestClose).not.toHaveBeenCalled();
    // The arrows have nothing else to move to.
    await press(renderer, 'ArrowDown');
    expect(optionIds(renderer)).toEqual(['start-chat:@quentin:example.org']);

    const escape = await press(renderer, 'Escape');
    expect(escape.stopPropagation).toHaveBeenCalled();
    expect(requestClose).not.toHaveBeenCalled();
    expect(selectedId(renderer)).toBe('user:@quentin:example.org');
    expect(getInput(renderer).props.value).toBe('quentin');
    expect(quentin.startChat).not.toHaveBeenCalled();

    await press(renderer, 'Enter');
    await press(renderer, 'Enter');
    expect(quentin.startChat).toHaveBeenCalledOnce();
    expect(requestClose).toHaveBeenCalledOnce();
  });

  it('keeps downloaded hits when canceling a new chat on All', async () => {
    const person = serverPerson('Quentin');
    const reply = messageHit(1);
    let ready = true;
    setPeople({ status: 'done', items: [person] });
    setMessages({ status: 'done' });
    const view = renderPalette({
      useRecall: ({ text }, enabled) => {
        if (!text) return undefined;
        if (!enabled) ready = false;
        return { items: ready ? [reply] : [], ready };
      },
    });
    await type(view, 'quentin');
    expect(optionIds(view)).toContain(reply.id);
    await hover(view, 'user:@quentin:example.org');
    await press(view, 'Enter');
    expect(optionIds(view)).toEqual(['start-chat:@quentin:example.org']);
    await press(view, 'Escape');
    expect(optionIds(view)).toContain(reply.id);
    expect(selectedId(view)).toBe('user:@quentin:example.org');
  });

  it('starts the chat when the question is clicked, and goes back when the text changes', async () => {
    const requestClose = vi.fn();
    const quentin = serverPerson('Quentin');
    const renderer = renderPalette({ initialTab: 'users', requestClose });
    setPeople({ status: 'done', items: [quentin] });
    await type(renderer, 'quentin');
    const row = renderer.root.findByProps({
      role: 'option',
      'data-item-id': 'user:@quentin:example.org',
    });
    await act(async () => row.props.onClick());
    expect(optionIds(renderer)).toEqual(['start-chat:@quentin:example.org']);
    await type(renderer, 'quent');
    expect(optionIds(renderer)).toContain('user:@quentin:example.org');
    await act(async () =>
      renderer.root
        .findByProps({ role: 'option', 'data-item-id': 'user:@quentin:example.org' })
        .props.onClick()
    );
    await act(async () => getOptions(renderer)[0]!.props.onClick());
    expect(quentin.startChat).toHaveBeenCalledOnce();
    expect(requestClose).toHaveBeenCalledOnce();
  });

  it('ranks the person whose whole name or user name is typed above people with a direct chat', async () => {
    const localPerson = (name: string, boost: number, dm: boolean) => {
      const localpart = name.toLowerCase().replace(' ', '');
      return {
        id: `user:@${localpart}:example.org`,
        kind: 'user' as const,
        displayName: name,
        userId: `@${localpart}:example.org`,
        localpart,
        ...(dm ? { dmRoomName: name, existingDmRoomId: `!dm-${localpart}:example.org` } : {}),
        boost,
        onSelect: vi.fn(),
      };
    };
    const source: CommandPaletteSource = {
      ...FIXTURE_SOURCE,
      getUsers: vi.fn(() => [
        localPerson('User B', 10, true),
        localPerson('User C', 5, false),
        localPerson('User H', 5, false),
      ]),
    };
    for (const initialTab of ['users', 'all'] as const) {
      const renderer = renderPalette({ initialTab, source });
      await type(renderer, 'User H');
      expect(peopleLines(renderer)[0]).toBe('user:@userh:example.org');
      await type(renderer, 'userh');
      expect(peopleLines(renderer)[0]).toBe('user:@userh:example.org');
      // A word they share leaves the direct chat first.
      await type(renderer, 'User');
      expect(peopleLines(renderer)[0]).toBe('user:@userb:example.org');
    }
    const renderer = renderPalette({ initialTab: 'users', source });
    await type(renderer, 'User C');
    expect(selectedId(renderer)).toBe('user:@userc:example.org');
  });

  it("ranks the server's exact match above people the palette knows whose name only starts with it", async () => {
    const source: CommandPaletteSource = {
      ...FIXTURE_SOURCE,
      getUsers: vi.fn(() => [
        {
          id: 'user:@userb:example.org',
          kind: 'user' as const,
          displayName: 'User Zed',
          userId: '@userb:example.org',
          localpart: 'userb',
          existingDmRoomId: '!dm:example.org',
          boost: 10,
          onSelect: vi.fn(),
        },
      ]),
    };
    const renderer = renderPalette({ initialTab: 'users', source });
    setPeople({
      status: 'done',
      items: [
        serverPerson('User Z', {
          id: 'user:@userz:example.org',
          userId: '@userz:example.org',
          localpart: 'userz',
        }),
      ],
    });
    await type(renderer, 'User Z');
    expect(peopleLines(renderer).slice(0, 2)).toEqual([
      'user:@userz:example.org',
      'user:@userb:example.org',
    ]);
    expect(selectedId(renderer)).toBe('user:@userz:example.org');
  });

  it('opens an existing direct chat at once instead of starting another', async () => {
    const requestClose = vi.fn();
    const onSelect = vi.fn();
    const startChat = vi.fn(async () => undefined);
    const source: CommandPaletteSource = {
      ...FIXTURE_SOURCE,
      getUsers: vi.fn(() => [
        {
          id: 'user:@alice:example.org',
          kind: 'user' as const,
          displayName: 'Alice',
          userId: '@alice:example.org',
          localpart: 'alice',
          existingDmRoomId: '!dm:example.org',
          onSelect,
        },
      ]),
    };
    const renderer = renderPalette({ initialTab: 'users', requestClose, source });
    // The directory lists her too, as someone to start a chat with.
    setPeople({ status: 'done', items: [serverPerson('Alice', { startChat })] });
    await type(renderer, 'alice');
    expect(optionIds(renderer)).toEqual(['user:@alice:example.org']);
    await press(renderer, 'Enter');
    expect(onSelect).toHaveBeenCalledOnce();
    expect(startChat).not.toHaveBeenCalled();
    expect(requestClose).toHaveBeenCalledOnce();
    expect(renderer.root.findAllByProps({ 'data-kind': 'start-chat' })).toHaveLength(0);
  });

  it('keeps the question with one quiet line when starting fails, and Enter tries again', async () => {
    const requestClose = vi.fn();
    const quentin = serverPerson('Quentin', {
      startChat: vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error('M_FORBIDDEN'))
        .mockResolvedValueOnce(undefined),
    });
    const renderer = renderPalette({ initialTab: 'users', requestClose });
    setPeople({ status: 'done', items: [quentin] });
    await type(renderer, 'quentin');
    await press(renderer, 'Enter');
    await press(renderer, 'Enter');
    expect(peopleLines(renderer)).toEqual([
      'start-chat:@quentin:example.org',
      'note:start-chat-error',
    ]);
    expect(renderer.root.findByProps({ 'data-note': 'start-chat-error' }).children).toContain(
      'Could not start the chat. Try again.'
    );
    expect(requestClose).not.toHaveBeenCalled();
    await press(renderer, 'Enter');
    expect(quentin.startChat).toHaveBeenCalledTimes(2);
    expect(requestClose).toHaveBeenCalledOnce();
  });

  it('starts one chat even when Enter is pressed again while it starts', async () => {
    const requestClose = vi.fn();
    let finish = () => {};
    const quentin = serverPerson('Quentin', {
      startChat: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          })
      ),
    });
    const renderer = renderPalette({ initialTab: 'users', requestClose });
    setPeople({ status: 'done', items: [quentin] });
    await type(renderer, 'quentin');
    await press(renderer, 'Enter');
    await press(renderer, 'Enter');
    await press(renderer, 'Enter');
    await press(renderer, 'Escape');
    expect(quentin.startChat).toHaveBeenCalledOnce();
    expect(optionIds(renderer)).toEqual(['start-chat:@quentin:example.org']);
    expect(getInput(renderer).props.readOnly).toBe(true);
    expect(peopleSection(renderer).props['aria-busy']).toBe(true);
    await act(async () => finish());
    expect(requestClose).toHaveBeenCalledOnce();
  });
});

const hover = async (renderer: ReturnType<typeof create>, itemId: string) =>
  act(async () =>
    renderer.root.findByProps({ role: 'option', 'data-item-id': itemId }).props.onPointerMove({
      pointerType: 'mouse',
      clientX: 10,
      clientY: optionIds(renderer).indexOf(itemId) * 20,
    })
  );

const findChips = (renderer: ReturnType<typeof create>) =>
  renderer.root.findAll(
    (node) => node.type === 'button' && node.props['data-page-chip'] !== undefined
  );

const anyTabs = (renderer: ReturnType<typeof create>) =>
  renderer.root.findAll((node) => node.props.role === 'tab');

const footerText = (renderer: ReturnType<typeof create>) =>
  textOf(renderer.root.findByProps({ className: 'Footer' }));

/** Opens the Theme page from its row on the Actions tab, after typing `text` there. */
const openThemePage = async (renderer: ReturnType<typeof create>, text = '') => {
  if (text) await type(renderer, text);
  await hover(renderer, 'page-theme');
  await press(renderer, 'Enter');
};

describe('CommandPalette resting mouse', () => {
  it.each([
    ['text', (renderer: ReturnType<typeof create>) => type(renderer, 'product')],
    ['tab', (renderer: ReturnType<typeof create>) => press(renderer, 'Tab')],
  ])('opens the row clicked without a move after another %s was asked for', async (_, ask) => {
    const requestClose = vi.fn();
    const renderer = renderPalette({ initialTab: 'rooms', requestClose });
    await hover(renderer, '!general:example.org');
    await ask(renderer);
    const [row] = getOptions(renderer);
    expect(row!.props['data-item-id']).not.toBe('!general:example.org');
    const nativeEvent = { pointerType: 'mouse' };
    await act(async () => row!.props.onClick({ clientX: 10, clientY: 0, detail: 1, nativeEvent }));
    expect(requestClose).toHaveBeenCalledOnce();
  });
});

describe('CommandPalette pages and rows that keep it open', () => {
  it('Enter on a page row opens the page', async () => {
    const requestClose = vi.fn();
    const renderer = renderPalette({ initialTab: 'actions', requestClose });
    expect(getInput(renderer).props.placeholder).toBe('Search or run a command…');
    await openThemePage(renderer);
    expect(optionIds(renderer)).toEqual(['theme:light', 'theme:dark', 'theme:dracula']);
    // The current choice is highlighted.
    expect(selectedId(renderer)).toBe('theme:dark');
    expect(anyTabs(renderer)).toHaveLength(0);
    const chips = findChips(renderer);
    expect(chips).toHaveLength(1);
    expect(textOf(chips[0]!)).toContain('Theme');
    // The chip's name holds what it shows.
    expect(chips[0]!.props['aria-label']).toBe('Back Theme');
    expect(getInput(renderer).props.value).toBe('');
    expect(getInput(renderer).props['aria-label']).toBe('Theme');
    expect(getInput(renderer).props.placeholder).toBe('Filter results');
    expect(requestClose).not.toHaveBeenCalled();
  });

  it('the highlighted choice of a page shows for a look, until the highlight or the page goes', async () => {
    // Earlier cases leave their palettes mounted, some in the page.
    previewed.length = 0;
    const renderer = renderPalette({ initialTab: 'actions' });
    // A row typed text finds on the first list shows nothing.
    await type(renderer, 'dracula');
    expect(selectedId(renderer)).toBe('theme:dracula');
    expect(previewed).toEqual([]);
    await type(renderer, '');

    await openThemePage(renderer);
    expect(previewed).toEqual(['theme:dark']);
    await press(renderer, 'ArrowDown');
    expect(previewed).toEqual(['theme:dracula']);
    await hover(renderer, 'theme:light');
    expect(previewed).toEqual(['theme:light']);
    await press(renderer, 'Escape');
    expect(previewed).toEqual([]);

    await openThemePage(renderer);
    await press(renderer, 'ArrowUp');
    expect(previewed).toEqual(['theme:light']);
    act(() => renderer.unmount());
    expect(previewed).toEqual([]);
  });

  it('typing filters the page', async () => {
    const renderer = renderPalette({ initialTab: 'actions' });
    await openThemePage(renderer);
    await type(renderer, 'drac');
    expect(optionIds(renderer)).toEqual(['theme:dracula']);
  });

  it('a choice in its page applies and stays', async () => {
    const requestClose = vi.fn();
    const renderer = renderPalette({ initialTab: 'actions', requestClose });
    await openThemePage(renderer);
    await press(renderer, 'ArrowDown');
    expect(selectedId(renderer)).toBe('theme:dracula');
    await press(renderer, 'Enter');
    expect(DRACULA.onSelect).toHaveBeenCalledOnce();
    expect(requestClose).not.toHaveBeenCalled();
    expect(findChips(renderer)).toHaveLength(1);
    expect(optionIds(renderer)).toEqual(['theme:light', 'theme:dark', 'theme:dracula']);
    expect(selectedId(renderer)).toBe('theme:dracula');
  });

  it('Escape goes back to the text and the row', async () => {
    const requestClose = vi.fn();
    const renderer = renderPalette({ initialTab: 'actions', requestClose });
    await openThemePage(renderer, 'the');
    expect(findChips(renderer)).toHaveLength(1);
    const escape = await press(renderer, 'Escape');
    // The dialog must not close on the same key.
    expect(escape.stopPropagation).toHaveBeenCalled();
    expect(findChips(renderer)).toHaveLength(0);
    expect(getInput(renderer).props.value).toBe('the');
    expect(selectedTab(renderer)).toBe('actions');
    expect(selectedId(renderer)).toBe('page-theme');
    expect(requestClose).not.toHaveBeenCalled();
    await press(renderer, 'Escape');
    expect(requestClose).toHaveBeenCalledOnce();
  });

  it('shows slow downloaded hits after going back, without stealing Enter from the action', async () => {
    vi.useFakeTimers();
    try {
      const reply = { ...downloadedHit(1), snippet: 'new theme for the release' };
      let ready = true;
      const props = {
        useRecall: ({ text }: RecallQuery, enabled: boolean) =>
          text && enabled ? { items: ready ? [reply] : [], ready } : undefined,
      };
      setMessages({ status: 'done' });
      const view = renderPalette(props);
      await type(view, 'theme');
      expect(optionIds(view)).toContain(reply.id);
      await openThemePage(view);
      ready = false;
      setMessages({ status: 'loading' });
      await press(view, 'Escape');
      expect(selectedId(view)).toBe('page-theme');
      setMessages({ status: 'done' });
      await act(async () => view.update(paletteElement(props)));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(650);
      });
      expect(optionIds(view)).toContain('search-page');
      expect(optionIds(view)).not.toContain(reply.id);
      ready = true;
      await act(async () => view.update(paletteElement(props)));
      expect(optionIds(view)).toContain(reply.id);
      expect(selectedId(view)).toBe('page-theme');
      await press(view, 'Enter');
      expect(findChips(view)).toHaveLength(1);
      expect(reply.openRecall).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Backspace in the empty field goes back', async () => {
    const requestClose = vi.fn();
    const renderer = renderPalette({ initialTab: 'actions', requestClose });
    await openThemePage(renderer, 'the');
    // With text, Backspace edits it.
    await type(renderer, 'd');
    await press(renderer, 'Backspace');
    expect(findChips(renderer)).toHaveLength(1);
    await type(renderer, '');
    const backspace = await press(renderer, 'Backspace');
    expect(backspace.preventDefault).toHaveBeenCalled();
    expect(findChips(renderer)).toHaveLength(0);
    expect(getInput(renderer).props.value).toBe('the');
    expect(selectedTab(renderer)).toBe('actions');
    expect(selectedId(renderer)).toBe('page-theme');
    expect(requestClose).not.toHaveBeenCalled();
  });

  it('a held Backspace in the empty field keeps the page open', async () => {
    const renderer = renderPalette({ initialTab: 'actions' });
    await openThemePage(renderer, 'the');
    await type(renderer, 'd');
    // Held down to empty the field, it repeats past the text's start.
    await type(renderer, '');
    const repeat = await press(renderer, 'Backspace', { repeat: true });
    expect(repeat.preventDefault).not.toHaveBeenCalled();
    expect(findChips(renderer)).toHaveLength(1);
    await press(renderer, 'Backspace');
    expect(findChips(renderer)).toHaveLength(0);
    expect(getInput(renderer).props.value).toBe('the');
  });

  it('the arrows switch no tab in a page', async () => {
    const renderer = renderPalette({ initialTab: 'actions' });
    await openThemePage(renderer);
    for (const key of ['ArrowRight', 'ArrowLeft']) {
      // The arrow moves the caret, and the current choice keeps the highlight.
      const arrow = await press(renderer, key);
      expect(arrow.preventDefault).not.toHaveBeenCalled();
      expect(selectedId(renderer)).toBe('theme:dark');
    }
    await press(renderer, 'Escape');
    expect(selectedTab(renderer)).toBe('actions');
  });

  it('Backspace in the empty field does not go back while composing', async () => {
    const renderer = renderPalette({ initialTab: 'actions' });
    await openThemePage(renderer);
    await act(async () =>
      getInput(renderer).props.onKeyDown({
        key: 'Backspace',
        nativeEvent: { isComposing: true },
        currentTarget: { value: '', selectionStart: 0, selectionEnd: 0 },
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      })
    );
    expect(findChips(renderer)).toHaveLength(1);
  });

  it('the chip goes back and focuses the field', async () => {
    const focus = vi.fn();
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(paletteElement({ initialTab: 'actions' }), {
        createNodeMock: (element) => (element.type === 'input' ? { focus } : null),
      });
    });
    await openThemePage(renderer, 'the');
    focus.mockClear();
    await act(async () => findChips(renderer)[0]!.props.onClick());
    expect(findChips(renderer)).toHaveLength(0);
    expect(selectedTab(renderer)).toBe('actions');
    expect(getInput(renderer).props.value).toBe('the');
    expect(focus).toHaveBeenCalled();
  });

  it('Clear search empties the text and stays in the page', async () => {
    const renderer = renderPalette({ initialTab: 'actions' });
    await openThemePage(renderer);
    await type(renderer, 'zxqnotfound');
    expect(getOptions(renderer)).toHaveLength(0);
    // It would say to choose another category, and a page has none.
    expect(renderer.root.findAllByProps({ className: 'EmptyDescription' })).toHaveLength(0);
    const clear = renderer.root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Clear search'
    );
    await act(async () => clear.props.onClick());
    expect(getInput(renderer).props.value).toBe('');
    expect(findChips(renderer)).toHaveLength(1);
    expect(optionIds(renderer)).toEqual(['theme:light', 'theme:dark', 'theme:dracula']);
  });

  it("typed text also finds the source's settings and choices", async () => {
    const renderer = renderPalette();
    await type(renderer, 'markdown');
    expect(optionIds(renderer)).toContain('setting:markdown');
    // Without text, not even the Actions tab lists it.
    const actionsTab = renderPalette({ initialTab: 'actions' });
    expect(optionIds(actionsTab)).not.toContain('setting:markdown');
    expect(optionIds(actionsTab)).toContain('page-theme');
  });

  it('ranks the actions, settings and choices as one list', async () => {
    const createRoom = { id: 'create-room', kind: 'action' as const, title: 'Create Room' };
    const roomInfo = {
      id: 'room-info',
      kind: 'action' as const,
      title: 'Show Details',
      description: 'About this room',
      sortRank: 50,
    };
    const archivedRooms = {
      id: 'setting:archivedRooms',
      kind: 'action' as const,
      title: 'Archived Rooms',
      description: 'Rooms › Archived rooms',
      keywords: ['room', 'rooms', 'archive', 'archived room', 'hidden rooms'],
      tag: 'Settings',
    };
    const renderer = renderPalette({
      initialTab: 'actions',
      source: {
        ...FIXTURE_SOURCE,
        actions: [...FIXTURE_ACTIONS, createRoom, roomInfo],
        commands: [archivedRooms],
      },
    });
    // The action named by the whole word, the setting whose name starts with it, then the
    // action that only mentions it.
    await type(renderer, 'room');
    expect(optionIds(renderer)).toEqual(['create-room', 'setting:archivedRooms', 'room-info']);
    // A setting named by the text goes first.
    await type(renderer, 'archived');
    expect(optionIds(renderer)).toEqual(['setting:archivedRooms']);
  });

  it('marks what matched in the rows, on the first list and in a page', async () => {
    const marked = (renderer: ReturnType<typeof create>, itemId: string) =>
      renderer.root
        .findByProps({ role: 'option', 'data-item-id': itemId })
        .findAll((node) => node.type === 'mark' && node.props['data-match'] !== undefined)
        .map((node) => node.children.join(''));

    const renderer = renderPalette();
    await type(renderer, 'gen');
    expect(marked(renderer, '!general:example.org')).toEqual(['Gen']);

    await type(renderer, 'theme');
    await hover(renderer, 'page-theme');
    await press(renderer, 'Enter');
    await type(renderer, 'dra');
    expect(marked(renderer, 'theme:dracula')).toEqual(['Dra']);
  });

  it('a keepOpen row keeps the palette open', async () => {
    const requestClose = vi.fn();
    const renderer = renderPalette({ requestClose });
    await type(renderer, 'markdown');
    await hover(renderer, 'setting:markdown');
    await press(renderer, 'Enter');
    expect(MARKDOWN.onSelect).toHaveBeenCalledOnce();
    expect(requestClose).not.toHaveBeenCalled();
    expect(getInput(renderer).props.value).toBe('markdown');

    // The setting changed, so the source comes again with the row's new state.
    const source: CommandPaletteSource = {
      ...FIXTURE_SOURCE,
      commands: [{ ...MARKDOWN, state: 'off' }, LIGHT, DARK, DRACULA],
    };
    await act(async () => renderer.update(paletteElement({ requestClose, source })));
    expect(selectedId(renderer)).toBe('setting:markdown');
    expect(
      renderer.root
        .findByProps({ role: 'option', 'data-item-id': 'setting:markdown' })
        .findByProps({ 'data-row-state': 'off' })
    ).toBeDefined();
  });

  it('a state row without keepOpen closes', async () => {
    const requestClose = vi.fn();
    const renderer = renderPalette({
      requestClose,
      source: { ...FIXTURE_SOURCE, actions: [...FIXTURE_ACTIONS, VIEW_SWITCH] },
    });
    await type(renderer, 'compact');
    await hover(renderer, 'room-command:viewSwitch');
    await press(renderer, 'Enter');
    expect(VIEW_SWITCH.onSelect).toHaveBeenCalledOnce();
    expect(requestClose).toHaveBeenCalledOnce();
  });

  it('a choice from the first list closes', async () => {
    const requestClose = vi.fn();
    const renderer = renderPalette({ requestClose });
    await type(renderer, 'dracula');
    await hover(renderer, 'theme:dracula');
    await press(renderer, 'Enter');
    expect(DRACULA.onSelect).toHaveBeenCalledOnce();
    expect(requestClose).toHaveBeenCalledOnce();
  });

  it('the footer names Back in a page', async () => {
    const renderer = renderPalette({ initialTab: 'actions' });
    expect(footerText(renderer)).toContain('Tab');
    await openThemePage(renderer);
    expect(footerText(renderer)).toMatch(/esc\s+Back/);
    expect(footerText(renderer)).not.toContain('Tab');
  });

  it('Tab does nothing in a page, so the field keeps the focus', async () => {
    const renderer = renderPalette({ initialTab: 'actions' });
    await openThemePage(renderer);
    for (const shiftKey of [false, true]) {
      const tab = await press(renderer, 'Tab', { shiftKey });
      expect(tab.preventDefault).toHaveBeenCalled();
      // The dialog's focus containment must not see the key.
      expect(tab.stopPropagation).toHaveBeenCalled();
      expect(findChips(renderer)).toHaveLength(1);
    }
    expect(selectedTab(renderer)).toBeUndefined();
    await press(renderer, 'Escape');
    expect(selectedTab(renderer)).toBe('actions');
  });

  it('the close button dismisses the palette even on a page where Escape goes back', async () => {
    const requestClose = vi.fn();
    const renderer = renderPalette({ initialTab: 'actions', mobileSheet: false, requestClose });
    const close = () =>
      renderer.root.find(
        (node) => node.type === 'button' && node.props['aria-label'] === 'Close command palette'
      );
    await openThemePage(renderer);
    await act(async () => close().props.onClick());
    expect(requestClose).toHaveBeenCalledOnce();
  });

  it('messages and people are not asked in a page', async () => {
    const renderer = renderPalette();
    await type(renderer, 'theme');
    expectMessageQuery('theme', true);
    expect(usePeople).toHaveBeenLastCalledWith('theme', true);
    await openThemePage(renderer);
    expectMessageQuery('', false);
    expect(usePeople).toHaveBeenLastCalledWith('', false);
    await type(renderer, 'drac');
    expectMessageQuery('drac', false);
    expect(usePeople).toHaveBeenLastCalledWith('drac', false);
  });
});

describe('CommandPalette recent visit sub-headers', () => {
  const SOURCE_WITH_RECENT: CommandPaletteSource = {
    ...FIXTURE_SOURCE,
    threads: [{ ...FIXTURE_SOURCE.threads[0]!, recentVisit: true }, FIXTURE_SOURCE.threads[1]!],
    rooms: [
      { ...FIXTURE_SOURCE.rooms[0]!, recentVisit: true },
      FIXTURE_SOURCE.rooms[1]!,
      FIXTURE_SOURCE.rooms[2]!,
    ],
  };

  const sectionSubgroups = (renderer: ReturnType<typeof create>, sectionId: string) =>
    renderer.root
      .find((node) => node.type === 'div' && node.props['data-section'] === sectionId)
      .findAll((node) => typeof node.type === 'string' && 'data-subgroup' in node.props)
      .map((node) => [node.props['data-subgroup'], textOf(node).trim()]);

  it('shows Recently opened and Other threads/rooms on All, Threads and Rooms when query is empty', async () => {
    const all = renderPalette({ source: SOURCE_WITH_RECENT });
    expect(sectionSubgroups(all, 'threads')).toEqual([
      ['recent', 'Recently opened'],
      ['other', 'Other threads'],
    ]);
    expect(sectionSubgroups(all, 'rooms')).toEqual([
      ['recent', 'Recently opened'],
      ['other', 'Other rooms'],
    ]);
    expect(sectionSubgroups(all, 'actions')).toEqual([]);
    expect(selectedId(all)).toBe(
      recallTargetKey('title', '!general:example.org', '$thread-incident')
    );
    await press(all, 'ArrowDown');
    expect(selectedId(all)).toBe('$thread-release');

    const threads = renderPalette({ source: SOURCE_WITH_RECENT, initialTab: 'threads' });
    expect(sectionSubgroups(threads, 'threads')).toEqual([
      ['recent', 'Recently opened'],
      ['other', 'Other threads'],
    ]);

    const rooms = renderPalette({ source: SOURCE_WITH_RECENT, initialTab: 'rooms' });
    expect(sectionSubgroups(rooms, 'rooms')).toEqual([
      ['recent', 'Recently opened'],
      ['other', 'Other rooms'],
    ]);
  });

  it('shows no sub-headers when nothing has recentVisit', () => {
    const renderer = renderPalette({ source: FIXTURE_SOURCE });
    expect(renderer.root.findAll((node) => 'data-subgroup' in node.props)).toEqual([]);
  });

  it.each([false, true])('labels only rendered recent threads (survivor: %s)', (hasSurvivor) => {
    const removed = { ...SOURCE_WITH_RECENT.threads[0]!, recentVisitRank: 0 };
    const ordinary = SOURCE_WITH_RECENT.threads[1]!;
    const surviving = { ...removed, id: 'surviving-recent', recentVisitRank: 1 };
    setMessages({ canUseTitle: (id) => id !== removed.id, canKeepUntitledThread: () => false });
    const threads = [removed, ...(hasSurvivor ? [surviving] : []), ordinary];
    const renderer = renderPalette({
      source: { ...SOURCE_WITH_RECENT, threads },
      initialTab: 'threads',
    });
    expect(optionIds(renderer)).toEqual(hasSurvivor ? [surviving.id, ordinary.id] : [ordinary.id]);
    expect(getOptions(renderer).at(-1)?.props['aria-describedby']).toBeUndefined();
    expect(sectionSubgroups(renderer, 'threads')).toEqual(
      hasSurvivor
        ? [
            ['recent', 'Recently opened'],
            ['other', 'Other threads'],
          ]
        : []
    );
    if (hasSurvivor) expect(getOptions(renderer)[0]?.props['aria-describedby']).toMatch(/-recent$/);
  });

  it('hides sub-headers as soon as text is typed and restores them when cleared', async () => {
    const renderer = renderPalette({ source: SOURCE_WITH_RECENT });
    expect(sectionSubgroups(renderer, 'rooms')).toHaveLength(2);
    await type(renderer, 'gen');
    expect(renderer.root.findAll((node) => 'data-subgroup' in node.props)).toEqual([]);
    await type(renderer, '');
    expect(sectionSubgroups(renderer, 'rooms')).toHaveLength(2);
  });
});

it('inserts a late whole phrase above a longer word without stealing Enter', async () => {
  const whole = {
    ...messageHit(1),
    snippet: 'blue spark',
    recallRank: { key: 'whole', ts: 1, tier: 5, score: 0, start: 0 },
  };
  const prefix = {
    ...downloadedHit(2),
    snippet: 'blue sparkle',
    recallRank: { key: 'prefix', ts: 2, tier: 4, score: 0, start: 0 },
  };
  const props = { initialTab: 'messages' as const, useRecall: () => ({ items: [prefix] }) };
  setMessages({ status: 'loading' });
  const view = renderPalette(props);
  await type(view, 'blue spark');
  expect(selectedId(view)).toBe(prefix.id);
  setMessages({ status: 'done', items: [whole] });
  await act(async () => view.update(paletteElement(props)));
  expect(optionIds(view)).toEqual([whole.id, prefix.id, 'search-page']);
  await press(view, 'Enter');
  expect(prefix.openRecall).toHaveBeenCalledOnce();
});

it('shows server rows before recall answers, accepts a late phrase, and clears a removed target', async () => {
  const rank = (n: number, tier: number) => {
    const hit = messageHit(n);
    return {
      ...hit,
      id: `target-${n}`,
      recallRank: { key: `target-${n}`, ts: n, tier, score: 0, start: 0 },
    };
  };
  const first = rank(1, 2),
    other = rank(2, 2),
    phrase = rank(3, 4);
  let local: typeof first | undefined;
  let ready = false;
  const props = {
    initialTab: 'messages' as const,
    useRecall: () => ({ items: local ? [local] : [], ready }),
  };
  setMessages({ status: 'done', items: [first] });
  const view = renderPalette(props);
  await type(view, 'blue spark');
  expect(optionIds(view)).toEqual([first.id]);
  ready = true;
  await act(async () => view.update(paletteElement(props)));
  expect(selectedId(view)).toBe(first.id);
  local = { ...first };
  setMessages({ items: [other, phrase, first] });
  await act(async () => view.update(paletteElement(props)));
  expect(optionIds(view)).toEqual([phrase.id, first.id, other.id, 'search-page']);
  expect(selectedId(view)).toBe(first.id);
  local = undefined;
  setMessages({ items: [other, phrase] });
  await act(async () => view.update(paletteElement(props)));
  expect(selectedId(view)).toBeUndefined();
  await press(view, 'Enter');
  expect(other.onSelect).not.toHaveBeenCalled();
  await press(view, 'ArrowDown');
  expect(selectedId(view)).toBe(other.id);
});

it.each(['done', 'error'] as const)(
  'waits for %s before showing Related and excludes shown Messages',
  async (status) => {
    const duplicate = messageHit(1);
    const other = messageHit(2);
    const items = [
      { ...duplicate, related: true },
      { ...other, related: true },
    ];
    const props = { initialTab: 'messages' as const, useRecall: () => ({ items }) };
    setMessages({ status: 'loading' });
    const view = renderPalette(props);
    await type(view, 'blue spark');
    const related = () => view.root.findAllByProps({ 'data-section': 'related' });
    expect(related()).toHaveLength(0);
    setMessages({ status, items: status === 'done' ? [duplicate] : [] });
    await act(async () => view.update(paletteElement(props)));
    expect(
      related()[0]
        ?.findAllByProps({ role: 'option' })
        .map((row) => row.props['data-item-id'])
    ).toEqual(status === 'done' ? [other.id] : [duplicate.id, other.id]);
  }
);

it.each(['messages', 'all'] as const)(
  'says nothing was found only without Related on %s',
  async (initialTab) => {
    const items = [{ ...messageHit(1), related: true }];
    const props = { initialTab, useRecall: () => ({ items: [] }) };
    setMessages({ status: 'done' });
    setPeople({ status: 'loading' });
    const view = renderPalette(props);
    await type(view, 'walrus');
    const notes = () => view.root.findAllByProps({ 'data-note': 'messages-note' }).map(textOf);
    expect(notes()).toEqual(['No results found for “walrus”']);
    const find = () =>
      act(async () => view.update(paletteElement({ ...props, useRecall: () => ({ items }) })));
    // All shows Related only once the people search has answered.
    await find();
    expect(notes()).toEqual([]);
    setPeople({ status: 'done' });
    await find();
    expect(optionIds(view)).toEqual(['search-page', items[0]!.id]);
    expect(notes()).toEqual([]);
  }
);

it('ranks a local whole phrase before more recent and stronger partial thread titles', async () => {
  const threads = [
    'Spark behind blue glass',
    'Blue glass with a spark',
    'Blue glass, orange spark',
    'Blue flame and white spark',
    'Blue cloud, yellow spark',
    'The blue spark appeared',
  ].map((summaryText, i) => ({
    ...FIXTURE_SOURCE.threads[0]!,
    id: `thread-${i}`,
    summaryText,
    boost: 10 - i,
  }));
  const view = renderPalette({ source: { ...FIXTURE_SOURCE, threads } });
  await type(view, 'blue spark');
  const ids = optionIds(view).filter((id) => id.startsWith('thread-'));
  expect(ids).toHaveLength(5);
  expect(ids[0]).toBe('thread-5');
});

it.each(['blue spar', 'blue spark'])(
  'keeps a local phrase above Messages at "%s"',
  async (text) => {
    const local = {
      ...FIXTURE_SOURCE.threads[0]!,
      id: 'local-thread',
      summaryText: 'Blue spark',
    };
    const phrase = {
      ...messageHit(1),
      recallRank: { key: 'phrase', start: 0, tier: 4, score: 0, ts: 1 },
    };
    setMessages({ status: 'done', items: [phrase] });
    const view = renderPalette({ source: { ...FIXTURE_SOURCE, threads: [local] } });
    await type(view, text);
    expect(optionIds(view)).toEqual([local.id, phrase.id, 'search-page']);
  }
);

it('puts a whole phrase in Messages above a local name that only starts with it', async () => {
  const local = { ...FIXTURE_SOURCE.threads[0]!, id: 'local-thread', summaryText: 'Blue sparkler' };
  const whole = {
    ...messageHit(1),
    recallRank: { key: 'whole', start: 0, tier: 5, score: 0, ts: 1 },
  };
  setMessages({ status: 'done', items: [whole] });
  const view = renderPalette({ source: { ...FIXTURE_SOURCE, threads: [local] } });
  await type(view, 'blue spark');
  expect(optionIds(view)).toEqual([whole.id, 'search-page', local.id]);
});

it('shows a meaning-only thread title in Related after Messages', async () => {
  const title = { ...FIXTURE_SOURCE.threads[0]!, id: 'semantic-title', related: true };
  const reply = messageHit(1);
  setMessages({ status: 'done', items: [reply] });
  const view = renderPalette({ initialTab: 'messages', useRecall: () => ({ items: [title] }) });
  await type(view, 'walrus');
  expect(optionIds(view)).toEqual([reply.id, 'search-page', title.id]);
});

it.each(['directory', 'messages'])(
  'keeps Related last when %s answers first on All',
  async (first) => {
    const directory = serverPerson('Alison', { displayName: 'Alice Alison' });
    const reply = messageHit(1);
    const related = { ...messageHit(2), related: true };
    const props = { useRecall: () => ({ items: [related] }) };
    setPeople({ status: 'loading' });
    setMessages({ status: 'loading' });
    const view = renderPalette(props);
    await type(view, 'alice');
    const answer = (who: string) => {
      if (who === 'directory') setPeople({ status: 'done', items: [directory] });
      else setMessages({ status: 'done', items: [reply] });
      return act(async () => view.update(paletteElement(props)));
    };
    await answer(first);
    expect(optionIds(view)).not.toContain(directory.id);
    expect(optionIds(view)).not.toContain(related.id);
    await answer(first === 'directory' ? 'messages' : 'directory');
    expect(optionIds(view).slice(-4)).toEqual([reply.id, 'search-page', directory.id, related.id]);
  }
);

it.each([false, true])(
  'puts a late exact message before partial local titles only before interaction (%s)',
  async (interacted) => {
    const local = {
      id: 'local-thread',
      kind: 'thread' as const,
      roomId: '!local:example.org',
      threadId: '$local',
      summaryText: 'Spark behind blue glass',
      roomName: 'Studio',
    };
    const phrase = {
      ...messageHit(1),
      recallRank: { key: 'phrase', start: 0, tier: 4, score: 0, ts: 1 },
    };
    const props = { source: { ...FIXTURE_SOURCE, threads: [local] } };
    setMessages({ status: 'loading' });
    const view = renderPalette(props);
    await type(view, 'blue spark');
    expect(optionIds(view)).toEqual([local.id]);
    if (interacted) await press(view, 'ArrowDown');
    setMessages({ status: 'done', items: [phrase] });
    await act(async () => view.update(paletteElement(props)));
    expect(optionIds(view)[0]).toBe(interacted ? local.id : phrase.id);
    expect(selectedId(view)).toBe(local.id);
    setMessages({ items: [] });
    await act(async () => view.update(paletteElement(props)));
    expect(optionIds(view)[0]).toBe(interacted ? local.id : 'search-page');
  }
);

const historyTitle = (n: number, summaryText: string) => {
  const roomId = '!studio:example.org';
  const threadId = `$history-title-${n}`;
  return {
    id: recallTargetKey('title', roomId, threadId),
    kind: 'thread' as const,
    roomId,
    threadId,
    roomName: 'Studio',
    summaryText,
    openRecall: vi.fn(async () => true),
  };
};

const paletteHistory = (
  titles: (ReturnType<typeof historyTitle> & { titleInfo?: ThreadSummaryInfo })[],
  replies: ReturnType<typeof downloadedHit>[] = [],
  meaning: (ReturnType<typeof historyTitle> | ReturnType<typeof downloadedHit>)[] = []
) => {
  const index = new RecallIndex();
  type Hit = (typeof titles)[number] | ReturnType<typeof downloadedHit>;
  const rows = new Map<string, Hit>();
  let ts = 0;
  const add = (hits: Hit[]) => {
    index.update(
      hits.map((row) => {
        rows.set(row.id, row);
        return {
          key: row.id,
          text: row.kind === 'thread' ? row.summaryText : row.snippet,
          starts: [0],
          ts: ts++,
        };
      })
    );
  };
  add([...titles, ...replies]);
  const search = (query: RecallQuery, enabled: boolean, titlesOnly: boolean) => ({
    items: enabled
      ? [
          ...index
            .search(query, titlesOnly)
            .map((recallRank) => ({ ...rows.get(recallRank.key)!, recallRank })),
          ...(query.text && !query.strict && !titlesOnly
            ? meaning.map((row) => ({ ...row, related: true }))
            : []),
        ]
      : [],
    ready: true,
  });
  return Object.assign(search, { add });
};

const sectionOptionIds = (view: ReturnType<typeof create>, section: string) =>
  view.root
    .findAllByProps({ role: 'group', 'data-section': section })
    .flatMap((group) =>
      group.findAllByProps({ role: 'option' }).map(({ props }) => props['data-item-id'])
    );

const chooseHistoryRow = async (
  view: ReturnType<typeof create>,
  id: string,
  method: 'arrow' | 'hover'
) => {
  if (method === 'arrow') {
    const count = optionIds(view).length;
    for (let n = 0; n < count; n++) {
      await press(view, 'ArrowDown');
      if (selectedId(view) === id) break;
    }
  } else {
    const row = view.root.findByProps({ role: 'option', 'data-item-id': id });
    await act(async () =>
      row.props.onPointerMove({ pointerType: 'mouse', clientX: 1, clientY: 2 })
    );
  }
  expect(selectedId(view)).toBe(id);
};

it.each(['camera configuration', 'configuration camera'])(
  'finds the title once and spills a close match into Related on All for %s',
  async (query) => {
    const title = historyTitle(1, 'Cam conf sheet');
    const replies = Array.from({ length: 52 }, (_, n) => ({
      ...downloadedHit(n),
      snippet: `Camera ${n} is waiting for configuration.`,
    }));
    const close = replies.at(-4)!;
    const useRecall = paletteHistory([title], replies, [title, close]);
    setMessages({ status: 'done' });
    const all = renderPalette({ useRecall });
    await type(all, query);
    expect(sectionOptionIds(all, 'threads')).toEqual([title.id]);
    expect(optionIds(all)).toEqual([
      title.id,
      ...replies
        .slice(-3)
        .reverse()
        .map(({ id }) => id),
      'search-page',
      close.id,
    ]);
    await press(all, 'Enter');
    expect(title.openRecall).toHaveBeenCalledOnce();

    const threads = renderPalette({ initialTab: 'threads', useRecall });
    await type(threads, query);
    expect(optionIds(threads)).toEqual([title.id]);
  }
);

it.each([false, true])('lists a late word hit once after interaction=%s', async (interacted) => {
  const row = downloadedHit(1);
  const props = { useRecall: paletteHistory([], [], [row]) };
  setMessages({ status: 'done' });
  const view = renderPalette(props);
  await type(view, 'walrus');
  expect(sectionOptionIds(view, 'related')).toEqual([row.id]);
  if (interacted) await chooseHistoryRow(view, row.id, 'hover');
  props.useRecall.add([row]);
  await act(async () => view.update(paletteElement(props)));
  expect(optionIds(view)).toEqual(interacted ? ['search-page', row.id] : [row.id, 'search-page']);
  expect(sectionOptionIds(view, 'related')).toEqual(interacted ? [row.id] : []);
});

it('reports no message hits when the only meaning match is already in Threads', async () => {
  const title = historyTitle(1, 'Cam conf sheet');
  setMessages({ status: 'done' });
  const view = renderPalette({ useRecall: paletteHistory([title], [], [title]) });
  await type(view, 'camera configuration');
  expect(sectionOptionIds(view, 'threads')).toEqual([title.id]);
  expect(view.root.findAllByProps({ 'data-note': 'messages-note' }).map(textOf)).toEqual([
    'No results found for “camera configuration”',
  ]);
});

it.each([
  ['"camera configuration"', 'Cam conf sheet', 'none'],
  ['"fix login bug"', 'Fix login bug', 'messages'],
  ['camera, config?', 'Cam conf sheet', 'threads'],
  ['fix: login bug', 'Fix login bug', 'messages'],
  ['follow-up notes', 'Follow the notes', 'messages'],
  ['how to use git?', 'How to use GitHub', 'messages'],
  ['fix: straße', 'Fix Straße', 'messages'],
  ['カメラ設定ガイド', 'カメラ設定 ガイド', 'threads'],
  ['kubernetes', 'Kube upgrade notes', 'threads'],
  ['git', 'Pairing on Git basics', 'threads'],
  ['android', 'And now for tea', 'messages'],
  ['documentation', 'DocuSign Doc review', 'messages'],
  ['12345', 'Batch 1234 release', 'messages'],
] as const)('places %s with title %s in %s', async (query, name, section) => {
  const title = historyTitle(1, name);
  setMessages({ status: 'done' });
  const view = renderPalette({ useRecall: paletteHistory([title]) });
  await type(view, query);
  expect(sectionOptionIds(view, 'threads')).toEqual(section === 'threads' ? [title.id] : []);
  expect(optionIds(view)).toEqual(section === 'none' ? ['search-page'] : [title.id, 'search-page']);
});

it('does not promote a title just because a hidden Markdown address matches', async () => {
  const published = historyTitle(1, 'Cam conf [Guide](https://example.test/config.js)');
  // Downloaded history indexes the visible link label, not the address.
  const indexed = { ...published, summaryText: 'Cam conf Guide' };
  const source = { ...FIXTURE_SOURCE, threads: [published] };
  setMessages({ status: 'done' });
  const view = renderPalette({ source, useRecall: paletteHistory([indexed]) });
  await type(view, 'camera config.js');
  expect(sectionOptionIds(view, 'threads')).toEqual([]);
  expect(sectionOptionIds(view, 'messages')).toEqual([indexed.id, 'search-page']);
});

it('keeps an eligible title in Messages when the local Threads section is full', async () => {
  const title = historyTitle(0, 'Cam conf sheet');
  const threads = Array.from({ length: 5 }, (_, i) =>
    historyTitle(i + 1, `Camera configuration local ${i}`)
  );
  setMessages({ status: 'done' });
  const view = renderPalette({
    source: { ...FIXTURE_SOURCE, threads },
    useRecall: paletteHistory([title]),
  });
  await type(view, 'camera configuration');
  expect(sectionOptionIds(view, 'threads')).toHaveLength(5);
  expect(sectionOptionIds(view, 'messages')).toEqual([title.id, 'search-page']);
});

it('shows a promoted history title before a server phrase without stealing Enter', async () => {
  const title = historyTitle(1, 'Cam conf sheet');
  const query = 'camera configuration';
  const message = messageHit(1);
  const reply = {
    ...message,
    snippet: 'Begin camera configuration now',
    recallRank: { key: message.id, ts: message.timestamp, tier: 5, score: 0, start: 0 },
  };
  const props = { useRecall: paletteHistory([title]) };
  setMessages({ status: 'loading' });
  const view = renderPalette(props);
  await type(view, query);
  expect(optionIds(view)).toEqual([title.id]);
  setMessages({ status: 'done', items: [reply] });
  await act(async () => view.update(paletteElement(props)));
  expect(optionIds(view)).toEqual([reply.id, 'search-page', title.id]);
  expect(sectionOptionIds(view, 'threads')).toEqual([title.id]);
  await press(view, 'Enter');
  expect(title.openRecall).toHaveBeenCalledOnce();
  expect(reply.onSelect).not.toHaveBeenCalled();
});

it.each(['arrow', 'hover'] as const)(
  'keeps shown rows in place when history arrives after %s',
  async (method) => {
    const title = historyTitle(1, 'Cam conf sheet');
    const reply = { ...messageHit(1), snippet: 'Camera is waiting for configuration' };
    const history = paletteHistory([title]);
    let answered = false;
    const props = {
      useRecall: (...args: Parameters<typeof history>) =>
        answered ? history(...args) : { items: [], ready: true },
    };
    setMessages({ status: 'done', items: [reply] });
    const view = renderPalette(props);
    await type(view, 'camera configuration');
    expect(optionIds(view)).toEqual([reply.id, 'search-page']);
    await chooseHistoryRow(view, 'search-page', method);
    answered = true;
    await act(async () => view.update(paletteElement(props)));
    expect(optionIds(view)).toEqual([reply.id, 'search-page']);
    expect(selectedId(view)).toBe('search-page');
  }
);

it.each([
  ['login bug', 'Fix login bug', 'We have a login bug in prod', 'Bug in the login page', true],
  [
    'camera configuration',
    'Camera configuration notebook',
    'Begin camera configuration now',
    'Cam conf sheet',
    false,
  ],
] as const)(
  'leads with the history title and whole-phrase message for %s',
  async (query, name, body, weaker, local) => {
    const title = historyTitle(1, name);
    const other = historyTitle(2, weaker);
    const message = messageHit(1);
    const reply = {
      ...message,
      snippet: body,
      recallRank: { key: message.id, ts: message.timestamp, tier: 5, score: 0, start: 0 },
    };
    setMessages({ status: 'done', items: [reply] });
    const view = renderPalette({
      source: { ...FIXTURE_SOURCE, threads: local ? [other] : [] },
      useRecall: paletteHistory(local ? [title] : [title, other]),
    });
    await type(view, query);
    expect(optionIds(view)).toEqual([title.id, reply.id, 'search-page', other.id]);
    expect(sectionOptionIds(view, 'messages')).toEqual([title.id, reply.id, 'search-page']);
    expect(sectionOptionIds(view, 'threads')).toEqual([other.id]);
  }
);

it.each(['arrow', 'hover'] as const)(
  'keeps a whole-phrase title above See all results after %s',
  async (method) => {
    const title = historyTitle(1, 'Camera configurations');
    const reply = { ...downloadedHit(1), snippet: 'Camera configuration is ready' };
    const props = { useRecall: paletteHistory([title], [reply]) };
    setMessages({ status: 'loading' });
    const view = renderPalette(props);
    await type(view, 'camera configuration');
    expect(optionIds(view)).toEqual([reply.id, title.id, 'search-page']);
    await chooseHistoryRow(view, title.id, method);
    setMessages({ status: 'done' });
    await act(async () => view.update(paletteElement(props)));
    expect(optionIds(view)).toEqual([reply.id, title.id, 'search-page']);
    expect(selectedId(view)).toBe(title.id);
  }
);

it.each([
  ['Camera configuration guide', 5],
  ['Configuration for the camera', 3],
] as const)('keeps a server title in Messages when history also finds %s', async (name, tier) => {
  const title = historyTitle(1, name);
  const server = {
    ...messageHit(1),
    id: title.id,
    snippet: title.summaryText,
    recallRank: { key: title.id, ts: 1, tier, score: 0, start: 0 },
  };
  const history = paletteHistory([title]);
  let answered = false;
  const props = {
    useRecall: (...args: Parameters<typeof history>) =>
      answered ? history(...args) : { items: [], ready: false },
  };
  setMessages({ status: 'done', items: [server] });
  const view = renderPalette(props);
  await type(view, 'camera configuration');
  expect(optionIds(view)).toEqual([title.id, ...(tier === 5 ? ['search-page'] : [])]);
  answered = true;
  await act(async () => view.update(paletteElement(props)));
  expect(optionIds(view)).toEqual([title.id, 'search-page']);
  expect(sectionOptionIds(view, 'messages')).toEqual([title.id, 'search-page']);
  await press(view, 'Enter');
  expect(title.openRecall).toHaveBeenCalledOnce();
});

it('updates the ranked quick title from newer server evidence before sync', async () => {
  const old = { ...historyTitle(1, 'Roadmap draft'), openRecall: undefined, onSelect: vi.fn() };
  const room = { ...FIXTURE_SOURCE.rooms[0]!, name: 'Roadmap' };
  const props = { source: { ...FIXTURE_SOURCE, threads: [old], rooms: [room] } };
  const view = renderPalette(props);
  await type(view, 'roadmap');
  expect(sectionOptionIds(view, 'threads')).toEqual([old.id]);
  expect(JSON.stringify(view.toJSON())).toContain('draft');
  const ranked = [room.id, old.id];
  expect(optionIds(view).filter((id) => ranked.includes(id))).toEqual(ranked);
  setMessages({
    status: 'done',
    items: [{ ...messageHit(1), id: old.id, snippet: 'Roadmap' }],
    titles: new Map([[old.id, { summaryText: 'Roadmap', eventTs: 5 }]]),
  });
  await act(async () => view.update(paletteElement(props)));
  expect(sectionOptionIds(view, 'threads')).toEqual([old.id]);
  expect(optionIds(view).filter((id) => id === old.id)).toHaveLength(1);
  expect(optionIds(view).filter((id) => ranked.includes(id))).toEqual(ranked);
  expect(JSON.stringify(view.toJSON())).not.toContain('draft');
});

it('reveals direction controls in a warm server title and marks its visible match', async () => {
  const title = { ...historyTitle(1, 'Roadmap draft'), openRecall: undefined };
  const props = { source: { ...FIXTURE_SOURCE, threads: [title] } };
  const view = renderPalette(props);
  await type(view, 'roadmap');
  setMessages({
    status: 'done',
    titles: new Map([[title.id, { summaryText: '\u202e Roadmap', eventTs: 5 }]]),
  });
  await act(async () => view.update(paletteElement(props)));
  const row = view.root.findByProps({ role: 'option', 'data-item-id': title.id });
  const shown = row.findByProps({ 'data-palette-title': true });
  expect(shown.children).toContain('<U+202E> ');
  expect(shown.findByType('mark').children).toEqual(['Roadmap']);
});

it('keeps and marks a warm quoted title with a direction mark between words', async () => {
  const title = {
    ...historyTitle(1, 'Blue spark draft'),
    openRecall: undefined,
    onSelect: vi.fn(),
  };
  const props = {
    source: { ...FIXTURE_SOURCE, threads: [title] },
    useRecall: () => ({ items: [], ready: false, busy: true }),
  };
  setMessages({ status: 'loading' });
  const view = renderPalette(props);
  await type(view, '"blue spark"');
  expect(sectionOptionIds(view, 'threads')).toEqual([title.id]);
  await chooseHistoryRow(view, title.id, 'arrow');

  setMessages({
    status: 'done',
    items: [{ ...messageHit(1), snippet: 'Blue spark launch checklist' }],
    titles: new Map([[title.id, { summaryText: 'Blue \u200f spark approved', eventTs: 5 }]]),
  });
  await act(async () => view.update(paletteElement(props)));
  expect(sectionOptionIds(view, 'threads')).toEqual([title.id]);
  expect(selectedId(view)).toBe(title.id);
  const row = view.root.findByProps({ role: 'option', 'data-item-id': title.id });
  const shown = row.findByProps({ 'data-palette-title': true });
  expect(getInput(view).props['aria-activedescendant']).toBe(row.props.id);
  expect(
    shown.children.map((child) => (typeof child === 'string' ? child : textOf(child))).join('')
  ).toBe('Blue <U+200F> spark approved');
  expect(shown.findAllByType('mark').map(textOf)).toEqual(['Blue', 'spark']);
  expect(JSON.stringify(view.toJSON())).not.toContain('\u200f');
  await press(view, 'Enter');
  expect(title.onSelect).toHaveBeenCalledOnce();
});

it.each([
  ['all', true, false],
  ['messages', true, false],
  ['all', false, true],
  ['messages', false, true],
  ['all', true, 'reply only'],
  ['messages', true, 'reply only'],
  ['all', false, 'reply only'],
  ['messages', false, 'reply only'],
] as const)(
  'shows the current title beside the selected reply on %s (newer server: %s, page: %s)',
  async (initialTab, serverNewer, page) => {
    const replyOnly = page === 'reply only';
    const draft = 'Blue spark draft';
    const approved = 'Blue spark approved';
    const title = historyTitle(1, serverNewer ? draft : approved);
    const titleInfo = {
      eventId: '$downloaded-title',
      eventTs: serverNewer ? 2 : 3,
      summaryText: title.summaryText,
    };
    const reply = {
      ...downloadedHit(1),
      snippet: 'Blue spark launch checklist',
      threadName: title.summaryText,
      threadTitleKey: title.id,
      titleInfo,
    };
    const props = { initialTab, useRecall: paletteHistory([{ ...title, titleInfo }], [reply]) };
    setMessages({ status: 'loading' });
    const view = renderPalette(props);
    await type(view, '"blue spark"');
    await chooseHistoryRow(view, reply.id, 'arrow');

    const serverText = serverNewer ? approved : draft;
    const serverTitle = { ...messageHit(2), id: title.id, snippet: serverText };
    const serverInfo = {
      eventId: '$server-title',
      eventTs: serverNewer ? 3 : 2,
      summaryText: serverText,
    };
    const serverReply = {
      ...messageHit(1),
      threadName: serverText,
      threadTitleKey: title.id,
      titleInfo: serverInfo,
      snippet: 'Server reply',
    };
    const distinct = { ...serverReply, ...messageHit(3), snippet: 'Blue spark server-only reply' };
    setMessages({
      status: 'done',
      items: replyOnly
        ? [serverReply, distinct]
        : page
          ? [serverTitle, serverReply, distinct]
          : [serverTitle],
      titles: replyOnly
        ? new Map()
        : new Map([[title.id, { ...serverInfo, openTitle: vi.fn(async () => true) }]]),
    });
    await act(async () => view.update(paletteElement(props)));
    expect(optionIds(view).filter((id) => id === reply.id)).toHaveLength(1);
    expect(selectedId(view)).toBe(reply.id);
    const row = view.root.findByProps({ role: 'option', 'data-item-id': reply.id });
    expect(row.findAllByType('bdi').map(textOf)).toContain(approved);
    expect(textOf(row)).not.toContain(draft);
    expect(textOf(row)).toContain(reply.snippet);
    if (page) {
      const item = view.root.findByProps({ role: 'option', 'data-item-id': distinct.id });
      expect(item.findAllByType('bdi').map(textOf)).toContain(approved);
      expect(textOf(item)).toContain(distinct.snippet);
    }
    if (replyOnly && serverNewer) expect(optionIds(view)).not.toContain(title.id);
    else
      expect(textOf(view.root.findByProps({ role: 'option', 'data-item-id': title.id }))).toContain(
        approved
      );
    await press(view, 'Enter');
    expect(reply.openRecall).toHaveBeenCalledOnce();
    expect(serverReply.onSelect).not.toHaveBeenCalled();
  }
);

it.each(['visible', 'older download', 'capped', 'absent'] as const)(
  'keeps the reply title across tab switches when quick is %s',
  async (mode) => {
    const old = historyTitle(1, 'Blue spark draft');
    const summaryText = 'Blue spark approved';
    const quick = {
      ...old,
      summaryText,
      titleInfo: { eventId: '$quick', eventTs: 3, summaryText },
      openRecall: undefined,
      onSelect: vi.fn(),
    };
    const reply = {
      ...downloadedHit(1),
      snippet: 'Blue spark launch checklist',
      highlights: ['blue', 'spark'],
      threadName: 'Plan the waterfront exhibition.',
      threadTitleKey: quick.id,
    };
    const titles =
      mode === 'older download'
        ? [{ ...old, titleInfo: { eventId: '$older', eventTs: 2, summaryText: old.summaryText } }]
        : [];
    const threads = mode === 'absent' ? [] : [quick];
    if (mode === 'capped') {
      threads.push(
        ...Array.from({ length: 5 }, (_, i) => ({
          ...quick,
          ...historyTitle(i + 2, 'Blue spark'),
          titleInfo: quick.titleInfo,
          openRecall: undefined,
        }))
      );
    }
    setMessages({ status: 'done' });
    const view = renderPalette({
      source: { ...FIXTURE_SOURCE, threads },
      useRecall: paletteHistory(titles, [reply]),
    });
    await type(view, '"blue spark"');
    for (const tab of ['all', 'messages', 'all']) {
      const button = getTabs(view).find(({ props }) => props['data-tab'] === tab);
      await act(async () => button!.props.onClick());
      expect(selectedTab(view)).toBe(tab);
      if (tab === 'all' && mode === 'capped')
        expect(sectionOptionIds(view, 'threads')).toHaveLength(5);
      const allQuick = tab === 'all' && (mode === 'visible' || mode === 'older download');
      expect(optionIds(view).includes(quick.id)).toBe(allQuick);
      const row = view.root.findByProps({ role: 'option', 'data-item-id': reply.id });
      expect(row.findAllByType('bdi').map(textOf)).toContain(
        mode === 'absent' ? reply.threadName : summaryText
      );
      expect(row.findAllByType('mark').map(textOf)).toEqual(['Blue', 'spark']);
    }
    await chooseHistoryRow(view, reply.id, 'arrow');
    await press(view, 'Enter');
    expect(reply.openRecall).toHaveBeenCalledOnce();
    expect(quick.onSelect).not.toHaveBeenCalled();
  }
);

it.each([
  ['all', 'downloaded newer'],
  ['messages', 'downloaded newer'],
  ['all', 'server newer'],
  ['messages', 'server newer'],
  ['all', 'equivalent copy'],
  ['messages', 'equivalent copy'],
  ['messages', 'same label and edit, different notice'],
] as const)(
  'keeps only the verified current server title on %s with %s evidence',
  async (initialTab, order) => {
    const title = historyTitle(1, 'Budget approved');
    const snippet = 'Blue spark draft';
    const server = { ...messageHit(2), id: title.id, snippet, highlights: ['blue', 'spark'] };
    const serverInfo = {
      eventId: '$server-title',
      replacingEventId: '$server-revision',
      eventTs: 3,
      summaryText: snippet,
      openTitle: vi.fn(async () => true),
    };
    const titleInfo =
      order === 'equivalent copy'
        ? { ...serverInfo, messageCount: 5 }
        : order === 'same label and edit, different notice'
          ? { ...serverInfo, eventId: '$history', eventTs: 4 }
          : {
              eventId: '$history',
              eventTs: order === 'downloaded newer' ? 4 : 2,
              summaryText: title.summaryText,
            };
    const reply = {
      ...downloadedHit(1),
      snippet: 'Blue spark launch checklist',
      threadName: titleInfo.summaryText,
      threadTitleKey: title.id,
      titleInfo,
    };
    const ordinary = { ...messageHit(3), snippet: server.snippet, highlights: server.highlights };
    const props = { initialTab, useRecall: paletteHistory([title], [reply]) };
    setMessages({ status: 'loading' });
    const view = renderPalette(props);
    await type(view, '"blue spark"');
    await chooseHistoryRow(view, reply.id, 'arrow');

    setMessages({
      status: 'done',
      items: [server, ordinary],
      titles: new Map([[title.id, serverInfo]]),
    });
    await act(async () => view.update(paletteElement(props)));
    const withhold =
      order === 'downloaded newer' || order === 'same label and edit, different notice';
    expect(sectionOptionIds(view, 'messages')).toEqual([
      reply.id,
      ...(withhold ? [] : [server.id]),
      ordinary.id,
      'search-page',
    ]);
    expect(selectedId(view)).toBe(reply.id);
    const row = view.root.findByProps({ role: 'option', 'data-item-id': reply.id });
    expect(row.findAllByType('bdi').map(textOf)).toContain(
      withhold ? titleInfo.summaryText : snippet
    );
    const ordinaryRow = view.root.findByProps({ role: 'option', 'data-item-id': ordinary.id });
    expect(ordinaryRow.findAllByType('mark').map(textOf)).toEqual(['Blue', 'spark']);
    if (!withhold) await chooseHistoryRow(view, server.id, 'arrow');
    await press(view, 'Enter');
    expect(server.onSelect).toHaveBeenCalledTimes(withhold ? 0 : 1);
    expect(reply.openRecall).toHaveBeenCalledTimes(withhold ? 1 : 0);
    expect(serverInfo.openTitle).not.toHaveBeenCalled();
    expect(ordinary.onSelect).not.toHaveBeenCalled();
  }
);

it.each([
  ['all', true],
  ['messages', true],
  ['messages', 'with Recall'],
  ['all', false],
  ['messages', false],
] as const)(
  'drops a withdrawn quick title but keeps other hits on %s (surviving title: %s)',
  async (initialTab, mode) => {
    const withRecall = mode === 'with Recall';
    const survives = !!mode;
    const stale = historyTitle(1, 'Blue spark plan');
    const titleInfo = { eventId: '$plan', eventTs: 2, summaryText: stale.summaryText };
    const quick = { ...stale, titleInfo, openRecall: undefined, onSelect: vi.fn() };
    const props = {
      initialTab,
      source: { ...FIXTURE_SOURCE, threads: [quick] },
      // Also check that a known withdrawal can veto an old downloaded title, not just quick.
      useRecall: paletteHistory(survives && !withRecall ? [] : [{ ...stale, titleInfo }]),
    };
    setMessages({ status: 'loading' });
    const view = renderPalette(props);
    await type(view, '"blue spark"');
    if (withRecall) await chooseHistoryRow(view, quick.id, 'arrow');
    const draft = { ...messageHit(1), id: quick.id, snippet: 'Blue spark draft' };
    const draftInfo = { eventId: '$draft', eventTs: 1, summaryText: draft.snippet };
    const openTitle = vi.fn(async () => true);
    const clear = { eventId: '$plan', eventTs: 3, replacingEventId: '$ordinary' };
    const ordinary = {
      ...messageHit(2),
      snippet: 'Blue spark ordinary',
      highlights: ['blue', 'spark'],
      threadTitleKey: quick.id,
    };
    setMessages({
      status: 'done',
      items: survives ? [draft, ordinary] : [ordinary],
      titles: new Map(survives ? [[quick.id, { ...draftInfo, openTitle }]] : []),
      titleRevisions: new Map([[quick.id, survives ? [clear, draftInfo] : [clear]]]),
    });
    await act(async () => view.update(paletteElement(props)));
    expect(optionIds(view).filter((id) => id === quick.id)).toHaveLength(survives ? 1 : 0);
    if (survives)
      expect(
        textOf(view.root.findByProps({ role: 'option', 'data-item-id': quick.id })).replace(
          /\s+/g,
          ' '
        )
      ).toContain(draft.snippet);
    const item = view.root.findByProps({ role: 'option', 'data-item-id': ordinary.id });
    expect(item.findAllByType('mark').map(textOf)).toEqual(['Blue', 'spark']);
    if (survives) expect(item.findAllByType('bdi').map(textOf)).toContain(draft.snippet);
    if (withRecall) expect(selectedId(view)).toBe(quick.id);
    await chooseHistoryRow(view, survives ? quick.id : ordinary.id, 'arrow');
    await press(view, 'Enter');
    expect(draft.onSelect).toHaveBeenCalledTimes(
      survives && !withRecall && initialTab === 'messages' ? 1 : 0
    );
    expect(openTitle).toHaveBeenCalledTimes(withRecall ? 1 : 0);
    expect(quick.onSelect).toHaveBeenCalledTimes(survives && initialTab === 'all' ? 1 : 0);
    expect(ordinary.onSelect).toHaveBeenCalledTimes(survives ? 0 : 1);
    expect(stale.openRecall).not.toHaveBeenCalled();
  }
);

it.each(['room', 'tag', 'participant', 'title only'])(
  'rematches a withdrawn quick title against its %s match',
  async (field) => {
    const stale = historyTitle(1, 'Invoices plan');
    const quick = {
      ...stale,
      openRecall: undefined,
      titleInfo: { eventId: '$notice', eventTs: 2, summaryText: stale.summaryText },
      untitledSummaryText: 'Plan the harbor exhibit.',
      roomName: field === 'room' ? 'Invoices workshop' : 'Studio',
      tags: field === 'tag' ? ['invoices'] : [],
      participantNames: field === 'participant' ? ['Invoices team'] : [],
      recentVisitRank: 0,
      onSelect: vi.fn(),
    };
    const control = { ...historyTitle(2, 'Budget discussion'), roomName: 'Invoices workshop' };
    const props = { source: { ...FIXTURE_SOURCE, threads: [quick, control] } };
    setMessages({ status: 'loading' });
    const view = renderPalette(props);
    await type(view, 'invoices');
    expect(sectionOptionIds(view, 'threads')).toEqual([quick.id, control.id]);
    await chooseHistoryRow(view, quick.id, 'arrow');

    setMessages({
      status: 'done',
      items: [{ ...messageHit(1), snippet: 'Invoices are ready', threadTitleKey: quick.id }],
      titleRevisions: new Map([
        [quick.id, [{ eventId: '$notice', replacingEventId: '$ordinary', eventTs: 3 }]],
      ]),
    });
    await act(async () => view.update(paletteElement(props)));
    if (field === 'title only') {
      expect(sectionOptionIds(view, 'threads')).toEqual([control.id]);
      expect(optionIds(view)).not.toContain(quick.id);
    } else {
      expect(sectionOptionIds(view, 'threads')).toEqual([quick.id, control.id]);
      expect(selectedId(view)).toBe(quick.id);
      const row = view.root.findByProps({ role: 'option', 'data-item-id': quick.id });
      const title = row.findByProps({ 'data-palette-title': true });
      expect(textOf(title)).toBe(quick.untitledSummaryText);
      expect(title.findAllByType('mark')).toHaveLength(0);
      expect(row.findAllByType('mark').map(textOf)).toEqual(field === 'room' ? ['Invoices'] : []);
      await press(view, 'Enter');
      expect(quick.onSelect).toHaveBeenCalledOnce();
    }
  }
);

it.each([true, false])(
  'shares the current quick title with a distinct reply (newer server: %s)',
  async (serverNewer) => {
    const draft = 'Blue spark draft';
    const approved = 'Blue \u200f spark approved';
    const summaryText = serverNewer ? draft : approved;
    const quick = {
      ...historyTitle(1, summaryText),
      titleInfo: { eventId: '$quick', eventTs: serverNewer ? 2 : 3, summaryText },
      openRecall: undefined,
      onSelect: vi.fn(),
    };
    const props = { source: { ...FIXTURE_SOURCE, threads: [quick] } };
    setMessages({ status: 'loading' });
    const view = renderPalette(props);
    await type(view, '"blue spark"');
    await chooseHistoryRow(view, quick.id, 'arrow');
    const serverText = serverNewer ? approved : draft;
    const reply = {
      ...messageHit(1),
      snippet: 'Blue spark server-only reply',
      threadName: serverText,
      threadTitleKey: quick.id,
      titleInfo: { eventId: '$server', eventTs: serverNewer ? 3 : 2, summaryText: serverText },
    };
    setMessages({ status: 'done', items: [reply], titles: new Map() });
    await act(async () => view.update(paletteElement(props)));
    expect(sectionOptionIds(view, 'threads')).toEqual([quick.id]);
    expect(selectedId(view)).toBe(quick.id);
    const title = view.root.findByProps({ role: 'option', 'data-item-id': quick.id });
    expect(textOf(title).replace(/\s+/g, ' ')).toContain('Blue <U+200F> spark approved');
    expect(title.findAllByType('mark').map(textOf)).toEqual(['Blue', 'spark']);
    const item = view.root.findByProps({ role: 'option', 'data-item-id': reply.id });
    expect(item.findAllByType('bdi').map(textOf)).toContain('Blue <U+200F> spark approved');
    expect(textOf(item)).toContain(reply.snippet);
    await press(view, 'Enter');
    expect(quick.onSelect).toHaveBeenCalledOnce();
    expect(reply.onSelect).not.toHaveBeenCalled();
  }
);

it.each([
  ['all', 5],
  ['threads', 50],
] as const)(
  'backfills the %s quick thread limit after a stale title stops matching',
  async (tab, limit) => {
    const quick = Array.from({ length: limit + 1 }, (_, i) => {
      const row = historyTitle(i, `Invoices plan ${i}`);
      return {
        ...row,
        openRecall: undefined,
        sortRank: limit - i,
        titleInfo: { eventId: `$notice-${i}`, eventTs: 1, summaryText: row.summaryText },
        onSelect: vi.fn(),
      };
    });
    const props = { initialTab: tab, source: { ...FIXTURE_SOURCE, threads: quick } };
    setMessages({ status: 'loading' });
    const view = renderPalette(props);
    await type(view, 'invoices');
    expect(sectionOptionIds(view, 'threads')).toEqual(quick.slice(0, limit).map(({ id }) => id));
    await chooseHistoryRow(view, quick[2]!.id, 'arrow');

    setMessages({
      status: 'done',
      ...(tab === 'threads'
        ? { canUseTitle: (_key, info) => info?.eventId !== '$notice-0' }
        : {
            items: [
              {
                ...messageHit(1),
                snippet: 'Invoices are ready',
                threadTitleKey: quick[0]!.id,
                titleInfo: {
                  eventId: '$current-notice',
                  eventTs: 2,
                  summaryText: 'Budget approved',
                },
              },
            ],
          }),
    });
    await act(async () => view.update(paletteElement(props)));
    expect(sectionOptionIds(view, 'threads')).toEqual(quick.slice(1).map(({ id }) => id));
    expect(selectedId(view)).toBe(quick[2]!.id);
    const backfill = view.root.findByProps({ role: 'option', 'data-item-id': quick[limit]!.id });
    expect(backfill.findAllByType('mark').map(textOf)).toEqual(['Invoices']);
    await act(async () => backfill.props.onClick());
    expect(quick[limit]!.onSelect).toHaveBeenCalledOnce();
    if (tab === 'threads')
      expect(useMessages).toHaveBeenLastCalledWith(expect.anything(), false, expect.anything());
  }
);

it.each(['hover', 'untouched', 'unverified'] as const)(
  'reuses the existing quick slot for a Recall-only retitle (%s)',
  async (variant) => {
    const title = historyTitle(1, 'Photography draft');
    const old = {
      ...title,
      titleInfo: { eventId: '$draft', eventTs: 2, summaryText: title.summaryText },
    };
    const quick = {
      ...old,
      openRecall: undefined,
      fromRecentVisit: true as const,
      onSelect: vi.fn(),
    };
    const control = {
      ...historyTitle(0, 'Photography references'),
      openRecall: undefined,
      sortRank: -1,
    };
    const history = paletteHistory([old]);
    const props = { source: { ...FIXTURE_SOURCE, threads: [quick, control] }, useRecall: history };
    const replies = Array.from({ length: 3 }, (_, i) => messageHit(i));
    setMessages({ status: 'done', items: replies });
    const view = renderPalette(props);
    await type(view, 'photography');
    expect(sectionOptionIds(view, 'messages')).toHaveLength(4);
    expect(sectionOptionIds(view, 'threads')).toEqual([quick.id, control.id]);
    const option = () => view.root.findByProps({ role: 'option', 'data-item-id': quick.id });
    expect(option().findAllByType('mark').map(textOf)).toEqual(['Photography']);
    if (variant === 'hover') await chooseHistoryRow(view, quick.id, 'hover');

    const openTitle = vi.fn(async () => true);
    const newer = { eventId: '$winter', eventTs: 3, summaryText: 'Winter plans: Photo' };
    const newcomer = historyTitle(2, 'Photography notes');
    if (variant === 'hover') history.add([newcomer]);
    setMessages({
      titles: new Map([[quick.id, { ...newer, ...(variant !== 'unverified' && { openTitle }) }]]),
    });
    await act(async () => view.update(paletteElement(props)));
    if (variant === 'unverified') {
      expect(optionIds(view)).not.toContain(quick.id);
    } else {
      expect(optionIds(view).filter((id) => id === quick.id)).toHaveLength(1);
      expect(optionIds(view)).not.toContain(newcomer.id);
      expect(option().findAllByType('mark')).toHaveLength(0);
      expect(textOf(option())).toContain(newer.summaryText);
      expect(sectionOptionIds(view, 'threads')).toEqual([quick.id, control.id]);
      if (variant === 'hover') {
        expect(selectedId(view)).toBe(quick.id);
        await press(view, 'Enter');
        expect(openTitle).toHaveBeenCalledOnce();
      }
    }
    if (variant === 'unverified') expect(openTitle).not.toHaveBeenCalled();
    expect(title.openRecall).not.toHaveBeenCalled();
    expect(quick.onSelect).not.toHaveBeenCalled();
  }
);

it('keeps a fresher downloaded title and its verified open when server search is behind', async () => {
  const title = historyTitle(1, 'Blue spark approved');
  const newer = {
    ...title,
    titleInfo: { eventId: '$new-title', eventTs: 3, summaryText: title.summaryText },
  };
  const props = { initialTab: 'messages' as const, useRecall: paletteHistory([newer]) };
  const view = renderPalette(props);
  await type(view, '"blue spark"');
  expect(optionIds(view)).toContain(title.id);
  setMessages({
    status: 'done',
    titles: new Map([
      [title.id, { summaryText: 'Blue glass', eventId: '$older-title', eventTs: 2 }],
    ]),
  });
  await act(async () => view.update(paletteElement(props)));
  expect(optionIds(view)).toContain(title.id);
  await chooseHistoryRow(view, title.id, 'arrow');
  await press(view, 'Enter');
  expect(title.openRecall).toHaveBeenCalledOnce();
});

it('keeps an equally current verified title when only the ordinary root matched the server', async () => {
  const title = historyTitle(1, 'Blue spark');
  const titleInfo = { eventId: '$title', eventTs: 3, summaryText: title.summaryText };
  const props = {
    initialTab: 'messages' as const,
    useRecall: () => ({ items: [{ ...title, titleInfo }] }),
  };
  const view = renderPalette(props);
  await type(view, '"blue spark"');
  expect(optionIds(view)).toContain(title.id);
  setMessages({
    status: 'done',
    items: [{ ...messageHit(1), snippet: 'Blue spark release checklist' }],
    titles: new Map([[title.id, { ...titleInfo }]]),
  });
  await act(async () => view.update(paletteElement(props)));
  expect(optionIds(view)).toContain(title.id);
  await chooseHistoryRow(view, title.id, 'arrow');
  await press(view, 'Enter');
  expect(title.openRecall).toHaveBeenCalledOnce();
});

it.each([
  ['Blue spark approved', 'Blue spark approved'],
  ['Blue \u200f spark approved', 'Blue <U+200F> spark approved'],
  ['New budget', undefined],
] as const)(
  'replaces a stale lexical title only with an eligible executable revision (%s)',
  async (summaryText, displayed) => {
    const title = historyTitle(1, 'Blue spark draft');
    const titleInfo = { eventId: '$older', eventTs: 2, summaryText: title.summaryText };
    const props = {
      initialTab: 'messages' as const,
      useRecall: paletteHistory([{ ...title, titleInfo }]),
    };
    const view = renderPalette(props);
    await type(view, '"blue spark"');
    expect(optionIds(view)).toContain(title.id);
    const openTitle = vi.fn(async () => true);
    const newer = { eventId: '$newer', eventTs: 3, summaryText, openTitle };
    setMessages({
      status: 'done',
      items: [{ ...messageHit(1), snippet: 'Blue spark release checklist' }],
      titles: new Map([[title.id, newer]]),
    });
    await act(async () => view.update(paletteElement(props)));
    if (displayed) {
      expect(optionIds(view)).toContain(title.id);
      expect(textOf(view.root.findByProps({ role: 'option', 'data-item-id': title.id }))).toContain(
        displayed
      );
      await chooseHistoryRow(view, title.id, 'arrow');
      await press(view, 'Enter');
      expect(openTitle).toHaveBeenCalledOnce();
    } else {
      expect(optionIds(view)).not.toContain(title.id);
      expect(openTitle).not.toHaveBeenCalled();
    }
    expect(title.openRecall).not.toHaveBeenCalled();
  }
);

it.each([
  ['threads', 'Photo lighting notes', 'Photo lighting checklist', 'arrow', false],
  ['threads', 'Photo lighting notes', 'Pho lighting checklist', 'hover', false],
  ['messages', 'Pho lighting notes', 'Photo lighting checklist', 'arrow', false],
  ['threads', 'Photo lighting notes', 'Photo lighting checklist', 'hover', true],
] as const)(
  'keeps a selected title in %s when %s becomes %s by %s (direct hit: %s)',
  async (section, before, after, method, direct) => {
    const title = historyTitle(1, before);
    const titleInfo = { eventId: '$old-photo-title', eventTs: 2, summaryText: before };
    const props = { useRecall: paletteHistory([{ ...title, titleInfo }]) };
    const replies = Array.from({ length: section === 'threads' ? 3 : 2 }, (_, n) => ({
      ...messageHit(n),
      snippet: `Photography reference ${n}`,
    }));
    setMessages({ status: 'done', items: replies });
    const view = renderPalette(props);
    await type(view, 'photography');
    expect(sectionOptionIds(view, 'messages')).toHaveLength(4);
    expect(sectionOptionIds(view, section)).toContain(title.id);
    await chooseHistoryRow(view, title.id, method);
    const shown = optionIds(view);

    const openTitle = vi.fn(async () => true);
    const newer = { eventId: '$new-photo-title', eventTs: 3, summaryText: after, openTitle };
    const directHit = { ...messageHit(5), id: title.id, snippet: after };
    setMessages({
      titles: new Map([[title.id, newer]]),
      ...(direct && { items: [...replies, directHit] }),
    });
    await act(async () => view.update(paletteElement(props)));
    expect(optionIds(view)).toEqual(shown);
    expect(sectionOptionIds(view, section)).toContain(title.id);
    expect(selectedId(view)).toBe(title.id);
    expect(textOf(view.root.findByProps({ role: 'option', 'data-item-id': title.id }))).toContain(
      after
    );
    await press(view, 'Enter');
    expect(openTitle).toHaveBeenCalledOnce();
    expect(title.openRecall).not.toHaveBeenCalled();
    expect(directHit.onSelect).not.toHaveBeenCalled();
  }
);

it('keeps the indexed label, rank and verified open together in Related', async () => {
  const title = historyTitle(1, 'River sampling');
  const recallRank = { key: title.id, start: 0, tier: 0, ts: 1, score: 0.81 };
  const related = {
    ...title,
    related: true,
    recallRank,
    titleInfo: { summaryText: title.summaryText, eventTs: 9 },
  };
  const reply = { ...messageHit(1), threadTitleKey: title.id, threadName: 'Payroll' };
  const view = renderPalette({ initialTab: 'messages', useRecall: () => ({ items: [related] }) });
  await type(view, 'water quality');
  setMessages({
    status: 'done',
    items: [reply],
    titles: new Map([[title.id, { summaryText: 'Payroll', eventTs: 5 }]]),
  });
  await act(async () =>
    view.update(paletteElement({ initialTab: 'messages', useRecall: () => ({ items: [related] }) }))
  );
  const sections: CommandPaletteListSection[] =
    view.root.findByType(CommandPaletteList).props.sections;
  expect(sections.find(({ id }) => id === 'related')?.items[0]).toMatchObject({
    summaryText: 'River sampling',
    recallRank,
    openRecall: title.openRecall,
  });
  const replyRow = view.root.findByProps({ role: 'option', 'data-item-id': reply.id });
  expect(replyRow.findAllByType('bdi').map(textOf)).toContain('Payroll');
  await chooseHistoryRow(view, title.id, 'arrow');
  await press(view, 'Enter');
  expect(title.openRecall).toHaveBeenCalledOnce();
});

it('shows the eligible one-word history title even below fifty messages and five weaker titles', async () => {
  const title = historyTitle(0, 'Photo lighting notes');
  const others = Array.from({ length: 5 }, (_, i) => historyTitle(i + 1, `Pho lunch ${i}`));
  const replies = Array.from({ length: 52 }, (_, i) => ({
    ...downloadedHit(i),
    snippet: `Photography practice ${i}`,
  }));
  setMessages({ status: 'done' });
  const view = renderPalette({ useRecall: paletteHistory([title, ...others], replies) });
  await type(view, 'photography');
  expect(optionIds(view)[0]).toBe(title.id);
  expect(sectionOptionIds(view, 'threads')).toEqual([title.id]);
});

it('leaves eligible history titles in Messages on the Messages tab', async () => {
  const title = historyTitle(1, 'Cam conf sheet');
  setMessages({ status: 'done' });
  const view = renderPalette({ initialTab: 'messages', useRecall: paletteHistory([title]) });
  await type(view, 'camera configuration');
  expect(sectionOptionIds(view, 'threads')).toEqual([]);
  expect(sectionOptionIds(view, 'messages')).toEqual([title.id, 'search-page']);
});

it.each([
  [1, 'arrow'],
  [1, 'hover'],
  [5, 'arrow'],
  [5, 'hover'],
] as const)(
  'holds %i shown history titles after %s when stronger candidates are indexed',
  async (shown, method) => {
    const title = historyTitle(0, 'Cam conf sheet');
    const initial = Array.from({ length: shown - 1 }, (_, i) =>
      historyTitle(i + 1, `Cam conf notes ${i}`)
    );
    const props = { useRecall: paletteHistory([title, ...initial]) };
    setMessages({ status: 'done' });
    const view = renderPalette(props);
    await type(view, 'camera configuration');
    const before = optionIds(view);
    expect(sectionOptionIds(view, 'threads')).toHaveLength(shown);
    await chooseHistoryRow(view, title.id, method);

    props.useRecall.add(
      Array.from({ length: 6 - shown }, (_, i) =>
        historyTitle(
          i + shown,
          shown === 1 ? `Cam conf digest ${i}` : 'Camera test configuration digest'
        )
      )
    );
    await act(async () => view.update(paletteElement(props)));
    expect(optionIds(view)).toEqual(before);
    expect(selectedId(view)).toBe(title.id);
    await press(view, 'Enter');
    expect(title.openRecall).toHaveBeenCalledOnce();
  }
);

it.each([
  { method: 'arrow', promoted: true, serverHit: false },
  { method: 'hover', promoted: true, serverHit: false },
  { method: 'arrow', promoted: true, serverHit: true },
  { method: 'hover', promoted: true, serverHit: true },
  { method: 'arrow', promoted: false, serverHit: true },
] as const)(
  'keeps the selected row after $method (promoted title: $promoted, server hit: $serverHit)',
  async ({ method, promoted, serverHit }) => {
    const title = historyTitle(1, 'Cam conf sheet');
    const reply = { ...downloadedHit(1), snippet: 'Camera configuration is ready' };
    const hit = messageHit(2);
    const late = {
      ...hit,
      snippet: 'Begin camera configuration now',
      recallRank: { key: hit.id, ts: hit.timestamp, tier: 5, score: 0, start: 0 },
    };
    const props = { useRecall: paletteHistory(promoted ? [title] : [], [reply]) };
    setMessages({ status: 'loading' });
    const view = renderPalette(props);
    await type(view, 'camera configuration');
    const before = optionIds(view);
    expect(before).toEqual(
      promoted ? [reply.id, 'search-page', title.id] : [reply.id, 'search-page']
    );
    const selected = promoted ? title : reply;
    await chooseHistoryRow(view, selected.id, method);

    setMessages({ status: 'done', items: serverHit ? [late] : [] });
    await act(async () => view.update(paletteElement(props)));
    expect(optionIds(view)).toEqual(promoted ? before : [reply.id, late.id, 'search-page']);
    expect(selectedId(view)).toBe(selected.id);
    await press(view, 'Enter');
    expect(selected.openRecall).toHaveBeenCalledOnce();
  }
);

it.each([
  ['all', false],
  ['all', true],
  ['messages', false],
  ['messages', true],
] as const)(
  'shows downloaded words while the server loads on %s (warming: %s)',
  async (initialTab, busy) => {
    const title = historyTitle(1, 'Configuration for the camera');
    const allWords = { ...downloadedHit(1), snippet: 'Camera needs a new configuration' };
    const someWords = { ...downloadedHit(2), snippet: 'Camera needs a new battery' };
    const history = paletteHistory([title], [allWords, someWords], [downloadedHit(3)]);
    let answered = false;
    const props = {
      initialTab,
      useRecall: (...args: Parameters<typeof history>) =>
        answered ? { ...history(...args), busy } : { items: [], ready: false, busy: true },
    };
    setMessages({ status: 'loading' });
    const view = renderPalette(props);
    await type(view, 'camera configuration');
    expect(optionIds(view)).toEqual([]);
    answered = true;
    await act(async () => view.update(paletteElement(props)));
    expect(optionIds(view)).toEqual([title.id, allWords.id, ...(busy ? [] : [someWords.id])]);
    expect(sectionOptionIds(view, 'threads')).toEqual(initialTab === 'all' ? [title.id] : []);
  }
);

it('still adds a late server hit to Messages below a selected history title', async () => {
  const title = historyTitle(1, 'Cam conf sheet');
  const reply = { ...downloadedHit(1), snippet: 'Camera is waiting for configuration' };
  const late = { ...messageHit(2), snippet: 'Configuration of the camera' };
  const props = { useRecall: paletteHistory([title], [reply]) };
  setMessages({ status: 'loading' });
  const view = renderPalette(props);
  await type(view, 'camera configuration');
  expect(optionIds(view)).toEqual([title.id, reply.id]);
  await chooseHistoryRow(view, title.id, 'hover');

  setMessages({ status: 'done', items: [late] });
  await act(async () => view.update(paletteElement(props)));
  expect(optionIds(view)).toEqual([title.id, reply.id, late.id, 'search-page']);
  expect(selectedId(view)).toBe(title.id);
});

it('keeps downloaded rows visible but inactive until the next query answers', async () => {
  vi.useFakeTimers();
  try {
    const first = { ...downloadedHit(1), snippet: 'Paint the crimson spark' };
    const next = { ...downloadedHit(2), snippet: 'Paint the blue sprocket' };
    const history = paletteHistory([], [first, next]);
    let answered = false;
    const props = {
      useRecall: (...args: Parameters<typeof history>) =>
        answered ? history(...args) : { items: [], ready: false, busy: true },
      initialTab: 'messages' as const,
    };
    setMessages({ status: 'loading' });
    const view = renderPalette(props);
    answered = true;
    await type(view, 'crimson spark');
    const countLabel = () =>
      textOf(view.root.findByProps({ role: 'status', 'aria-live': 'polite' }));
    expect(optionIds(view)).toEqual([first.id]);
    expect(countLabel()).toBe('1 result');
    answered = false;
    await type(view, 'blue sprock');
    expect(optionIds(view)).toEqual([first.id]);
    expect.soft(countLabel()).toBe('1 result');
    expect(selectedId(view)).toBeUndefined();
    await press(view, 'Enter');
    const stale = view.root.findByProps({ role: 'option', 'data-item-id': first.id });
    await act(async () => stale.props.onClick());
    expect(first.openRecall).not.toHaveBeenCalled();
    answered = true;
    await act(async () => view.update(paletteElement(props)));
    expect(optionIds(view)).toEqual([next.id]);
    await press(view, 'Enter');
    expect(next.openRecall).toHaveBeenCalledOnce();

    answered = false;
    await type(view, 'copper lantern');
    expect(optionIds(view)).toEqual([next.id]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(599);
    });
    expect(optionIds(view)).toEqual([next.id]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect.soft(optionIds(view)).toEqual([]);
    expect(selectedId(view)).toBeUndefined();
    expect(countLabel()).toBe('No results');
    await press(view, 'Enter');
    expect(next.openRecall).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it.each([350, 150])(
  'keeps rows inert when Backspace restores settled text after %i ms',
  async (delay) => {
    vi.useFakeTimers();
    try {
      const text = 'crimson spark';
      const first = { ...downloadedHit(1), snippet: 'Paint the crimson spark' };
      const next = { ...downloadedHit(2), snippet: 'Sketch the crimson spark' };
      const firstAnswer = paletteHistory([], [first]);
      const nextAnswer = paletteHistory([], [next]);
      const openSearchPage = vi.fn();
      let answer: typeof firstAnswer | undefined = firstAnswer;
      const props: Partial<React.ComponentProps<typeof CommandPalette>> = {
        initialTab: 'messages',
        useMessages: ({ text: term }) => {
          const settled = useSettledText(term, COMMAND_PALETTE_MESSAGE_SEARCH_DELAY_MS);
          return {
            status: settled === term && term === text ? 'done' : 'loading',
            items: [],
            encryptedRooms: false,
            openSearchPage,
          };
        },
        useRecall: (...args) => answer?.(...args) ?? { items: [], ready: false, busy: true },
      };
      const view = renderPalette(props);
      await type(view, text);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(650);
      });
      expect(optionIds(view)).toEqual([first.id, 'search-page']);
      answer = undefined;
      await type(view, `${text}l`);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay);
      });
      await press(view, 'Backspace');
      await type(view, text);
      expect(optionIds(view)).toEqual([first.id]);
      expect(textOf(view.root)).not.toContain('No results found');
      expect(getInput(view).props['aria-activedescendant']).toBeUndefined();
      await hover(view, first.id);
      await press(view, 'ArrowDown');
      expect(getInput(view).props['aria-activedescendant']).toBeUndefined();
      await press(view, 'Enter');
      await act(async () =>
        view.root.findByProps({ role: 'option', 'data-item-id': first.id }).props.onClick()
      );
      expect(first.openRecall).not.toHaveBeenCalled();
      expect(openSearchPage).not.toHaveBeenCalled();
      answer = nextAnswer;
      await act(async () => view.update(paletteElement(props)));
      expect(optionIds(view)).toEqual(
        delay < COMMAND_PALETTE_MESSAGE_SEARCH_DELAY_MS ? [next.id, 'search-page'] : [next.id]
      );
      await press(view, 'Enter');
      expect(next.openRecall).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  }
);
