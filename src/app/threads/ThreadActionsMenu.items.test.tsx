// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { EventStatus, MatrixEvent, type Room } from 'matrix-js-sdk';
import { Icons, type IconSrc } from 'folds';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ThreadActionsMenu, type ThreadActionsMenuProps } from './ThreadActionsMenu';
import { SecondThreadContext, type SecondThreadControl } from '../navigation/secondThread';
import { ExpandIcon, ShrinkIcon } from '../ui/panels/panelIcons';
import { ForkIcon } from '../messages/ForkIcon';
import * as threadLinkActions from './links/threadLinkActions';
import { createStore, getDefaultStore, Provider } from 'jotai';
import { getSettings, settingsAtom } from '../preferences/settings';
import { ignoredThreadsAccountAtom } from '../preferences/roamingIgnoredThreads';
import type { RegisteredPlugin } from '../plugins/registry';
import type { ThreadDetail } from '../plugins/threadDetails';
import { clearToolCallOverrides } from '../messages/toolCallVisibility';
import { menuSurface } from '../ui/glass/Surface.css';
import {
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
} from './cross-room/crossRoomThreadIndex';
import { makeThreadSidebarPreferencesAtom } from './cross-room/threadSidebarPreferences';
import { allRoomsAtom } from '../matrix/state/roomList';
import { makeSpaceThreadEntry } from './all/allThreads.test.shared';
import titleLastSummary from '../event-store/threads/fixtures/thread-summary-title-last.json';

// Exercise the real menu's arrow-key behavior rather than the setup's Folds double.
vi.unmock('../ui/glass/GlassPrimitives');

const startFork = vi.hoisted(() => vi.fn());
vi.mock('../triggers/useClientTriggers', () => import('../triggers/useRoomTriggers.test.shared'));
vi.mock('./fork/useStartThreadFork', () => ({ useStartThreadFork: () => startFork }));
vi.mock('./fork/ForkToRoomDialog', () => ({
  ForkToRoomDialog: ({
    sourceRoom,
    onSelect,
    onClose,
  }: {
    sourceRoom: { roomId: string };
    onSelect: (roomId: string) => void;
    onClose: () => void;
  }) => (
    <div data-testid="fork-to-room-dialog" data-source-room={sourceRoom.roomId}>
      <button type="button" data-pick-beta="" onClick={() => onSelect('!beta:example.org')}>
        Project Beta
      </button>
      <button type="button" data-close-picker="" onClick={onClose}>
        Close
      </button>
    </div>
  ),
}));
vi.mock('../ui/styles/Motion.css', () => ({
  motion: { duration: { Normal: '0ms', Fast: '0ms' }, easing: { Standard: 'linear' } },
}));

const state = vi.hoisted(() => ({
  resolved: false,
  canEdit: true,
  canPin: true,
  canSend: true,
  snoozedUntilTs: undefined as number | undefined,
  pinned: [] as string[],
  members: [] as { userId: string; membership: string }[],
  threadMode: undefined as 'room' | 'thread' | 'mixed' | undefined,
}));
vi.mock('../matrix/room', async (original) => ({
  ...(await original<typeof import('../matrix/room')>()),
  canSendMessageInRoom: () => state.canSend,
}));
vi.mock('../matrix/hooks/useRoomThreadMode', () => ({ useRoomThreadMode: () => state.threadMode }));
vi.mock('./tags/useThreadTags', () => ({
  useThreadTags: () => ({
    displayTags: ['triage'],
    availableTags: [],
    canEdit: state.canEdit,
    isResolved: state.resolved,
    snoozedUntilTs: state.snoozedUntilTs,
  }),
}));
const mutations = vi.hoisted(() => ({ snooze: vi.fn(), unsnooze: vi.fn() }));
vi.mock('./tags/useMutateThreadTags', () => ({
  useMutateThreadTags: () => ({ updating: false, ...mutations }),
}));
vi.mock('../event-store/threads/useThreadPinning', () => ({
  useThreadPinning: () => ({ pinnedEventIds: state.pinned, canPin: state.canPin, updating: false }),
}));
vi.mock('./summary/threadSummaryActions', () => ({
  getThreadSummaryActionError: () => undefined,
  requestThreadSummary: vi.fn(),
  saveThreadSummary: vi.fn(),
  SUMMARY_MAX_LENGTH: 300,
}));
vi.mock('../matrix/hooks/useMatrixClient', async () => {
  const { createClient } = await import('matrix-js-sdk');
  const mx = createClient({ baseUrl: 'https://example.org' });
  return { useMatrixClient: () => mx };
});
vi.mock('../matrix/session/useSessionStore', async (original) => ({
  ...(await original<typeof import('../matrix/session/useSessionStore')>()),
  useActiveSession: () => ({ sessionId: 'me-session' }),
}));
vi.mock('../matrix/hooks/useRoomMembers', () => ({ useRoomMembers: () => state.members }));
vi.mock('folds', async (original) => ({
  ...(await original<typeof import('folds')>()),
  PopOut: ({ children, content, anchor }: React.ComponentProps<typeof import('folds').PopOut>) => (
    <>
      {children}
      {anchor ? content : null}
    </>
  ),
}));
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: React.ReactNode }) => children,
}));

const rootEvent = new MatrixEvent({
  event_id: '$root',
  room_id: '!room:test',
  type: 'm.room.message',
  sender: '@me:test',
  origin_server_ts: 1,
  content: { msgtype: 'm.text', body: 'Thread root' },
});
const room = {
  roomId: '!room:test',
  myUserId: '@me:test',
  getMyMembership: () => 'join',
  getThread: () => undefined,
  findEventById: () => rootEvent,
} as unknown as Room;

const listForkEvidence = (knownTs: number | undefined, type = 'm.room.message') => {
  const reply = (id: string, ts: number | undefined, eventType: string) =>
    new MatrixEvent({
      ...rootEvent.event,
      event_id: id,
      type: eventType,
      origin_server_ts: ts,
      content: {
        ...(eventType === 'm.room.encrypted'
          ? { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'encrypted reply' }
          : { msgtype: 'm.text', body: id }),
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    });
  const loaded = reply('$loaded', 2, 'm.room.message');
  const known = reply('$known', knownTs, type);
  const events = [loaded];
  const thread = {
    id: '$root',
    rootEvent,
    events,
    findEventById: (id: string) => events.find((event) => event.getId() === id),
    replyToEvent: undefined as MatrixEvent | undefined,
    getUnfilteredTimelineSet: () => ({
      getLiveTimeline: () => ({ getNeighbouringTimeline: () => null }),
    }),
  };
  const testRoom = {
    ...room,
    findEventById: (id: string) => [rootEvent, loaded, known].find((event) => event.getId() === id),
    getThread: () => thread,
  } as unknown as Room;
  Object.assign(thread, { room: testRoom });
  const withWireTail = (count: number, event: MatrixEvent, previews = {}) => {
    Object.assign(thread, {
      serverThreadSummary: { count, latest_event: event.event, ...previews },
    });
  };
  const entry = makeSpaceThreadEntry({ roomId: testRoom.roomId, threadRootId: '$root' });
  const withReply = (event: MatrixEvent) => ({
    ...entry,
    threadRecord: {
      ...entry.threadRecord,
      presentation: {
        ...entry.threadRecord.presentation,
        replySource: { eventId: event.getId()!, ts: event.getTs() },
      },
    },
  });
  return {
    testRoom,
    thread,
    event: known,
    loaded: withReply(loaded),
    known: withReply(known),
    withWireTail,
  };
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.resolved = false;
  state.canEdit = true;
  state.canPin = true;
  state.canSend = true;
  state.snoozedUntilTs = undefined;
  state.pinned = [];
  mutations.snooze.mockReset();
  mutations.unsnooze.mockReset();
  state.members = [];
  state.threadMode = undefined;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const renderMenu = (
  props: Partial<ThreadActionsMenuProps> = {},
  second?: SecondThreadControl,
  store = getDefaultStore()
) => {
  const menu = (
    <ThreadActionsMenu
      room={room}
      rootId="$root"
      anchor={{ x: 0, y: 0, width: 0, height: 0 }}
      onClose={() => undefined}
      {...props}
    />
  );
  act(() =>
    root.render(
      <Provider store={store}>
        {second ? <SecondThreadContext value={second}>{menu}</SecondThreadContext> : menu}
      </Provider>
    )
  );
  return [...host.querySelectorAll<HTMLElement>('[role="menuitem"]')];
};

const glyph = (src: IconSrc) => renderToStaticMarkup(<>{src()}</>);
const rows = (items: HTMLElement[]) =>
  items.map((item) => ({
    action: item.dataset.threadAction,
    label: item.textContent,
    icon: item.querySelector('svg')?.innerHTML,
  }));
const rowOf = (items: HTMLElement[], action: string) =>
  items.find((item) => item.dataset.threadAction === action);
const menuLayout = () => {
  const container = host.querySelector<HTMLElement>('[role="menu"]')?.firstElementChild;
  return Array.from(container?.children ?? []).map((part) => {
    const items = [...part.querySelectorAll<HTMLElement>('[data-thread-action]')];
    if (items.length === 0) return 'line';
    const headingId = part.getAttribute('aria-labelledby');
    const heading = headingId ? document.getElementById(headingId)?.textContent : undefined;
    expect(part.getAttribute('role')).toBe(heading ? 'group' : null);
    return [heading ?? null, ...items.map((item) => item.dataset.threadAction)];
  });
};

describe('ThreadActionsMenu rows', () => {
  it('offers linking for an unknown root but not a known redacted root', () => {
    const writable = vi.spyOn(threadLinkActions, 'canWriteThreadLink').mockReturnValue(true);
    const rootLookup = vi.spyOn(room, 'findEventById').mockReturnValue(undefined);
    onTestFinished(() => {
      writable.mockRestore();
      rootLookup.mockRestore();
    });
    const card = { onOpenThread: vi.fn() };
    expect(rowOf(renderMenu(card), 'threadLink')).toBeDefined();
    const redaction = {
      event_id: '$redaction',
      sender: room.myUserId,
      type: 'm.room.redaction',
      origin_server_ts: 2,
      content: {},
      unsigned: {},
    };
    rootLookup.mockReturnValue(
      new MatrixEvent({ ...rootEvent.event, unsigned: { redacted_because: redaction } })
    );
    expect(rowOf(renderMenu(card), 'threadLink')).toBeUndefined();
  });

  it('lists the banner menu as triage, details, fork & share, view, each with a leading icon', () => {
    const items = renderMenu({ onHideDetails: () => undefined, onAskOnTheSide: vi.fn() });

    expect(rows(items)).toEqual([
      { action: 'resolve', label: 'Resolve', icon: glyph(Icons.CheckTwice) },
      { action: 'snooze', label: 'Snooze', icon: glyph(Icons.Clock) },
      { action: 'pin', label: 'Pin in room', icon: glyph(Icons.Pin) },
      { action: 'ignore', label: 'Not for me', icon: glyph(Icons.EyeBlind) },
      { action: 'tags', label: 'Edit tags', icon: glyph(Icons.Bookmark) },
      { action: 'editSummary', label: 'Edit summary', icon: glyph(Icons.Pencil) },
      { action: 'regenerate', label: 'Regenerate summary', icon: glyph(Icons.Bulb) },
      { action: 'askOnTheSide', label: 'Ask on the side', icon: glyph(ForkIcon) },
      { action: 'fork', label: 'Fork thread', icon: glyph(ForkIcon) },
      { action: 'forkToRoom', label: 'Fork to room…', icon: glyph(ForkIcon) },
      { action: 'copy', label: 'Copy thread link', icon: glyph(Icons.Link) },
      { action: 'hideDetails', label: 'Hide thread details', icon: glyph(Icons.ChevronTop) },
    ]);
    // Resolve acts on the open thread here, so it shows the shortcut that does the same.
    expect(rowOf(items, 'resolve')?.getAttribute('aria-keyshortcuts')).toBe('Control+Shift+Enter');
    expect(rowOf(items, 'resolve')?.querySelector('[data-keys]')?.getAttribute('data-keys')).toBe(
      'Ctrl+Shift+Enter'
    );
    // In reading order the icon leads, and the label names the row.
    items.forEach((item) => {
      const label = item.querySelector('span');
      const icon = item.querySelector('svg');
      expect(label && icon && label.compareDocumentPosition(icon)).toBe(
        Node.DOCUMENT_POSITION_PRECEDING
      );
    });
  });

  it('offers to show the thread beside the messages before Hide where the banner asks for it', () => {
    const onShowBeside = vi.fn();
    const onClose = vi.fn();
    const items = renderMenu({ onShowBeside, onHideDetails: () => undefined, onClose });

    expect(rows(items).slice(-3)).toEqual([
      { action: 'copy', label: 'Copy thread link', icon: glyph(Icons.Link) },
      {
        action: 'showBeside',
        label: 'Show the thread beside the messages',
        icon: glyph(ShrinkIcon),
      },
      { action: 'hideDetails', label: 'Hide thread details', icon: glyph(Icons.ChevronTop) },
    ]);
    act(() => rowOf(items, 'showBeside')?.click());
    expect(onShowBeside).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('offers to show the thread in full before Hide where the banner asks for it', () => {
    const onShowFull = vi.fn();
    const onClose = vi.fn();
    const items = renderMenu({ onShowFull, onHideDetails: () => undefined, onClose });

    expect(rows(items).slice(-2)).toEqual([
      { action: 'showFull', label: 'Show the thread in full', icon: glyph(ExpandIcon) },
      { action: 'hideDetails', label: 'Hide thread details', icon: glyph(Icons.ChevronTop) },
    ]);
    act(() => rowOf(items, 'showFull')?.click());
    expect(onShowFull).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('starts a card menu with Open thread, and gives Reopen its own icon', () => {
    state.resolved = true;
    const menuItems = renderMenu({ onOpenThread: () => undefined });
    const items = rows(menuItems);
    // The shortcut resolves the open thread, not the card's.
    expect(rowOf(menuItems, 'resolve')?.hasAttribute('aria-keyshortcuts')).toBe(false);

    expect(items.map((item) => item.action)).toEqual([
      'open',
      'resolve',
      'pin',
      'ignore',
      'tags',
      'editSummary',
      'regenerate',
      'fork',
      'forkToRoom',
      'copy',
    ]);
    expect(items[0]?.icon).toBe(glyph(Icons.Thread));
    expect(items[1]).toEqual({
      action: 'resolve',
      label: 'Reopen thread',
      icon: glyph(Icons.Reload),
    });
  });

  const menuWithSidebar = (pinned: boolean) => {
    const store = createStore();
    const entry = makeSpaceThreadEntry({ roomId: room.roomId, threadRootId: '$root' });
    const index = emptyCrossRoomThreadIndexSnapshot();
    index.entries.set(entry.key, entry);
    store.set(crossRoomThreadIndexAtom, index);
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
    const preferences = makeThreadSidebarPreferencesAtom(room.myUserId);
    if (pinned) {
      store.set(preferences, { type: 'TOGGLE_PIN', threadKey: entry.key });
      onTestFinished(() => localStorage.clear());
    }
    return {
      store,
      render: () => renderMenu({ threadRecord: entry.threadRecord }, undefined, store),
    };
  };

  it.each([false, true])(
    'updates the personal sidebar action as the open menu sees a resolve (pinned: %s)',
    (pinned) => {
      state.canPin = false;
      const menu = menuWithSidebar(pinned);
      expect(rowOf(menu.render(), 'sidebarPin')?.textContent).toBe(
        pinned ? 'Unpin from my sidebar' : 'Pin to my sidebar'
      );
      state.resolved = true;
      const items = menu.render();
      expect(rowOf(items, 'pin')).toBeUndefined();
      const personalPin = rowOf(items, 'sidebarPin');
      expect(personalPin?.textContent).toBe(pinned ? 'Unpin from my sidebar' : undefined);
      if (pinned) {
        act(() => personalPin?.click());
        expect(rowOf(menu.render(), 'sidebarPin')).toBeUndefined();
      }
    }
  );

  it.each([false, true])(
    'only offers a stale sidebar unpin for an ignored thread (pinned: %s)',
    (pinned) => {
      const menu = menuWithSidebar(pinned);
      menu.store.set(ignoredThreadsAccountAtom, {
        userId: room.myUserId,
        rooms: { [room.roomId]: { $root: { ignored_at: 2, watermark_ts: 1 } } },
      });
      const items = menu.render();
      expect(rowOf(items, 'ignore')?.textContent).toBe('Stop ignoring');
      expect(rowOf(items, 'sidebarPin')?.textContent).toBe(
        pinned ? 'Unpin from my sidebar' : undefined
      );
    }
  );

  it('advertises no resolve shortcut in the menu of a view the keys do not act on', () => {
    const items = renderMenu({ shortcutless: true });
    expect(rowOf(items, 'resolve')?.hasAttribute('aria-keyshortcuts')).toBe(false);
    expect(rowOf(items, 'resolve')?.querySelector('[data-keys]')).toBeNull();
  });

  describe('Open in second column', () => {
    const menuIn = (
      second: SecondThreadControl | undefined,
      props: Partial<ThreadActionsMenuProps>
    ) => renderMenu({ onOpenThread: () => undefined, ...props }, second);

    it('offers Open in second column right after Open when the room page does', () => {
      const items = menuIn({ offers: () => true, open: vi.fn() }, {});
      expect(
        rows(items)
          .slice(0, 3)
          .map((row) => row.label)
      ).toEqual(['Open thread', 'Open in second column', 'Resolve']);
      expect(rowOf(items, 'openBeside')?.querySelector('svg')?.innerHTML).toBe(
        glyph(Icons.ThreadPlus)
      );
      expect(rowOf(items, 'openBeside')?.getAttribute('aria-keyshortcuts')).toBe('Control+Enter');
      expect(rowOf(items, 'openBeside')?.querySelector('[data-keys="Ctrl+Enter"]')).not.toBeNull();
    });

    it('omits the shortcut hint but keeps the action in a shortcutless menu', () => {
      const items = menuIn({ offers: () => true, open: vi.fn() }, { shortcutless: true });
      expect(rowOf(items, 'openBeside')?.hasAttribute('aria-keyshortcuts')).toBe(false);
      expect(rowOf(items, 'openBeside')?.querySelector('[data-keys]')).toBeNull();
    });

    it('selecting Open in second column opens the thread and closes the menu', () => {
      const open = vi.fn();
      const onClose = vi.fn();
      const offers = vi.fn(() => true);
      const items = menuIn({ offers, open }, { onClose });
      act(() => rowOf(items, 'openBeside')?.click());
      expect(offers).toHaveBeenCalledWith('!room:test', '$root');
      expect(open).toHaveBeenCalledWith('!room:test', '$root');
      expect(onClose).toHaveBeenCalledOnce();
    });

    it('no Open in second column without the room page or for a thread it shows', () => {
      expect(rowOf(menuIn(undefined, {}), 'openBeside')).toBeUndefined();
      expect(
        rowOf(menuIn({ offers: () => false, open: vi.fn() }, {}), 'openBeside')
      ).toBeUndefined();
    });
  });

  it.each(['askOnTheSide', 'fork'])('%s uses the latest confirmed message', (action) => {
    startFork.mockClear();
    const reply = (id: string, ts: number) =>
      new MatrixEvent({
        event_id: id,
        room_id: '!room:test',
        type: 'm.room.message',
        sender: '@me:test',
        origin_server_ts: ts,
        content: {
          msgtype: 'm.text',
          body: id,
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
        },
      });
    const thread = {
      rootEvent,
      events: [reply('$first', 2), reply('$latest', 3)],
      getUnfilteredTimelineSet: () => ({
        getLiveTimeline: () => ({ getNeighbouringTimeline: () => null }),
      }),
    };
    const onClose = vi.fn();
    const onAskOnTheSide = vi.fn();
    const items = renderMenu({
      room: { ...room, getThread: () => thread } as unknown as Room,
      onClose,
      onAskOnTheSide,
    });

    thread.events.push(reply('$arrived-while-open', 4));
    act(() => rowOf(items, action)?.click());
    const expectedPoint = { threadId: '$root', eventId: '$arrived-while-open' };
    expect(onClose).toHaveBeenCalledOnce();
    if (action === 'askOnTheSide') {
      expect(onAskOnTheSide).toHaveBeenCalledExactlyOnceWith(expectedPoint);
      expect(onClose).toHaveBeenCalledBefore(onAskOnTheSide);
      expect(startFork).not.toHaveBeenCalled();
    } else {
      expect(startFork).toHaveBeenCalledExactlyOnceWith(expectedPoint);
      expect(onAskOnTheSide).not.toHaveBeenCalled();
    }
  });

  it('forks a list card in its own room, but does not offer a same-room fork there without write access', () => {
    startFork.mockClear();
    const foreignRoom = {
      ...room,
      roomId: '!foreign:test',
      findEventById: () => new MatrixEvent({ ...rootEvent.event, room_id: '!foreign:test' }),
    } as unknown as Room;
    const items = renderMenu({ room: foreignRoom, onOpenThread: vi.fn(), onAskOnTheSide: vi.fn() });
    expect(rowOf(items, 'askOnTheSide')).toBeUndefined();
    act(() => rowOf(items, 'fork')?.click());
    expect(startFork).toHaveBeenCalledWith({ threadId: '$root', eventId: '$root' });

    state.canSend = false;
    const readOnly = renderMenu({ room: foreignRoom, onOpenThread: vi.fn() });
    expect(rowOf(readOnly, 'fork')).toBeUndefined();
    expect(rowOf(readOnly, 'forkToRoom')).toBeDefined();
  });

  it.each([true, false])(
    'forks a title-only card only with complete reply history (%s)',
    (complete) => {
      const title = new MatrixEvent({
        ...rootEvent.event,
        event_id: '$title',
        content: {
          msgtype: 'm.notice',
          body: 'Manual title',
          'io.mindroom.thread_summary': { version: 1, summary: 'Manual title', model: 'manual' },
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
        },
      });
      title.setThreadId('$root');
      const thread = {
        id: '$root',
        rootEvent,
        events: [rootEvent, title],
        length: complete ? 1 : 2,
        initialEventsFetched: true,
        getUnfilteredTimelineSet: () => ({
          getLiveTimeline: () => ({ getNeighbouringTimeline: () => null }),
        }),
      };
      const items = renderMenu({
        room: { ...room, getThread: () => thread } as unknown as Room,
        onOpenThread: vi.fn(),
      });
      expect(!!rowOf(items, 'fork')).toBe(complete);
      expect(!!rowOf(items, 'forkToRoom')).toBe(complete);
    }
  );

  it('omits Ask when there is no callback or no confirmed fork point', () => {
    expect(rowOf(renderMenu(), 'askOnTheSide')).toBeUndefined();
    expect(
      rowOf(renderMenu({ rootId: '~!room:test:m1', onAskOnTheSide: vi.fn() }), 'askOnTheSide')
    ).toBeUndefined();
  });

  it('does not ask after send permission is lost while the menu is open', () => {
    const onAskOnTheSide = vi.fn();
    const onClose = vi.fn();
    const ask = rowOf(renderMenu({ onAskOnTheSide, onClose }), 'askOnTheSide');
    expect(ask).toBeDefined();
    state.canSend = false;
    act(() => ask?.click());
    expect(onAskOnTheSide).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('omits Ask and Fork thread in a room whose agents answer in the room', () => {
    const props = { onAskOnTheSide: vi.fn() };
    state.threadMode = 'room';
    const items = renderMenu(props);
    expect(rowOf(items, 'fork')).toBeUndefined();
    expect(rowOf(items, 'askOnTheSide')).toBeUndefined();
    state.threadMode = 'mixed';
    const mixed = renderMenu(props);
    expect(rowOf(mixed, 'fork')).toBeDefined();
    expect(rowOf(mixed, 'askOnTheSide')).toBeDefined();
  });

  it('offers Fork to room… beside Fork thread and starts a cross-room fork on room selection', () => {
    startFork.mockClear();
    const onClose = vi.fn();
    const latest = new MatrixEvent({
      event_id: '$latest',
      room_id: '!room:test',
      type: 'm.room.message',
      sender: '@me:test',
      origin_server_ts: 2,
      content: {
        msgtype: 'm.text',
        body: 'latest',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    });
    const thread = {
      rootEvent,
      events: [latest],
      getUnfilteredTimelineSet: () => ({
        getLiveTimeline: () => ({ getNeighbouringTimeline: () => null }),
      }),
    };
    const items = renderMenu({
      room: { ...room, getThread: () => thread } as unknown as Room,
      onClose,
    });

    const forkIdx = items.findIndex((el) => el.getAttribute('data-thread-action') === 'fork');
    const forkToRoomIdx = items.findIndex(
      (el) => el.getAttribute('data-thread-action') === 'forkToRoom'
    );
    expect(forkToRoomIdx).toBe(forkIdx + 1);

    act(() => rowOf(items, 'forkToRoom')?.click());
    expect(host.querySelector('[data-testid="fork-to-room-dialog"]')).not.toBeNull();
    act(() => host.querySelector<HTMLButtonElement>('[data-pick-beta]')?.click());
    expect(startFork).toHaveBeenCalledWith(
      { threadId: '$root', eventId: '$latest' },
      '!beta:example.org'
    );
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('does not offer either fork when the supplied record knows about unloaded replies', () => {
    const { threadRecord } = makeSpaceThreadEntry({
      roomId: room.roomId,
      threadRootId: '$root',
      replyCount: 3,
    });
    const items = renderMenu({ threadRecord, onOpenThread: vi.fn() });
    expect(rowOf(items, 'fork')).toBeUndefined();
    expect(rowOf(items, 'forkToRoom')).toBeUndefined();
  });

  it.each([
    { label: 'newer', ts: 3, type: 'm.room.message', offersFork: false },
    { label: 'older', ts: 1, type: 'm.room.message', offersFork: true },
    { label: 'undated', ts: undefined, type: 'm.room.message', offersFork: false },
    { label: 'encrypted', ts: 3, type: 'm.room.encrypted', offersFork: false },
    { label: 'not forkable', ts: 3, type: 'm.reaction', offersFork: true },
  ])('handles a detached latest reply that is $label', ({ ts, type, offersFork }) => {
    const { testRoom, known, loaded } = listForkEvidence(ts, type);
    const store = createStore();
    const index = emptyCrossRoomThreadIndexSnapshot();
    index.entries.set(loaded.key, loaded);
    store.set(crossRoomThreadIndexAtom, index);
    const items = renderMenu(
      { room: testRoom, threadRecord: known.threadRecord, onOpenThread: vi.fn() },
      undefined,
      store
    );
    expect(!!rowOf(items, 'fork')).toBe(offersFork);
    expect(!!rowOf(items, 'forkToRoom')).toBe(offersFork);
  });

  it.each(['linked', 'summarized'] as const)(
    'blocks a %s unreadable tail even when the list preview still names a clear reply',
    (placement) => {
      const { testRoom, thread, event, loaded } = listForkEvidence(3, 'm.room.encrypted');
      if (placement === 'linked') thread.events.push(event);
      else thread.replyToEvent = event;
      const items = renderMenu({
        room: testRoom,
        threadRecord: loaded.threadRecord,
        onOpenThread: vi.fn(),
      });
      expect(rowOf(items, 'fork')).toBeUndefined();
      expect(rowOf(items, 'forkToRoom')).toBeUndefined();
    }
  );

  it('ignores a pending echo without losing a masked SDK summary', () => {
    const { testRoom, thread, event, loaded, withWireTail } = listForkEvidence(
      3,
      'm.room.encrypted'
    );
    const pending = new MatrixEvent({ ...thread.events[0]!.event, event_id: '~pending' });
    pending.setStatus(EventStatus.SENDING);
    Object.assign(thread, { replyToEvent: pending, length: 2, pendingReplyCount: 1 });
    const props = { room: testRoom, threadRecord: loaded.threadRecord, onOpenThread: vi.fn() };
    Object.assign(thread, { lastReply: () => thread.events[0] });
    expect(rowOf(renderMenu(props), 'fork')).toBeDefined();
    // A raw newer reply is not placed, and the SDK-facing local count is still one.
    withWireTail(1, event);
    expect(rowOf(renderMenu(props), 'fork')).toBeUndefined();
  });

  it.each(['fork', 'forkToRoom'] as const)(
    'rejects an unproven SDK tail at display and at %s selection',
    (action) => {
      startFork.mockClear();
      const { testRoom, thread, event, loaded, withWireTail } = listForkEvidence(3);
      const first = thread.events[0]!;
      // After onEcho, replyToEvent falls through to lastReply, even if the bundle counted more.
      Object.assign(thread, { replyToEvent: first, lastReply: () => first, length: 1 });
      const props = { room: testRoom, threadRecord: loaded.threadRecord, onOpenThread: vi.fn() };
      const fork = rowOf(renderMenu(props), action)!;
      if (action === 'forkToRoom') act(() => fork.click());
      const select =
        action === 'fork' ? fork : host.querySelector<HTMLButtonElement>('[data-pick-beta]')!;
      withWireTail(5, event);
      Object.assign(thread, { length: 5 });
      if (action === 'forkToRoom') {
        const pending = new MatrixEvent({ ...first.event, event_id: '~pending' });
        pending.setStatus(EventStatus.SENDING);
        Object.assign(thread, { replyToEvent: pending, pendingReplyCount: 1, length: 6 });
      }
      act(() => select.click());
      expect(startFork).not.toHaveBeenCalled();
      const items = renderMenu(props);
      expect(rowOf(items, 'fork')).toBeUndefined();
      expect(rowOf(items, 'forkToRoom')).toBeUndefined();
    }
  );

  it('waits for a detached encrypted reply to decrypt and become part of the forkable tail', async () => {
    startFork.mockClear();
    const { testRoom, thread, event, known } = listForkEvidence(3, 'm.room.encrypted');
    const props = { room: testRoom, threadRecord: known.threadRecord, onOpenThread: vi.fn() };
    const offered = () =>
      renderMenu(props).filter((item) =>
        ['fork', 'forkToRoom'].includes(item.getAttribute('data-thread-action') ?? '')
      );
    await event.attemptDecryption({
      decryptEvent: () => Promise.reject(new Error('missing room key')),
    } as never);
    expect(event.getType()).toBe('m.room.message');
    expect(event.getContent().msgtype).toBe('m.bad.encrypted');
    expect(offered()).toHaveLength(0);
    thread.replyToEvent = event;
    expect(offered()).toHaveLength(0);
    thread.replyToEvent = undefined;

    await event.attemptDecryption({
      decryptEvent: async () => ({
        clearEvent: {
          type: 'm.room.message',
          content: { msgtype: 'm.text', body: 'The latest reply' },
        },
      }),
    } as never);
    expect(offered()).toHaveLength(0);
    thread.events.push(event);
    thread.replyToEvent = new MatrixEvent(event.event); // The SDK summary copy has not decrypted.
    const [fork] = offered();
    act(() => fork?.click());
    expect(startFork).toHaveBeenCalledWith({ threadId: '$root', eventId: '$known' });
  });

  it.each(['fork', 'forkToRoom'] as const)(
    'does not draft %s when an unreadable reply arrives behind a stale preview',
    (action) => {
      startFork.mockClear();
      const { testRoom, thread, event, loaded } = listForkEvidence(3, 'm.room.encrypted');
      const items = renderMenu({
        room: testRoom,
        threadRecord: loaded.threadRecord,
        onOpenThread: vi.fn(),
      });
      const fork = rowOf(items, action)!;
      if (action === 'forkToRoom') act(() => fork.click());
      thread.events.push(event);
      const select =
        action === 'fork' ? fork : host.querySelector<HTMLButtonElement>('[data-pick-beta]')!;
      act(() => select.click());
      expect(startFork).not.toHaveBeenCalled();
    }
  );

  it.each(['missing', 'summarized', 'superseded', 'short suffix'] as const)(
    'checks a list count gap with a %s summary',
    (summary) => {
      const { testRoom, thread, event, withWireTail } = listForkEvidence(3);
      const { threadRecord } = makeSpaceThreadEntry({
        roomId: testRoom.roomId,
        threadRootId: '$root',
        replyCount: 5,
      });
      if (summary === 'summarized') {
        withWireTail(5, event);
        thread.replyToEvent = event;
      }
      if (summary === 'superseded' || summary === 'short suffix') {
        withWireTail(summary === 'superseded' ? 4 : 3, thread.events[0]!);
        thread.events.push(event);
        thread.replyToEvent = event;
      }
      const items = renderMenu({ room: testRoom, threadRecord, onOpenThread: vi.fn() });
      expect(!!rowOf(items, 'fork')).toBe(summary === 'summarized' || summary === 'superseded');
    }
  );

  it.each(['fork', 'forkToRoom', 'sparse', 'mismatch', 'summary only', 'short count'] as const)(
    'checks title-last wire proof for %s',
    (scenario) => {
      startFork.mockClear();
      const { testRoom, thread, event, withWireTail } = listForkEvidence(3);
      const { threadRecord } = makeSpaceThreadEntry({
        roomId: testRoom.roomId,
        threadRootId: '$root',
        replyCount: 5,
      });
      const latest = titleLastSummary.unsigned['m.relations']['m.thread'].latest_event;
      const title = new MatrixEvent({
        ...latest,
        room_id: testRoom.roomId,
        origin_server_ts: 4,
        content: { ...latest.content, 'm.relates_to': event.getRelation()! },
      });
      const advertisedReply = scenario === 'mismatch' ? thread.events[0]! : event;
      withWireTail(scenario === 'short count' ? 4 : 5, title, {
        'io.mindroom.title': title.event,
        ...(scenario !== 'sparse' && { 'io.mindroom.latest_reply': advertisedReply.event }),
      });
      thread.events.push(event);
      thread.replyToEvent = title;
      if (scenario !== 'summary only') thread.events.push(title);
      const items = renderMenu({ room: testRoom, threadRecord, onOpenThread: vi.fn() });
      if (scenario === 'fork' || scenario === 'forkToRoom') {
        const action = rowOf(items, scenario);
        expect(action).toBeDefined();
        act(() => action?.click());
        if (scenario === 'forkToRoom') {
          act(() => host.querySelector<HTMLButtonElement>('[data-pick-beta]')!.click());
        }
        expect(startFork).toHaveBeenCalledWith(
          { threadId: '$root', eventId: '$known' },
          ...(scenario === 'forkToRoom' ? ['!beta:example.org'] : [])
        );
      } else {
        expect(rowOf(items, 'fork')).toBeUndefined();
        expect(rowOf(items, 'forkToRoom')).toBeUndefined();
      }
    }
  );

  it.each(['fork', 'forkToRoom'] as const)(
    'does not draft %s when its reply was superseded while the menu was open',
    (action) => {
      startFork.mockClear();
      const { testRoom, known, loaded } = listForkEvidence(3);
      const store = createStore();
      const items = renderMenu(
        { room: testRoom, threadRecord: loaded.threadRecord, onOpenThread: vi.fn() },
        undefined,
        store
      );
      const fork = rowOf(items, action)!;
      if (action === 'forkToRoom') act(() => fork.click());
      const select =
        action === 'fork' ? fork : host.querySelector<HTMLButtonElement>('[data-pick-beta]')!;
      const index = emptyCrossRoomThreadIndexSnapshot();
      index.entries.set(known.key, known);
      act(() => {
        store.set(crossRoomThreadIndexAtom, index);
        select.click();
      });
      expect(startFork).not.toHaveBeenCalled();
    }
  );

  it('does not resurrect the room picker when the fork source becomes usable again', () => {
    const lookup = vi.spyOn(room, 'findEventById');
    onTestFinished(() => lookup.mockRestore());
    const props = { onOpenThread: vi.fn() };
    const picker = () => host.querySelector('[data-testid="fork-to-room-dialog"]');
    const initialItems = renderMenu(props);
    act(() => rowOf(initialItems, 'forkToRoom')?.click());
    expect(picker()).not.toBeNull();

    lookup.mockReturnValue(undefined);
    expect(rowOf(renderMenu(props), 'forkToRoom')).toBeUndefined();
    expect(picker()).toBeNull();

    lookup.mockReturnValue(rootEvent);
    const items = renderMenu(props);
    expect(picker()).toBeNull();
    expect(rowOf(items, 'forkToRoom')).toBeDefined();
  });

  it('opens at least 220px wide when space allows and uses the shared menu corners', () => {
    renderMenu();
    const menu = host.querySelector<HTMLElement>('[role="menu"]');

    // Narrower only on a screen without the room for it and a margin.
    expect(menu?.style.minWidth).toContain('13.75rem');
    expect(menu?.style.maxWidth).toContain('safe-area-inset-right');
    expect(menu?.style.borderRadius).toBe('');
    expect(menu?.classList.contains(menuSurface)).toBe(true);
  });
});

describe("ThreadActionsMenu's sections", () => {
  it('groups open-thread actions with unlabelled triage on top and dividers between sections', () => {
    state.members = [{ userId: '@mindroom_research:test', membership: 'join' }];
    renderMenu({ onHideDetails: () => undefined });

    expect(menuLayout()).toEqual([
      [null, 'resolve', 'snooze', 'pin', 'ignore'],
      'line',
      ['Details', 'tags', 'editSummary', 'regenerate'],
      'line',
      ['Fork & Share', 'fork', 'forkToRoom', 'copy'],
      'line',
      ['View', 'toolCalls', 'hideDetails'],
    ]);
  });

  it('groups card-menu open and triage unlabelled, includes fork from the list, and omits empty View', () => {
    renderMenu({ onOpenThread: () => undefined }, { offers: () => true, open: vi.fn() });

    expect(menuLayout()).toEqual([
      [null, 'open', 'openBeside'],
      'line',
      [null, 'resolve', 'snooze', 'pin', 'ignore'],
      'line',
      ['Details', 'tags', 'editSummary', 'regenerate'],
      'line',
      ['Fork & Share', 'fork', 'forkToRoom', 'copy'],
    ]);
  });

  it('uses Share without a fork point and omits empty groups without orphan dividers', () => {
    renderMenu({ rootId: '~!room:test:m1' });
    expect(menuLayout()).toEqual([
      ['Details', 'tags', 'editSummary', 'regenerate'],
      'line',
      ['Share', 'copy'],
    ]);

    state.canEdit = false;
    state.canPin = false;
    renderMenu();
    expect(menuLayout()).toEqual([
      [null, 'ignore'],
      'line',
      ['Details', 'tags', 'editSummary', 'regenerate'],
      'line',
      ['Fork & Share', 'fork', 'forkToRoom', 'copy'],
    ]);
  });

  it('traverses items across MenuGroups including MenuSwitchEntry with ArrowDown and ArrowUp', () => {
    state.members = [{ userId: '@mindroom_research:test', membership: 'join' }];
    renderMenu({ onHideDetails: () => undefined });
    const menu = host.querySelector<HTMLElement>('[role="menu"]')!;
    const step = (key: string) => {
      act(() => {
        (menu.contains(document.activeElement) ? document.activeElement! : menu).dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
        );
      });
      return (document.activeElement as HTMLElement | null)?.dataset.threadAction;
    };
    const expected = [
      'resolve',
      'snooze',
      'pin',
      'ignore',
      'tags',
      'editSummary',
      'regenerate',
      'fork',
      'forkToRoom',
      'copy',
      'toolCalls',
      'hideDetails',
    ];
    expect(expected.map(() => step('ArrowDown'))).toEqual(expected);
    expect(['toolCalls', 'copy', 'forkToRoom'].map(() => step('ArrowUp'))).toEqual([
      'toolCalls',
      'copy',
      'forkToRoom',
    ]);
  });
});

describe("ThreadActionsMenu's snooze", () => {
  it('offers Snooze on an open thread and Unsnooze on a snoozed one', async () => {
    mutations.snooze.mockResolvedValue(true);
    const onClose = vi.fn();
    const items = renderMenu({ onClose });
    expect(rowOf(items, 'snooze')?.textContent).toBe('Snooze');

    const before = Date.now();
    act(() => rowOf(items, 'snooze')?.click());
    const preset = [...host.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((node) =>
      node.textContent?.startsWith('In 1 hour')
    );
    expect(host.querySelector('[role="menu"]')?.getAttribute('aria-label')).toBe('Snooze until');
    await act(async () => preset?.click());
    expect(mutations.snooze).toHaveBeenCalledOnce();
    const [rootId, until] = mutations.snooze.mock.calls[0] as [string, Date];
    expect(rootId).toBe('$root');
    expect(until.getTime()).toBeGreaterThanOrEqual(before + 3600_000);
    expect(until.getTime()).toBeLessThanOrEqual(Date.now() + 3600_000);
    expect(onClose).toHaveBeenCalled();

    act(() => root.unmount());
    root = createRoot(host);
    state.snoozedUntilTs = Date.now() + 60_000;
    const snoozed = renderMenu();
    expect(rowOf(snoozed, 'snooze')?.textContent).toBe('Unsnooze');
    act(() => rowOf(snoozed, 'snooze')?.click());
    expect(mutations.unsnooze).toHaveBeenCalledWith('$root');
  });

  it('keeps the picker open with the error when the snooze fails to save', async () => {
    mutations.snooze.mockResolvedValue(false);
    const onClose = vi.fn();
    const items = renderMenu({ onClose });
    act(() => rowOf(items, 'snooze')?.click());
    const preset = [...host.querySelectorAll<HTMLElement>('[role="menuitemradio"]')][0];

    await act(async () => preset?.click());

    expect(mutations.snooze).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    expect(host.querySelector('[role="menu"]')?.getAttribute('aria-label')).toBe('Snooze until');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      'Could not complete this action. Please try again.'
    );
  });

  it('reads a snooze whose time has passed as no snooze', () => {
    state.snoozedUntilTs = Date.now() - 1;
    expect(rowOf(renderMenu(), 'snooze')?.textContent).toBe('Snooze');
  });

  it('offers neither on a resolved thread or without permission, and only Unsnooze on a pinned one', () => {
    state.resolved = true;
    expect(rowOf(renderMenu(), 'snooze')).toBeUndefined();

    state.resolved = false;
    state.pinned = ['$root'];
    expect(rowOf(renderMenu(), 'snooze')).toBeUndefined();
    // A snooze set before the pin can still be lifted.
    state.snoozedUntilTs = Date.now() + 60_000;
    expect(rowOf(renderMenu(), 'snooze')?.textContent).toBe('Unsnooze');

    state.pinned = [];
    state.canEdit = false;
    state.snoozedUntilTs = Date.now() + 60_000;
    expect(rowOf(renderMenu(), 'snooze')).toBeUndefined();
  });

  it('opens SnoozePicker directly when initialDialog="snooze" is passed', async () => {
    mutations.snooze.mockResolvedValue(true);
    const onClose = vi.fn();
    renderMenu({ initialDialog: 'snooze', onClose });

    expect(host.querySelector('[role="menu"]')?.getAttribute('aria-label')).toBe('Snooze until');
    const preset = host.querySelector<HTMLElement>('[role="menuitemradio"]');
    expect(preset).not.toBeNull();
    await act(async () => preset?.click());

    expect(mutations.snooze).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("ThreadActionsMenu's tool calls switch", () => {
  const SESSION = 'me-session';
  const entry = () => host.querySelector<HTMLElement>('[data-thread-action="toolCalls"]');
  const stored = () => localStorage.getItem(`toolCallsShown:${SESSION}`);
  beforeEach(() => {
    getDefaultStore().set(settingsAtom, { ...getSettings(), showToolCalls: false });
  });
  afterEach(() => clearToolCallOverrides(SESSION));

  it('shows or hides the tool calls of this thread only in place without closing the menu', () => {
    state.members = [{ userId: '@mindroom_research:test', membership: 'join' }];
    const onClose = vi.fn();
    renderMenu({ onClose });
    expect(entry()?.getAttribute('role')).toBe('menuitemcheckbox');
    expect(entry()?.getAttribute('aria-checked')).toBe('false');
    expect(entry()?.textContent).toBe('Show Tool Calls');

    act(() => entry()?.click());
    expect(JSON.parse(stored() ?? 'null')).toEqual({ '!room:test': { threads: { $root: true } } });
    expect(getDefaultStore().get(settingsAtom).showToolCalls).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(entry()?.getAttribute('aria-checked')).toBe('true');

    act(() => {
      entry()?.dispatchEvent(
        new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
      );
    });
    expect(stored()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(entry()?.getAttribute('aria-checked')).toBe('false');
  });

  it('is left out of rooms without agents, which have no tool calls', () => {
    renderMenu();
    expect(entry()).toBeNull();
  });

  it('is there while an agent is still invited, as in the room menu', () => {
    state.members = [{ userId: '@mindroom_research:test', membership: 'invite' }];
    renderMenu();
    expect(entry()?.textContent).toBe('Show Tool Calls');
  });
});

describe("ThreadActionsMenu's thread details", () => {
  const plugin = (id: string, threadDetails: ThreadDetail[]): RegisteredPlugin => ({
    id,
    tag: `${id}@1.0.0`,
    displayName: id,
    defaultEnabled: true,
    conversationCovers: [],
    messageRenderers: [],
    messageBodyFormatters: [],
    pages: [],
    roomHeaderSlot: [],
    threadHeaderSlot: [],
    railTabs: [],
    sidePanels: [],
    headerActions: [],
    slashCommands: [],
    roomActions: [],
    messageLinks: [],
    callTranscriptActions: [],
    threadCardBadges: [],
    threadDetails,
  });
  const Branch = () => <span data-detail>Branch main</span>;

  it('shows the details first, above Open, with nothing that takes the focus, as the description of the menu', () => {
    const items = renderMenu({
      plugins: [plugin('alpha', [{ Component: Branch }])],
      onOpenThread: () => undefined,
    });
    const group = host.querySelector<HTMLElement>('[data-thread-details]');
    const menu = host.querySelector<HTMLElement>('[role="menu"]');
    expect(group?.textContent).toBe('Branch main');
    expect(menu?.getAttribute('aria-describedby')).toBe(group?.id);
    expect(group!.compareDocumentPosition(items[0]!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(items[0]?.dataset.threadAction).toBe('open');
    expect(
      group!.querySelectorAll('button, a[href], input, select, textarea, [tabindex]')
    ).toHaveLength(0);
    // The arrow keys still go to the first item.
    act(() => {
      menu!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(items[0]);
  });
  it('shows no group and no description when no plugin shows details for the thread', () => {
    renderMenu({ plugins: [plugin('alpha', [{ Component: Branch, shows: () => false }])] });
    expect(host.querySelector('[data-thread-details]')).toBeNull();
    expect(host.querySelector('[role="menu"]')?.hasAttribute('aria-describedby')).toBe(false);
  });
  it('shows no details for a thread whose root is still sending', () => {
    renderMenu({ rootId: '~!room:test:m1', plugins: [plugin('alpha', [{ Component: Branch }])] });
    expect(host.querySelector('[data-thread-details]')).toBeNull();
  });
  it('keeps the details it opened with while it stays open', () => {
    let shows = true;
    const plugins = [plugin('alpha', [{ Component: Branch, shows: () => shows }])];
    renderMenu({ plugins });
    shows = false;
    renderMenu({ plugins });
    expect(host.querySelector('[data-thread-details]')?.textContent).toBe('Branch main');
  });
});
