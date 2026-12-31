// @vitest-environment jsdom
import { act, cleanup, fireEvent, renderHook, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { MatrixClient, MatrixEvent, MemoryStore, Room } from 'matrix-js-sdk';
import type { PropsWithChildren } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveDestination, type DestinationRequest } from '../destinations/destinationRegistry';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { RoomProvider } from '../matrix/hooks/useRoom';
import { TriggerHealthNotice } from '../messages/TriggerHealthNotice';
import { parsePowerLevels } from '../matrix/protocol/powerLevels';
import { readChatUiAction } from '../matrix/protocol/chatUiProtocol';
import {
  destinationNoticeAtom,
  pendingRoomDestinationAtom,
  useDestinationNavigator,
} from '../navigation/destinationContext';
import {
  roomSchedulesDialogAtom,
  roomTriggersDialogAtom,
} from '../navigation/roomDestinationDialogs';
import { roomSettingsAtom, RoomSettingsPage } from '../navigation/roomSettingsState';
import { DestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import {
  ROOM_TIMELINE_BESIDE_THREAD,
  UnsavedPanelContext,
  useReportUnsavedAnswer,
} from '../navigation/unsavedMessageAnswers';
import { useRoomDestinations } from './useRoomDestinations';

vi.mock('../event-store/threads/useThreadPinning', () => ({ usePinnedEventIds: () => [] }));
vi.mock('../matrix/protocol/chatUiProtocol', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../matrix/protocol/chatUiProtocol')>()),
  readChatUiAction: vi.fn(),
}));

const VIEWER = '@me:example.org';
const ROOM = '!room:example.org';
const THREAD = '$thread';
const SENDER = '@mindroom_dev:example.org';
const OTHER = '@dev:example.org';

type Options = {
  threadId?: string;
  hasAgent?: boolean;
  computerOpen?: boolean;
  controlledAgent?: string;
  renderDestination?: DestinationRequest;
  canvasPending?: boolean;
  visitId?: string;
  historicalTrigger?: boolean;
  editPane?: 'room' | 'thread';
  panels?: Parameters<typeof useRoomDestinations>[0]['panels'];
  visiblePanel?: string;
};

function ActiveEdit() {
  useReportUnsavedAnswer(true);
  return null;
}

function mount(pending?: ReturnType<typeof makePending>, initialProps: Options = {}) {
  const store = createStore();
  const mx = new MatrixClient({
    baseUrl: 'https://example.org',
    userId: VIEWER,
    store: new MemoryStore(),
  });
  const room = new Room(ROOM, mx, VIEWER);
  let finishMembers!: (loaded: boolean) => void;
  let failMembers!: (error: Error) => void;
  vi.spyOn(room, 'membersLoaded').mockReturnValue(false);
  vi.spyOn(room, 'loadMembersIfNeeded').mockReturnValue(
    new Promise((resolve, reject) => {
      finishMembers = resolve;
      failMembers = reject;
    })
  );
  const showComputer = vi.fn();
  const showCanvas = vi.fn();
  const requestPanel = vi.fn((_id: string, show: () => void) => show());
  const toggle = vi.fn();
  const powerLevels = parsePowerLevels({ invite: 50 });
  store.set(pendingRoomDestinationAtom, pending);
  const wrapper = ({ children }: PropsWithChildren) => (
    <Provider store={store}>
      <MatrixClientProvider value={mx}>
        <DestinationTestProvider>
          {children}
          {initialProps.editPane && (
            <UnsavedPanelContext
              value={initialProps.editPane === 'room' ? ROOM_TIMELINE_BESIDE_THREAD : undefined}
            >
              <ActiveEdit />
            </UnsavedPanelContext>
          )}
          {initialProps.historicalTrigger && (
            <RoomProvider value={room}>
              <TriggerHealthNotice
                roomId={ROOM}
                health={{ status: 'failed', triggerId: 'daily', rawBody: 'Trigger failed.' }}
              />
            </RoomProvider>
          )}
        </DestinationTestProvider>
      </MatrixClientProvider>
    </Provider>
  );
  const { result, rerender } = renderHook(
    (options: Options) => {
      const { dialog, evaluateDestination } = useRoomDestinations({
        room,
        threadId: options.threadId ?? THREAD,
        routedThreadId: options.threadId ?? THREAD,
        routeReady: true,
        visitId: options.visitId ?? 'visit',
        hasMindroomAgents: options.hasAgent ?? true,
        classic: false,
        powerLevels,
        panels: options.panels ?? [],
        visiblePanel: options.visiblePanel,
        request: requestPanel,
        computer: {
          agents: [OTHER, SENDER].map((userId) => ({ userId, name: 'dev' })),
          open: options.computerOpen ?? false,
          controlling: options.controlledAgent !== undefined,
          controlledAgent: options.controlledAgent,
          toggle,
          show: showComputer,
        },
        canvas: {
          enabled: true,
          inCall: false,
          pending: options.canvasPending ?? false,
          loadContext: THREAD,
          show: showCanvas,
        },
      });
      return {
        dialog,
        navigator: useDestinationNavigator(),
        renderedDenial: options.renderDestination && evaluateDestination(options.renderDestination),
      };
    },
    { wrapper, initialProps }
  );
  return {
    store,
    result,
    rerender,
    showComputer,
    showCanvas,
    requestPanel,
    toggle,
    finishMembers,
    failMembers,
  };
}

function makePending(request: DestinationRequest) {
  const destination = resolveDestination(request.destination, request.params);
  if (!destination.ok) throw new Error(destination.code);
  return { visitId: 'visit', roomId: ROOM, threadId: THREAD, destination, request };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it.each(['room', 'thread'] as const)(
  'arbitrates revealing folded Members with an edit in the %s pane',
  async (editPane) => {
    const show = vi.fn();
    const options: Options = {
      editPane,
      panels: [{ id: 'members', open: true, destination: { id: 'room/panel/members' }, show }],
    };
    const { result, rerender, store } = mount(undefined, options);
    const openMembers = () =>
      act(() => result.current.navigator.openHref('mindroom://ui/room/panel/members'));
    await openMembers();
    if (editPane === 'room') {
      expect(store.get(destinationNoticeAtom)).toBe('unfinishedWork');
      expect(show).not.toHaveBeenCalled();
      rerender({ ...options, visiblePanel: 'members' });
      await openMembers();
    }
    expect(store.get(destinationNoticeAtom)).toBeUndefined();
    expect(show).toHaveBeenCalledExactlyOnceWith('presentation');
  }
);

it('checks room permissions when consuming an alias handoff', () => {
  const { store, result } = mount(
    makePending({
      destination: 'room/dialog/invite',
      params: { room: ROOM, thread: THREAD },
      source: { roomId: '!original:example.org', threadId: '$draft' },
    })
  );
  expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBe('permission');
  expect(result.current.dialog).toBeFalsy();
});

it('closes a linked dialog when the room switches threads', () => {
  const { result, rerender } = mount();
  act(() => {
    result.current.navigator.openHref('mindroom://ui/room/dialog/jump-to-time');
  });
  expect(result.current.dialog).toBeTruthy();
  rerender({ threadId: '$other' });
  expect(result.current.dialog).toBeFalsy();
  rerender({});
  expect(result.current.dialog).toBeFalsy();
});

it('rejects an explicit canvas event from another thread but opens it in its own thread', () => {
  const { store, result, showCanvas } = mount();
  const canvasEvent = new MatrixEvent({ event_id: '$canvas' });
  const action = {
    action: 'show_canvas',
    agentUserId: SENDER,
    requesterId: VIEWER,
    eventId: '$canvas',
    revisionEventId: '$canvas',
    event: canvasEvent,
    canvas: { title: 'Plan', html: '<p>Plan</p>' },
  } as const;
  const intent = {
    destination: 'room/panel/canvas',
    params: { eventId: '$canvas' },
    source: { roomId: ROOM, threadId: THREAD },
    canvasEvent,
  };
  vi.mocked(readChatUiAction).mockReturnValue({ ...action, threadId: '$other' });
  act(() => result.current.navigator.open(intent));
  expect(store.get(destinationNoticeAtom)).toBe('unavailable');
  expect(showCanvas).not.toHaveBeenCalled();

  vi.mocked(readChatUiAction).mockReturnValue({ ...action, threadId: THREAD });
  act(() => result.current.navigator.open(intent));
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
  expect(showCanvas).toHaveBeenCalledExactlyOnceWith(canvasEvent, undefined);
});

it('rejects an ambiguous short name for people, but opens the authenticated agent sender', () => {
  const { store, result, showComputer } = mount();
  const intent = {
    destination: 'room/panel/computer',
    params: { agent: 'dev' },
    source: { roomId: ROOM, threadId: THREAD },
  };
  act(() => result.current.navigator.open(intent));
  expect(store.get(destinationNoticeAtom)).toBe('unavailable');
  expect(showComputer).not.toHaveBeenCalled();

  act(() =>
    result.current.navigator.open({ ...intent, initiator: 'agent', senderAgentUserId: SENDER })
  );
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
  expect(showComputer).toHaveBeenCalledExactlyOnceWith(SENDER);

  act(() =>
    result.current.navigator.open({
      ...intent,
      initiator: 'agent',
      senderAgentUserId: SENDER,
      params: { agent: OTHER },
    })
  );
  expect(store.get(destinationNoticeAtom)).toBe('agentScope');
  expect(showComputer).toHaveBeenCalledTimes(1);
});

it('locks only a user Computer link that switches the controlled agent', () => {
  const show = vi.fn();
  const options: Options = {
    computerOpen: true,
    controlledAgent: SENDER,
    panels: [{ id: 'members', open: false, destination: { id: 'room/panel/members' }, show }],
  };
  const { store, result, rerender, showComputer, requestPanel, toggle } = mount(undefined, options);
  const open = (href: string) =>
    act(() => {
      result.current.navigator.openHref(href);
    });
  const computerHref = 'mindroom://ui/room/panel/computer';
  const target = (userId: string) => `${computerHref}?agent=${encodeURIComponent(userId)}`;

  open(target(SENDER));
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
  expect(showComputer).toHaveBeenCalledExactlyOnceWith(SENDER);

  open(computerHref);
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
  expect(showComputer).toHaveBeenCalledTimes(1);
  expect(toggle).not.toHaveBeenCalled();

  open('mindroom://ui/room/panel/members');
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
  expect(show).toHaveBeenCalledExactlyOnceWith('presentation');

  requestPanel.mockClear();
  showComputer.mockClear();
  open(target(OTHER));
  expect(store.get(destinationNoticeAtom)).toBe('locked');
  expect(requestPanel).not.toHaveBeenCalled();
  expect(showComputer).not.toHaveBeenCalled();

  rerender({ ...options, controlledAgent: undefined });
  open(target(OTHER));
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
  expect(showComputer).toHaveBeenCalledExactlyOnceWith(OTHER);
});

it('evaluates an agent Computer notice as its controller changes without unlocking', () => {
  const options: Options = {
    computerOpen: true,
    controlledAgent: SENDER,
    renderDestination: {
      destination: 'room/panel/computer',
      initiator: 'agent',
      senderAgentUserId: SENDER,
      source: { roomId: ROOM, threadId: THREAD },
    },
  };
  const { result, rerender } = mount(undefined, options);
  expect(result.current.renderedDenial).toBeUndefined();
  rerender({ ...options, controlledAgent: OTHER });
  expect(result.current.renderedDenial).toBe('locked');
  rerender({ ...options, controlledAgent: undefined });
  expect(result.current.renderedDenial).toBeUndefined();
});

it('does not offer the sub-agents panel without runs in the conversation', () => {
  const { result } = mount();
  expect(
    result.current.navigator.evaluate({
      destination: 'room/panel/subagents',
      source: { roomId: ROOM, threadId: THREAD },
    })
  ).toBe('unavailable');
});

it('opens a historical trigger in place after the last agent leaves, without enabling links', () => {
  const { store, result } = mount(undefined, { hasAgent: false, historicalTrigger: true });
  const opener = screen.getByRole('button');
  fireEvent.click(opener);
  expect(store.get(roomTriggersDialogAtom)).toEqual({ roomId: ROOM, triggerId: 'daily', opener });
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
  expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();

  act(() => store.set(roomTriggersDialogAtom, undefined));
  act(() => {
    result.current.navigator.openHref('mindroom://ui/room/dialog/triggers?triggerId=daily', {
      roomId: ROOM,
      threadId: THREAD,
    });
  });
  expect(store.get(roomTriggersDialogAtom)).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBe('unavailable');
});

it.each([
  ['room/dialog/triggers', roomTriggersDialogAtom],
  ['room/dialog/schedules', roomSchedulesDialogAtom],
] as const)('waits for lazy members before opening %s', async (destination, dialog) => {
  const handoff = makePending({ destination });
  const { store, rerender, finishMembers } = mount(handoff, { hasAgent: false });
  expect(store.get(pendingRoomDestinationAtom)).toBe(handoff);
  expect(store.get(dialog)).toBeUndefined();
  await act(async () => {
    rerender({ hasAgent: true });
    finishMembers(true);
  });
  expect(store.get(dialog)?.roomId).toBe(ROOM);
  expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
});

it('settles unavailable when the member list fails', async () => {
  const { store, failMembers } = mount(makePending({ destination: 'room/dialog/schedules' }), {
    hasAgent: false,
  });
  await act(async () => failMembers(new Error('members unavailable')));
  expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBe('unavailable');
  expect(store.get(roomSchedulesDialogAtom)).toBeUndefined();
});

it.each([
  ['room/settings/mindroom', RoomSettingsPage.MindroomPage],
  ['room/settings/developer-tools', RoomSettingsPage.DeveloperToolsPage],
] as const)('opens %s without agent membership or global developer tools', (destination, page) => {
  const { store } = mount(makePending({ destination }), { hasAgent: false });
  expect(store.get(roomSettingsAtom)).toMatchObject({ roomId: ROOM, page });
});

it('unfolds passive Computer without toggling it or choosing another agent', () => {
  const { requestPanel, toggle, showComputer } = mount(
    makePending({ destination: 'room/panel/computer' }),
    { computerOpen: true }
  );
  expect(requestPanel).toHaveBeenCalledWith('computer', expect.any(Function), 'presentation');
  expect(toggle).not.toHaveBeenCalled();
  expect(showComputer).not.toHaveBeenCalled();
});

it('waits for a passive unparameterized Canvas index decision but does not replay across visits', () => {
  const handoff = makePending({ destination: 'room/panel/canvas' });
  const { store, rerender } = mount(handoff, { canvasPending: true });
  expect(store.get(pendingRoomDestinationAtom)).toBe(handoff);
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
  rerender({ canvasPending: false, visitId: 'another-visit' });
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
  rerender({ canvasPending: false });
  expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBe('unavailable');
});

it.each(['!other:example.org', ROOM])(
  'does not consume an agent handoff outside its authenticated scope: %s',
  (roomId) => {
    const { store, showComputer } = mount(
      makePending({
        destination: 'room/panel/computer',
        initiator: 'agent',
        senderAgentUserId: SENDER,
        source: { roomId, threadId: roomId === ROOM ? '$other' : THREAD },
      })
    );
    expect(store.get(destinationNoticeAtom)).toBe('agentScope');
    expect(showComputer).not.toHaveBeenCalled();
  }
);
