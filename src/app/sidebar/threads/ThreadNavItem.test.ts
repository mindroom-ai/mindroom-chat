import React from 'react';
import { createStore, Provider } from 'jotai';
import { createClient, MatrixEvent, Room, RoomStateEvent } from 'matrix-js-sdk';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CrossRoomThreadIndexEntry } from '../../threads/cross-room/crossRoomThreadIndex';
import {
  SyncEngineProvider,
  type SyncEngineProviderProps,
} from '../../event-store/engine/engineContext';
import type { SyncEngine } from '../../event-store/engine/types';
import * as eventRepository from '../../event-store/cache/eventRepository';
import * as detachedEventDecryption from '../../matrix/client/detachedEventDecryption';
import { buildThreadRecord } from '../../event-store/threads/threadRecord';
import {
  effectiveIgnoredThreadsAtom,
  ignoredThreadsAccountAtom,
  pendingIgnoredThreadsAtom,
} from '../../preferences/roamingIgnoredThreads';
import { threadIgnoreUndoAtom } from '../../threads/ignore/threadIgnoreUndo';
import { ThreadNavItem } from './ThreadNavItem';
import type { ThreadWaitingKind } from '../../event-store/threads/threadWorkflow';

const {
  buildViewModelMock,
  navigateRoomMock,
  navigateRoomThreadDirectMock,
  requestCachedThreadRootMock,
  resolvePermission,
  roomViewModeState,
  useRoomViewModeMock,
  saveThreadRootMock,
  setResolvedMock,
} = vi.hoisted(() => ({
  buildViewModelMock: vi.fn(),
  navigateRoomMock: vi.fn(),
  navigateRoomThreadDirectMock: vi.fn(),
  requestCachedThreadRootMock: vi.fn(),
  resolvePermission: { canToggle: true },
  roomViewModeState: { value: 'compact' },
  useRoomViewModeMock: vi.fn(),
  saveThreadRootMock: vi.fn(),
  setResolvedMock: vi.fn(),
}));

vi.mock('../../event-store/sdk/cachedThreadRoots', () => ({
  requestCachedThreadRoot: requestCachedThreadRootMock,
  saveThreadRoot: saveThreadRootMock,
}));

vi.mock('folds', async () => {
  const reactModule = await import('react');
  const passthrough = ({ children, ...props }: React.HTMLAttributes<HTMLElement>) =>
    reactModule.createElement('span', props, children);
  return {
    Avatar: passthrough,
    Box: passthrough,
    Icon: ({ src }: { src?: string }) =>
      reactModule.createElement('span', { 'data-icon-src': src }),
    IconButton: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
      reactModule.createElement('button', props, children),
    Icons: { CheckTwice: 'CheckTwice', EyeBlind: 'EyeBlind', Thread: 'Thread' },
    Text: ({
      as: asElement = 'span',
      children,
      ...props
    }: {
      as?: string;
      children?: React.ReactNode;
    }) => reactModule.createElement(asElement, props, children),
    Tooltip: passthrough,
    TooltipProvider: ({
      children,
      tooltip,
      delay,
    }: {
      children: (ref: () => undefined) => React.ReactNode;
      tooltip: React.ReactNode;
      delay?: number;
    }) =>
      reactModule.createElement(
        'div',
        { 'data-tooltip-delay': delay },
        children(() => undefined),
        tooltip
      ),
    toRem: (value: number) => `${value / 16}rem`,
  };
});

vi.mock('../../ui/nav/NavItem', async () => {
  const reactModule = await import('react');
  return {
    NavButton: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
      reactModule.createElement('button', props, children),
    NavItem: ({
      children,
      ref,
      ...props
    }: React.ComponentPropsWithRef<'div'> & {
      highlight?: boolean;
      variant?: string;
      radii?: string;
    }) => reactModule.createElement('div', { ...props, ref }, children),
    NavItemContent: ({ children }: { children?: React.ReactNode }) =>
      reactModule.createElement('span', null, children),
  };
});

const room = new Room(
  '!room:example.org',
  createClient({ baseUrl: 'https://example.org' }),
  '@me:example.org'
);
const syncPins = (pinned: string[]) =>
  room.currentState.setStateEvents([
    new MatrixEvent({
      type: 'm.room.pinned_events',
      state_key: '',
      room_id: room.roomId,
      content: { pinned },
    }),
  ]);
const engine = { sessionId: 'session', persist: {} } as unknown as SyncEngine;
const mxMock = {
  getRoom: vi.fn(() => room),
  getUserId: vi.fn(() => '@me:example.org'),
  getCrypto: vi.fn(() => undefined),
};

vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mxMock }));
vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));
vi.mock('../../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({
    navigateRoom: navigateRoomMock,
    navigateRoomThreadDirect: navigateRoomThreadDirectMock,
  }),
}));
vi.mock('../../threads/useInitializeShownThread', () => ({
  useInitializeShownThread: () => undefined,
}));
vi.mock('../../threads/ThreadStreamingDot', async () => {
  const reactModule = await import('react');
  return {
    ThreadStreamingDot: () => reactModule.createElement('span', { 'data-streaming-dot': true }),
  };
});
vi.mock('../../threads/ThreadLiveStatusRows', async () => {
  const reactModule = await import('react');
  return {
    ThreadLiveStatusRows: ({ entry: shown }: { entry: CrossRoomThreadIndexEntry }) =>
      reactModule.createElement('span', { 'data-live-status': shown.threadRootId }),
  };
});
vi.mock('./ThreadNavPluginDetails', async () => {
  const reactModule = await import('react');
  return {
    ThreadNavPluginDetails: ({ threadId }: { threadId: string }) =>
      reactModule.createElement('span', { 'data-plugin-details': threadId }),
  };
});
vi.mock('../../i18n/useRelativeTime', () => ({ useRelativeTime: () => '1m ago' }));
vi.mock('../../threads/overview/compactThreadCardViewModel', () => ({
  buildCompactThreadCardViewModelFromRecord: buildViewModelMock,
}));
vi.mock('../../navigation/useRoomViewMode', () => ({
  useRoomViewMode: useRoomViewModeMock,
}));
vi.mock('../../threads/tags/useRoomThreadTags', () => ({
  useToggleThreadResolution: () => ({
    canToggle: resolvePermission.canToggle,
    setResolved: setResolvedMock,
    updating: false,
    error: undefined,
  }),
}));
vi.mock('./threadNav.css', () => ({
  EntryActions: 'EntryActions',
  Entry: 'Entry',
  EntryContent: 'EntryContent',
  EntrySummary: 'EntrySummary',
  EntryTooltip: 'EntryTooltip',
  EntryTooltipDetails: 'EntryTooltipDetails',
  EntryUnreadDot: 'EntryUnreadDot',
  EntryStatus: 'EntryStatus',
  EntryStatusSlot: 'EntryStatusSlot',
}));
vi.mock('../../ui/nav/NavItem.css', () => ({
  CompactTouchNavRows: 'CompactTouchNavRows',
  rowControlsHidden: {},
  rowControlsShift: 'rowControlsShift',
  rowControlsShown: {},
}));

const entry = {
  key: '!room:example.org\u0000$thread',
  roomId: '!room:example.org',
  roomName: 'Research',
  threadRootId: '$thread',
  threadRecord: buildThreadRecord({ room, threadRootId: '$thread', evidence: { activity: 200 } }),
  lastActivityTs: 200,
  isUnread: true,
  isResolved: false,
  summaryText: 'Ship the sidebar',
} as CrossRoomThreadIndexEntry;

const viewModel = {
  id: { roomId: entry.roomId, threadRootId: entry.threadRootId },
  displayTitleText: 'Ship the sidebar',
  messageCountLabel: '4 msgs',
  messageCountText: '4',
  participants: [
    { userId: '@me:example.org', displayName: 'Me' },
    { userId: '@mindroom_research:example.org', displayName: 'Research Agent' },
  ],
  lastActivityTitle: 'July 15, 2026',
};

const getText = (root: ReactTestInstance): string =>
  root
    .findAll((node) => typeof node.type === 'string')
    .flatMap((node) => node.children)
    .filter((child): child is string => typeof child === 'string')
    .join(' ');

describe('ThreadNavItem', () => {
  let renderer: ReactTestRenderer | undefined;
  let store: ReturnType<typeof createStore>;

  beforeEach(() => {
    store = createStore();
    resolvePermission.canToggle = true;
    buildViewModelMock.mockReturnValue(viewModel);
    useRoomViewModeMock.mockImplementation(() => ({ viewMode: roomViewModeState.value }));
  });

  afterEach(() => {
    if (renderer) act(() => renderer?.unmount());
    renderer = undefined;
    roomViewModeState.value = 'compact';
    syncPins([]);
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  const renderItem = (
    shown = entry,
    section: 'working' | 'idle' = 'idle',
    waitingKind?: ThreadWaitingKind
  ) => {
    act(() => {
      renderer = create(
        React.createElement(
          Provider,
          { store },
          React.createElement(
            SyncEngineProvider,
            { engine } as SyncEngineProviderProps,
            React.createElement(ThreadNavItem, {
              entry: shown,
              section,
              waitingKind,
              focusDockHeading: vi.fn(),
              openMenu: vi.fn(),
              menuExpanded: false,
              selected: false,
            })
          )
        )
      );
    });
  };

  const getOpenButton = () =>
    renderer!.root.find(
      (node) =>
        node.type === 'button' &&
        typeof node.props['aria-label'] === 'string' &&
        node.props['aria-label'].startsWith('Open thread:')
    );

  it('uses the room-row shape and opens compact threads directly', async () => {
    renderItem();
    const row = renderer!.root.findByProps({ variant: 'Background' });
    expect(row.props.radii).toBe('400');

    await act(() => getOpenButton().props.onClick());

    expect(navigateRoomThreadDirectMock).toHaveBeenCalledWith(
      entry.roomId,
      entry.threadRootId,
      undefined,
      { state: { homeRoomReveal: 'preserve' } }
    );
  });

  it('names Working independently of streaming and keeps the unread mark', () => {
    renderItem(entry, 'working');
    const button = getOpenButton();
    expect(button.props['aria-label']).toContain('Working');
    expect(button.props['aria-label']).not.toContain('. Open.');
    const icon = button.findByType('svg');
    expect(icon.props.className).toContain('tabler-icon-activity');
    expect(icon.props['data-working']).toBe(true);
    expect(button.findAllByProps({ className: 'EntryUnreadDot' })).toHaveLength(1);
  });

  it.each([
    ['idle', undefined, 'message-circle', 'Open'],
    ['idle', 'approval', 'alert-circle', 'Open. Waiting for approval'],
    ['working', 'question', 'help-circle', 'Working. Waiting for an answer'],
  ] as const)('shows %s with waiting kind %s as %s', (section, waitingKind, icon, label) => {
    buildViewModelMock.mockReturnValue({ ...viewModel, isStreaming: section === 'working' });
    renderItem(entry, section, waitingKind);
    const button = getOpenButton();
    const status = button.findByType('svg');
    expect(status.props.className).toContain(`tabler-icon-${icon}`);
    expect(status.props['data-waiting']).toBe(waitingKind);
    expect(status.props['data-working']).toBeUndefined();
    expect(button.props['aria-label']).toContain(`. ${label}.`);
    expect(button.findAllByProps({ 'data-streaming-dot': true })).toHaveLength(
      Number(section === 'working')
    );
  });

  it('keeps the row compact without an inline room icon or activity time', () => {
    renderItem();

    const row = renderer!.root.find(
      (node) => node.type === 'div' && node.props['data-scroll-anchor'] === entry.key
    );
    expect(row.findAllByProps({ 'data-icon-src': 'Thread' })).toHaveLength(0);
    expect(getText(row)).toBe(viewModel.displayTitleText);
    expect(
      renderer!.root.findByProps({ className: 'EntryActions rowControlsShift' })
    ).toBeDefined();
  });

  it('asks the event cache for the root of a thread the SDK holds none of', () => {
    renderItem();

    expect(requestCachedThreadRootMock).toHaveBeenCalledWith(
      mxMock,
      'session',
      room,
      entry.threadRootId
    );
    expect(saveThreadRootMock).not.toHaveBeenCalled();
  });

  it('projects cached title and participants for a hint-only row without SDK adoption', async () => {
    const { buildCompactThreadCardViewModelFromRecord } = await vi.importActual<
      typeof import('../../threads/overview/compactThreadCardViewModel')
    >('../../threads/overview/compactThreadCardViewModel');
    buildViewModelMock.mockImplementation(buildCompactThreadCardViewModelFromRecord);
    const release = vi.spyOn(detachedEventDecryption, 'releaseDetachedDecryptionsOnAbort');
    vi.spyOn(eventRepository, 'loadCachedThreadRootsByIds').mockResolvedValue([
      {
        rootEvent: {
          event_id: entry.threadRootId,
          sender: mxMock.getUserId(),
          type: 'm.room.message',
          content: { msgtype: 'm.text', body: 'Saved title' },
          unsigned: {
            'm.relations': {
              'm.replace': {
                event_id: '$edit',
                origin_server_ts: 123,
                sender: mxMock.getUserId(),
                type: 'm.room.encrypted',
                content: { session_id: 'key' },
              },
            },
          },
        },
      },
    ]);
    const record = buildThreadRecord({
      room,
      threadRootId: entry.threadRootId,
      fallbackParticipantIds: ['@helper:example.org'],
    });
    let shown = { ...entry, threadRecord: record, cachedOwnRoot: true };
    const tree = (rootFallback: 'display' | 'none') =>
      React.createElement(
        SyncEngineProvider,
        { engine } as SyncEngineProviderProps,
        React.createElement(ThreadNavItem, {
          entry: shown,
          section: 'idle',
          focusDockHeading: vi.fn(),
          openMenu: vi.fn(),
          menuExpanded: false,
          selected: false,
          rootFallback,
        })
      );
    await act(async () => {
      renderer = create(tree('display'));
    });
    expect(getOpenButton().props['aria-label']).toContain('Saved title');
    expect(release).toHaveBeenCalledOnce();
    const [, copies, signal] = release.mock.calls[0]!;
    expect(copies.map((copy) => copy.getId())).toEqual(['$edit']);
    expect(signal.aborted).toBe(false);
    expect(buildViewModelMock).toHaveLastReturnedWith(
      expect.objectContaining({
        participants: [
          expect.objectContaining({ userId: '@helper:example.org' }),
          expect.objectContaining({ userId: mxMock.getUserId() }),
        ],
      })
    );
    expect(record.presentation.participantIds).toEqual(['@helper:example.org']);
    shown = {
      ...shown,
      threadRecord: {
        ...record,
        presentation: { ...record.presentation, summaryText: 'Indexed summary' },
      },
    };
    act(() => renderer?.update(tree('display')));
    expect(getOpenButton().props['aria-label']).toContain('Indexed summary');
    shown = { ...shown, threadRecord: record };
    act(() => renderer?.update(tree('none')));
    expect(getOpenButton().props['aria-label']).not.toContain('Saved title');
    expect(signal.aborted).toBe(true);
    expect(requestCachedThreadRootMock).not.toHaveBeenCalled();
  });

  it('keeps warm sibling rows out of a replacement sync that replays the sender', async () => {
    const { buildCompactThreadCardViewModelFromRecord } = await vi.importActual<
      typeof import('../../threads/overview/compactThreadCardViewModel')
    >('../../threads/overview/compactThreadCardViewModel');
    buildViewModelMock.mockImplementation(buildCompactThreadCardViewModelFromRecord);
    const sender = '@mindroom_ledger:example.org';
    const membership = {
      event_id: '$ledger-member',
      room_id: room.roomId,
      type: 'm.room.member',
      state_key: sender,
      sender,
      content: { membership: 'join', displayname: 'Ledger Assistant' },
    };
    const replayMember = () => room.currentState.setStateEvents([new MatrixEvent(membership)]);
    replayMember();
    const memberEvents = vi.fn();
    room.on(RoomStateEvent.Members, memberEvents);
    try {
      const root = new MatrixEvent({
        event_id: '$ledger',
        room_id: room.roomId,
        type: 'm.room.message',
        sender,
        origin_server_ts: 100,
        content: { msgtype: 'm.text', body: 'Initial note for ' + sender },
      });
      const rowEntry = () => ({
        ...entry,
        key: '$ledger',
        threadRootId: '$ledger',
        threadRecord: buildThreadRecord({ room, threadRootId: '$ledger', threadRootEvent: root }),
      });
      const focusDockHeading = vi.fn();
      const openMenu = vi.fn();
      const tree = () =>
        React.createElement(
          Provider,
          { store },
          React.createElement(
            SyncEngineProvider,
            { engine } as SyncEngineProviderProps,
            [rowEntry(), entry].map((shown) =>
              React.createElement(ThreadNavItem, {
                key: shown.key,
                entry: shown,
                section: 'idle',
                focusDockHeading,
                openMenu,
                menuExpanded: false,
                selected: false,
              })
            )
          )
        );
      const labels = () =>
        renderer!.root
          .findAll(
            (node) =>
              node.type === 'button' &&
              typeof node.props['aria-label'] === 'string' &&
              node.props['aria-label'].startsWith('Open thread:')
          )
          .map((node) => node.props['aria-label'] as string);
      act(() => {
        renderer = create(tree());
      });
      expect(labels()[0]).toContain('Initial note for Ledger Assistant');
      const siblingLabel = labels()[1];
      useRoomViewModeMock.mockClear();

      act(() => {
        replayMember();
        root.makeReplaced(
          new MatrixEvent({
            ...root.event,
            event_id: '$ledger-edit',
            origin_server_ts: 200,
            content: {
              'm.relates_to': { rel_type: 'm.replace', event_id: '$ledger' },
              'm.new_content': { msgtype: 'm.text', body: 'Updated note for ' + sender },
            },
          })
        );
        renderer?.update(tree());
      });

      expect(memberEvents).toHaveBeenCalledOnce();
      expect(labels()[0]).toContain('Updated note for Ledger Assistant');
      expect(labels()[1]).toBe(siblingLabel);
      expect(useRoomViewModeMock).toHaveBeenCalledOnce();
    } finally {
      room.removeListener(RoomStateEvent.Members, memberEvents);
    }
  });

  it('renames a member mentioned in the title without a new index entry', async () => {
    const { buildCompactThreadCardViewModelFromRecord } = await vi.importActual<
      typeof import('../../threads/overview/compactThreadCardViewModel')
    >('../../threads/overview/compactThreadCardViewModel');
    buildViewModelMock.mockImplementation(buildCompactThreadCardViewModelFromRecord);
    const rename = (displayname: string) =>
      room.currentState.setStateEvents([
        new MatrixEvent({
          type: 'm.room.member',
          state_key: '@alice:example.org',
          sender: '@alice:example.org',
          room_id: room.roomId,
          content: { membership: 'join', displayname },
        }),
      ]);
    rename('Alice');
    const record = buildThreadRecord({ room, threadRootId: entry.threadRootId });
    renderItem({
      ...entry,
      threadRecord: {
        ...record,
        presentation: { ...record.presentation, summaryText: 'Ask @alice:example.org' },
      },
    });
    expect(getOpenButton().props['aria-label']).toContain('Ask Alice');
    act(() => rename('Alicia'));
    expect(getOpenButton().props['aria-label']).toContain('Ask Alicia');
  });

  it('updates a warm title when backpagination supplies a departed member’s name', async () => {
    const { buildCompactThreadCardViewModelFromRecord } = await vi.importActual<
      typeof import('../../threads/overview/compactThreadCardViewModel')
    >('../../threads/overview/compactThreadCardViewModel');
    buildViewModelMock.mockImplementation(buildCompactThreadCardViewModelFromRecord);
    const userId = '@departed:example.org';
    const membership = {
      type: 'm.room.member',
      room_id: room.roomId,
      state_key: userId,
      sender: userId,
    };
    room.currentState.setStateEvents([
      new MatrixEvent({ ...membership, event_id: '$leave', content: { membership: 'leave' } }),
    ]);
    const record = buildThreadRecord({ room, threadRootId: entry.threadRootId });
    renderItem({
      ...entry,
      threadRecord: {
        ...record,
        presentation: { ...record.presentation, summaryText: `Ask ${userId}` },
      },
    });
    expect(getOpenButton().props['aria-label']).toContain(`Ask ${userId}`);

    const backfill = (event: MatrixEvent) =>
      act(() => room.addEventsToTimeline([event], true, false, room.getLiveTimeline()));
    buildViewModelMock.mockClear();
    backfill(
      new MatrixEvent({
        type: 'm.room.message',
        room_id: room.roomId,
        event_id: '$old-message',
        sender: userId,
        content: { msgtype: 'm.text', body: 'Hello' },
      })
    );
    expect(buildViewModelMock).not.toHaveBeenCalled();
    backfill(
      new MatrixEvent({
        ...membership,
        event_id: '$earlier-name',
        content: { membership: 'join' },
        unsigned: { prev_content: { displayname: 'Earlier Name' } },
      })
    );
    expect(room.getMember(userId)?.membership).toBe('leave');
    expect(getOpenButton().props['aria-label']).toContain('Ask Earlier Name');
  });

  it('saves the root the SDK holds through the engine', () => {
    const rootEvent = new MatrixEvent({ event_id: entry.threadRootId, room_id: room.roomId });
    const findEventById = vi.spyOn(room, 'findEventById').mockReturnValue(rootEvent);
    try {
      renderItem();
    } finally {
      findEventById.mockRestore();
    }

    expect(saveThreadRootMock).toHaveBeenCalledWith(
      engine.persist,
      room,
      entry.threadRootId,
      rootEvent
    );
    expect(requestCachedThreadRootMock).not.toHaveBeenCalled();
  });

  it('uses room navigation in classic mode', async () => {
    roomViewModeState.value = 'classic';
    renderItem();

    await act(() => getOpenButton().props.onClick());

    expect(navigateRoomMock).toHaveBeenCalledWith(entry.roomId, entry.threadRootId, {
      state: { homeRoomReveal: 'preserve' },
    });
  });

  it.each([
    ['background job only', false, 'streaming'],
    ['live stream', true, 'streaming'],
    ['live stream with a pending background approval', true, 'needs-attention'],
  ] as const)('uses live streaming for the dot: %s', (_name, isStreaming, attentionState) => {
    buildViewModelMock.mockReturnValue({ ...viewModel, isStreaming, attentionState });
    renderItem();
    expect(renderer!.root.findAllByProps({ 'data-streaming-dot': true })).toHaveLength(
      isStreaming ? 1 : 0
    );
    expect(getOpenButton().props['aria-label'].includes('Agent streaming')).toBe(isStreaming);
  });

  it('opens the hover details without a delay', () => {
    renderItem();

    expect(renderer!.root.findByProps({ 'data-tooltip-delay': 0 })).toBeDefined();
  });

  it('shows room, agent, message count, and activity in the hover details', () => {
    renderItem();
    const text = getText(renderer!.root.findByProps({ className: 'EntryTooltipDetails' }));
    expect(text).toContain('Research');
    expect(text).toContain('Research Agent');
    expect(text).toContain('4 msgs');
    expect(text).toContain('1m ago');
  });

  it('ends the hover details with the live status rows', () => {
    renderItem();
    const grid = renderer!.root.findByProps({ className: 'EntryTooltipDetails' });
    expect(grid.findByProps({ 'data-live-status': '$thread' })).toBeDefined();
  });

  it("ends the hover card with the plugins' details of the thread, after its rows", () => {
    renderItem();
    const grid = renderer!.root.findByProps({ className: 'EntryTooltipDetails' });
    const details = renderer!.root.findByProps({ 'data-plugin-details': '$thread' });
    expect(grid.findAllByProps({ 'data-plugin-details': '$thread' })).toHaveLength(0);
    const card = grid.parent!.children;
    expect(details.parent!.props).toMatchObject({ room, threadId: '$thread' });
    expect(card.indexOf(details.parent!)).toBe(card.indexOf(grid) + 1);
  });

  it('ignores a thread without Resolve rights or navigation and offers Undo', async () => {
    const userId = room.myUserId;
    store.set(ignoredThreadsAccountAtom, { userId, rooms: {} });
    store.set(pendingIgnoredThreadsAtom, { userId, deviceId: 'device', edits: {} });
    resolvePermission.canToggle = false;
    const { roomId, threadRootId } = entry;
    renderItem();
    const root = renderer!.root;
    expect(root.findAllByProps({ 'aria-label': 'Resolve' })).toHaveLength(0);
    const ignore = root.find(
      (node) => node.type === 'button' && node.props['aria-label'] === 'Not for me'
    );
    await act(() => ignore.props.onClick({ detail: 1 }));

    expect(store.get(effectiveIgnoredThreadsAtom)[roomId]?.[threadRootId]?.watermark_ts).toBe(200);
    expect(store.get(threadIgnoreUndoAtom)).toEqual({ roomId, threadRootId });
    expect(navigateRoomMock).not.toHaveBeenCalled();
    expect(navigateRoomThreadDirectMock).not.toHaveBeenCalled();
  });

  it('hides Resolve for room pins while retaining Ignore', () => {
    renderItem();
    expect(renderer!.root.findAllByProps({ 'aria-label': 'Resolve' }).length).toBeGreaterThan(0);
    act(() => syncPins(['$thread']));
    expect(renderer!.root.findAllByProps({ 'aria-label': 'Resolve' })).toHaveLength(0);
    expect(renderer!.root.findByProps({ 'aria-label': 'Not for me' })).toBeDefined();
    act(() => syncPins([]));
    expect(renderer!.root.findAllByProps({ 'aria-label': 'Resolve' }).length).toBeGreaterThan(0);
  });

  it('hides Resolve on resolved threads', () => {
    renderItem({ ...entry, isResolved: true });
    expect(renderer!.root.findAllByProps({ 'aria-label': 'Resolve' })).toHaveLength(0);
  });

  it('does not offer Ignore for a pending root', () => {
    renderItem({ ...entry, threadRootId: '~local' });
    expect(renderer!.root.findAllByProps({ 'aria-label': 'Not for me' })).toHaveLength(0);
  });

  it('resolves without opening the thread', async () => {
    renderItem();

    await act(() => renderer!.root.findByProps({ 'aria-label': 'Resolve' }).props.onClick());

    expect(setResolvedMock).toHaveBeenCalledWith(entry.threadRootId, true);
    expect(navigateRoomMock).not.toHaveBeenCalled();
    expect(navigateRoomThreadDirectMock).not.toHaveBeenCalled();
  });
});
