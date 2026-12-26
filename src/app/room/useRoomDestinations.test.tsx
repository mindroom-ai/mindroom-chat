// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { MatrixClient, MatrixEvent, MemoryStore, Room } from 'matrix-js-sdk';
import type { PropsWithChildren } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveDestination, type DestinationRequest } from '../destinations/destinationRegistry';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { parsePowerLevels } from '../matrix/protocol/powerLevels';
import { readChatUiAction } from '../matrix/protocol/chatUiProtocol';
import {
  destinationNoticeAtom,
  pendingRoomDestinationAtom,
  useDestinationNavigator,
} from '../navigation/destinationContext';
import { DestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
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

function mount(pending?: ReturnType<typeof makePending>) {
  const store = createStore();
  const mx = new MatrixClient({
    baseUrl: 'https://example.org',
    userId: VIEWER,
    store: new MemoryStore(),
  });
  const room = new Room(ROOM, mx, VIEWER);
  const showComputer = vi.fn();
  const showCanvas = vi.fn();
  const powerLevels = parsePowerLevels({ invite: 50 });
  store.set(pendingRoomDestinationAtom, pending);
  const wrapper = ({ children }: PropsWithChildren) => (
    <Provider store={store}>
      <MatrixClientProvider value={mx}>
        <DestinationTestProvider>{children}</DestinationTestProvider>
      </MatrixClientProvider>
    </Provider>
  );
  const { result } = renderHook(
    () => {
      const dialog = useRoomDestinations({
        room,
        threadId: THREAD,
        routedThreadId: THREAD,
        routeReady: true,
        hasMindroomAgents: true,
        classic: false,
        powerLevels,
        panels: [],
        request: (_panel, show) => show(),
        computer: {
          agents: [OTHER, SENDER].map((userId) => ({ userId, name: 'dev' })),
          open: false,
          controlling: false,
          toggle: () => undefined,
          show: showComputer,
        },
        canvas: { enabled: true, inCall: false, loadContext: THREAD, show: showCanvas },
      });
      return { dialog, navigator: useDestinationNavigator() };
    },
    { wrapper }
  );
  return { store, result, showComputer, showCanvas };
}

function makePending(request: DestinationRequest) {
  const destination = resolveDestination(request.destination, request.params);
  if (!destination.ok) throw new Error(destination.code);
  return { path: '/room', roomId: ROOM, threadId: THREAD, destination, request };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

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

it('does not offer the sub-agents panel without runs in the conversation', () => {
  const { result } = mount();
  expect(
    result.current.navigator.evaluate({
      destination: 'room/panel/subagents',
      source: { roomId: ROOM, threadId: THREAD },
    })
  ).toBe('unavailable');
});
