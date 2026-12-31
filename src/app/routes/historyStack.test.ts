import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import {
  MemoryRouter,
  useLocation,
  useNavigate,
  type Location,
  type NavigateFunction,
  type NavigateOptions,
} from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { withRoomThreadExitTargetState } from './roomNavigateState';
import {
  advanceHistoryStack,
  emptyHistoryStack,
  findHistoryOrigin,
  historyPageOf,
  overviewCardReturnAt,
  requestOverviewCardReturn,
  isSpaceThreadsPage,
  isAllThreadsPage,
  isThreadOverviewPage,
  OPENED_FROM_OUTSIDE_STATE,
  previousHistoryOrigin,
  previousHistoryPathname,
  roomFocusEventOf,
  showsRoom,
  useHistoryStackRecorder,
  type HistoryStack,
} from './historyStack';

const entry = (key: string) => ({ key, pathname: `/${key}/`, search: '', hash: '' });
const walk = (...steps: [string, 'PUSH' | 'REPLACE' | 'POP'][]): HistoryStack =>
  steps.reduce(
    (stack, [key, action]) => advanceHistoryStack(stack, entry(key), action),
    emptyHistoryStack
  );
const previous = (stack: HistoryStack) => stack.entries[stack.index - 1]?.pathname;

describe('advanceHistoryStack', () => {
  it('knows the entry before a pushed page', () => {
    expect(previous(walk(['home', 'POP'], ['list', 'PUSH'], ['room', 'PUSH']))).toBe('/list/');
  });

  it('keeps the destination origin only across same-page replacements', () => {
    const from = walk(['thread', 'POP']);
    const initial = { ...entry('usage'), returnToOrigin: true };
    const shown = advanceHistoryStack(from, initial, 'PUSH');
    const changed = advanceHistoryStack(
      shown,
      { ...initial, key: 'filter', search: '?tab=detail', returnToOrigin: undefined },
      'REPLACE'
    );
    expect(changed.entries[changed.index]?.returnToOrigin).toBe(true);
    expect(previous(changed)).toBe('/thread/');
    const elsewhere = advanceHistoryStack(changed, entry('home'), 'REPLACE');
    expect(elsewhere.entries[elsewhere.index]?.returnToOrigin).toBeUndefined();
  });

  it('follows back and forward steps to entries it has seen', () => {
    const stack = walk(['home', 'POP'], ['list', 'PUSH'], ['room', 'PUSH'], ['list', 'POP']);
    expect(stack.index).toBe(1);
    expect(previous(stack)).toBe('/home/');
    expect(walk(['home', 'POP'], ['list', 'PUSH'], ['home', 'POP'], ['list', 'POP']).index).toBe(1);
  });

  it('drops the forward entries when a page is pushed after a back step', () => {
    const stack = walk(
      ['home', 'POP'],
      ['list', 'PUSH'],
      ['room', 'PUSH'],
      ['list', 'POP'],
      ['other', 'PUSH']
    );
    expect(stack.entries.map(({ key }) => key)).toEqual(['home', 'list', 'other']);
  });

  it('puts a replacing page in the current entry', () => {
    const stack = walk(['home', 'POP'], ['room', 'PUSH'], ['list', 'REPLACE']);
    expect(stack.entries.map(({ key }) => key)).toEqual(['home', 'list']);
    expect(previous(stack)).toBe('/home/');
  });

  it('starts over at an entry it has not seen, so it never guesses what came before', () => {
    expect(previous(walk(['home', 'POP'], ['list', 'PUSH'], ['unknown', 'POP']))).toBeUndefined();
  });

  it('starts over at a page opened from outside the app, and keeps nothing before it on a replace', () => {
    const opened = advanceHistoryStack(
      walk(['home', 'POP'], ['dm', 'PUSH']),
      entry('thread'),
      'PUSH',
      true
    );
    expect(opened.entries.map(({ key }) => key)).toEqual(['thread']);
    const redirected = advanceHistoryStack(opened, entry('reply'), 'REPLACE');
    expect(redirected.entries.map(({ key }) => key)).toEqual(['reply']);
    expect(previous(advanceHistoryStack(redirected, entry('next'), 'PUSH'))).toBe('/reply/');
  });

  it('keeps the pages after a page opened from outside the app when back or forward returns to it', () => {
    const opened = advanceHistoryStack(
      walk(['home', 'POP'], ['dm', 'PUSH']),
      entry('thread'),
      'PUSH',
      true
    );
    const next = advanceHistoryStack(opened, entry('next'), 'PUSH');
    // Back to the page, whose navigation state still says it was opened from outside.
    const back = advanceHistoryStack(next, entry('thread'), 'POP', true);
    expect(back.entries.map(({ key }) => key)).toEqual(['thread', 'next']);
    expect(back.index).toBe(0);
  });

  it('starts over at a page another account shows', () => {
    const as = (key: string, sessionId: string) => ({ ...entry(key), sessionId });
    const first = advanceHistoryStack(
      advanceHistoryStack(emptyHistoryStack, as('home', 'a'), 'POP'),
      as('room', 'a'),
      'PUSH'
    );
    expect(previous(first)).toBe('/home/');
    expect(previous(advanceHistoryStack(first, as('other', 'b'), 'PUSH'))).toBeUndefined();
    expect(previous(advanceHistoryStack(first, as('other', 'b'), 'REPLACE'))).toBeUndefined();
  });
});

describe('useHistoryStackRecorder', () => {
  // The stack is the module's own: each test's first page has a key no other test used, which
  // starts it over.
  const record = async (sessionId: string) => {
    let navigate: NavigateFunction | undefined;
    let location: Location;
    function Recorder({ session }: { session: string }) {
      useHistoryStackRecorder(session);
      navigate = useNavigate();
      location = useLocation();
      return null;
    }
    const element = (session: string) =>
      React.createElement(
        MemoryRouter,
        { initialEntries: [{ pathname: '/home/', key: `first-page-of-${sessionId}` }] },
        React.createElement(Recorder, { session })
      );
    let renderer: ReactTestRenderer | undefined;
    await act(async () => {
      renderer = create(element(sessionId));
    });
    return {
      go: (to: string, options?: NavigateOptions, session = sessionId) =>
        act(async () => {
          renderer?.update(element(session));
          void navigate?.(to, options);
        }),
      location: () => location,
      unmount: () => renderer?.unmount(),
    };
  };

  it('offers the keyboard focus handoff only on the matching return and never a later visit', async () => {
    const router = await record('@focus:example.org');
    const client = {};
    const path = '/threads/';
    await router.go('/home/!room:example.org/?threadId=%24root');
    requestOverviewCardReturn(client, path, 'card-a');
    expect(overviewCardReturnAt(client, router.location())).toBeUndefined();
    await router.go(path, { replace: true });
    expect(overviewCardReturnAt({}, router.location())).toBeUndefined();
    expect(overviewCardReturnAt(client, router.location())?.id).toBe('card-a');
    await router.go('/home/');
    await router.go(path);
    expect(overviewCardReturnAt(client, router.location())).toBeUndefined();
    router.unmount();
  });

  it('keeps no page before one a navigation opened from outside the app', async () => {
    const router = await record('@outside:example.org');
    await router.go('/home/!dm:example.org/');
    expect(previousHistoryPathname()).toBe('/home/');
    await router.go('/home/!room:example.org/%24reply', { state: OPENED_FROM_OUTSIDE_STATE });
    expect(previousHistoryPathname()).toBeUndefined();
    expect(previousHistoryOrigin(() => true)).toBeUndefined();
    await router.go('/home/!room:example.org/%24reply?threadId=%24root', { replace: true });
    expect(previousHistoryOrigin(() => true)).toBeUndefined();
    await router.go('/home/!other:example.org/');
    expect(previousHistoryPathname()).toBe('/home/!room:example.org/%24reply');
    router.unmount();
  });

  it('keeps no page of the account that was active before', async () => {
    const router = await record('@first:example.org');
    await router.go('/home/!first:example.org/');
    expect(previousHistoryPathname()).toBe('/home/');
    await router.go('/home/!second:example.org/', undefined, '@second:example.org');
    expect(previousHistoryPathname()).toBeUndefined();
    await router.go('/home/!second-other:example.org/', undefined, '@second:example.org');
    expect(previousHistoryPathname()).toBe('/home/!second:example.org/');
    router.unmount();
  });
});

describe('findHistoryOrigin', () => {
  const page = (key: string, pathname: string, search = '') => ({
    key,
    pathname,
    search,
    hash: '',
  });
  const stack = (...pages: ReturnType<typeof page>[]): HistoryStack => ({
    entries: pages,
    index: pages.length - 1,
  });
  const room = '!harbor:example.org';
  const inRoom = (candidate: { pathname: string; search: string }) =>
    showsRoom(candidate, [room, '#harbor:example.org']);

  it('passes over the pages of the room to the page it was opened from', () => {
    const history = stack(
      page('a', '/home/search/', '?term=crane'),
      page('b', `/home/${encodeURIComponent(room)}/`),
      page('c', `/room/${encodeURIComponent(room)}/%24event`, '?focusEvent=1'),
      page('d', `/home/${encodeURIComponent(room)}/`, '?threadId=%24root')
    );
    expect(findHistoryOrigin(history, (candidate) => !inRoom(candidate))).toEqual({
      steps: 3,
      path: '/home/search/?term=crane',
    });
  });

  it('knows a room by its alias too', () => {
    expect(inRoom(page('a', '/%23garden%3Aexample.org/%23harbor%3Aexample.org/'))).toBe(true);
    expect(inRoom(page('a', '/direct/%23harbor%3Aexample.org/'))).toBe(true);
    expect(inRoom(page('a', '/home/!garden:example.org/'))).toBe(false);
  });

  it('knows the room in the Activity and Threads sections', () => {
    expect(inRoom(page('a', `/activity/${encodeURIComponent(room)}/`))).toBe(true);
    expect(inRoom(page('a', `/threads/${encodeURIComponent(room)}/%24event`))).toBe(true);
    expect(inRoom(page('a', '/activity/'))).toBe(false);
  });

  it('reads a recorded path as the page it opens', () => {
    const path = `/home/${encodeURIComponent(room)}/?threadId=%24root`;
    expect(historyPageOf(path)).toEqual({
      pathname: `/home/${encodeURIComponent(room)}/`,
      search: '?threadId=%24root',
    });
    expect(showsRoom(historyPageOf(path), [room], ['$root'])).toBe(true);
    expect(showsRoom(historyPageOf(`/home/${encodeURIComponent(room)}/`), [room], [''])).toBe(true);
  });

  it('extracts the focused room event only from room URLs with focusEvent=1', () => {
    const encodedRoom = encodeURIComponent(room);
    const encodedSpace = encodeURIComponent('!space:example.org');
    expect(roomFocusEventOf(historyPageOf(`/home/${encodedRoom}/%24older?focusEvent=1`))).toBe(
      '$older'
    );
    expect(roomFocusEventOf(historyPageOf(`/home/${encodedRoom}/%24older/?focusEvent=1`))).toBe(
      '$older'
    );
    expect(
      roomFocusEventOf(historyPageOf(`/${encodedSpace}/${encodedRoom}/%24older?focusEvent=1`))
    ).toBe('$older');
    expect(roomFocusEventOf(historyPageOf(`/home/${encodedRoom}/%24older`))).toBeUndefined();
    expect(roomFocusEventOf(historyPageOf(`/home/${encodedRoom}/?focusEvent=1`))).toBeUndefined();
    expect(roomFocusEventOf(historyPageOf(`/home/${encodedRoom}/`))).toBeUndefined();
  });

  it("counts a space's own pages as the space", () => {
    expect(inRoom(page('a', `/${encodeURIComponent(room)}/lobby/`))).toBe(true);
  });

  it('stops at a page of another kind whose path only carries the room, such as a plugin page', () => {
    expect(inRoom(page('a', `/explore/${encodeURIComponent(room)}/`))).toBe(false);
    const plugin = `/p/example/rooms/${encodeURIComponent(room)}/%24root`;
    const history = stack(page('a', plugin), page('b', `/home/${encodeURIComponent(room)}/`));
    expect(findHistoryOrigin(history, (candidate) => !inRoom(candidate))).toEqual({
      steps: 1,
      path: plugin,
    });
  });

  it('tells a thread of the room from the room itself', () => {
    const thread = (candidate: { pathname: string; search: string }) =>
      showsRoom(candidate, [room], ['$root']);
    expect(thread(page('a', `/home/${room}/`, '?threadId=%24root'))).toBe(true);
    expect(thread(page('a', `/home/${room}/`))).toBe(false);
    expect(thread(page('a', `/home/${room}/`, '?threadId=%24other'))).toBe(false);
  });

  it('finds nothing when every page the app has shown is the room', () => {
    const history = stack(page('a', `/home/${room}/`), page('b', `/home/${room}/`, '?threadId=x'));
    expect(findHistoryOrigin(history, (candidate) => !inRoom(candidate))).toBeUndefined();
  });
});

describe('isSpaceThreadsPage', () => {
  it.each([
    ['/!space:example.org/threads', true],
    ['/!space:example.org/threads/', true],
    ['/!space:example.org/Threads', true],
    ['/%21space%3Aexample.org/threads/', true],
    ['/%23space%3Aexample.org/threads', true],
    ['/%23space%3Aexample.org/threads/', true],
    ['/threads/', false],
    ['/threads/!room:example.org/', false],
    ['/!space:example.org/lobby/', false],
    ['/!space:example.org/!room:example.org/', false],
    ['/!space:example.org/threads/extra', false],
    ['/home/threads/', false],
  ])('returns %s -> %s', (pathname, expected) => {
    expect(isSpaceThreadsPage({ pathname, search: '' })).toBe(expected);
  });
});

describe('thread exit target propagation', () => {
  const room = '!harbor:example.org';
  const exitPath = '/!space:example.org/threads/';
  const target = { roomId: room, threadId: '$root', exitPath, returnToOrigin: true };
  const entryWithOrigin = (key: string, pathname: string, search = '', marked?: boolean) => ({
    key,
    pathname,
    search,
    hash: '',
    ...(marked ? { threadExitTarget: target } : {}),
  });

  it('reports the exit target from the first entry of a thread, if marked', () => {
    const inThread = (candidate: { pathname: string; search: string }) =>
      showsRoom(candidate, [room], ['$root']);

    const oneStep: HistoryStack = {
      entries: [
        entryWithOrigin('a', '/!space:example.org/threads/'),
        entryWithOrigin('b', `/!space:example.org/${room}/`, '?threadId=%24root', true),
      ],
      index: 1,
    };
    expect(findHistoryOrigin(oneStep, (candidate) => !inThread(candidate))).toEqual({
      steps: 1,
      path: exitPath,
      threadExitTarget: target,
    });

    const multiStep: HistoryStack = {
      entries: [
        entryWithOrigin('a', '/!space:example.org/threads/'),
        entryWithOrigin('b', `/!space:example.org/${room}/`, '?threadId=%24root', true),
        entryWithOrigin('c', `/!space:example.org/${room}/%24reply`, '?threadId=%24root'),
      ],
      index: 2,
    };
    expect(findHistoryOrigin(multiStep, (candidate) => !inThread(candidate))).toEqual({
      steps: 2,
      path: exitPath,
      threadExitTarget: target,
    });

    const unmarked: HistoryStack = {
      entries: [
        entryWithOrigin('a', '/!space:example.org/threads/'),
        entryWithOrigin('b', `/!space:example.org/${room}/`, '?threadId=%24root'),
      ],
      index: 1,
    };
    expect(findHistoryOrigin(unmarked, (candidate) => !inThread(candidate))).toEqual({
      steps: 1,
      path: '/!space:example.org/threads/',
    });
  });

  it('records the marked thread exit target from router navigation state', async () => {
    let navigate: NavigateFunction | undefined;
    function Recorder() {
      useHistoryStackRecorder('@alice:example.org');
      navigate = useNavigate();
      return null;
    }
    let tree: ReactTestRenderer | undefined;
    await act(async () => {
      tree = create(
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/!space:example.org/threads/'] },
          React.createElement(Recorder)
        )
      );
    });
    const threadExitTarget = { ...target, useHistoryBack: false };
    await act(async () => {
      void navigate?.(`/!space:example.org/${encodeURIComponent(room)}/?threadId=%24root`, {
        state: withRoomThreadExitTargetState(undefined, threadExitTarget),
      });
    });
    await act(async () => {
      void navigate?.(`/!space:example.org/${encodeURIComponent(room)}/%24reply?threadId=%24root`);
    });

    expect(previousHistoryOrigin((candidate) => !showsRoom(candidate, [room], ['$root']))).toEqual({
      steps: 2,
      path: exitPath,
      threadExitTarget,
    });
    tree?.unmount();
  });
});

it.each([
  ['/home/', false, false],
  ['/home', false, false],
  ['/threads/', true, true],
  ['/threads', true, true],
  ['/!space:example.org/threads/', false, true],
  ['/home/search/', false, false],
  ['/home/!room:example.org/', false, false],
  ['/threads/!room:example.org/$event/', false, false],
  ['/direct/', false, false],
])('recognizes overview origins, not descendants (%s)', (pathname, global, overview) => {
  const entry = { pathname, search: '?example=1' };
  expect(isAllThreadsPage(entry)).toBe(global);
  expect(isThreadOverviewPage(entry)).toBe(overview);
});
