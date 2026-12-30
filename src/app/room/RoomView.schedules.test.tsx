// @vitest-environment jsdom
import type { ReactNode, RefObject } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createClient, Room } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RoomProvider } from '../matrix/hooks/useRoom';
import {
  roomSchedulesDialogAtom,
  roomTriggersDialogAtom,
} from '../navigation/roomDestinationDialogs';
import { DestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import { RoomView } from './RoomView';
import type { RoomViewHeaderProps } from './RoomViewHeader';

const mx = createClient({ baseUrl: 'https://matrix.example.org', userId: '@alice:example.org' });
const room = new Room('!room:example.org', mx, '@alice:example.org');

const { capturedHeaderProps, threadRouteState, threadLayoutState } = vi.hoisted(() => {
  const threadLayoutState: { layout: 'full' | 'beside'; roomy: boolean } = {
    layout: 'full',
    roomy: false,
  };
  return {
    capturedHeaderProps: [] as RoomViewHeaderProps[],
    threadRouteState: { effectiveThreadId: undefined as string | undefined },
    threadLayoutState,
  };
});

vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => mx }));
vi.mock('../matrix/hooks/usePowerLevels', () => ({ usePowerLevelsContext: () => ({}) }));
vi.mock('../matrix/hooks/useRoomCreators', () => ({ useRoomCreators: () => new Set() }));
vi.mock('../matrix/hooks/useStateEvent', () => ({ useStateEvent: () => undefined }));
vi.mock('../event-store/engine/engineContext', () => ({
  useSyncEngine: () => ({ noteRoomFocused: () => undefined, clearRoomFocus: () => undefined }),
}));
vi.mock(import('./threadLayout'), async (original) => ({
  ...(await original()),
  useThreadLayout: () => ({
    layout: threadLayoutState.layout,
    roomy: threadLayoutState.roomy,
    setLayout: vi.fn(),
  }),
}));
vi.mock('./useRoomViewThreadState', () => ({
  useRoomViewThreadState: () => ({
    effectiveThreadId: threadRouteState.effectiveThreadId,
    viewMode: 'compact',
    threadNotFound: false,
    handleExitThread: () => undefined,
    handleThreadRootDeleted: () => undefined,
    storeThreadSummary: () => undefined,
    summaryMap: new Map(),
    threadSortFreezeState: null,
  }),
}));
vi.mock(import('./RoomViewHeader'), async (original) => {
  const { RoomViewHeader } = await original();
  return {
    RoomViewHeader: (props: RoomViewHeaderProps) => {
      capturedHeaderProps.push(props);
      return <RoomViewHeader {...props} />;
    },
  };
});
vi.mock('../triggers/useRoomTriggers', () => import('../triggers/useRoomTriggers.test.shared'));
vi.mock('../navigation/useRoomViewMode', () => ({
  useRoomViewMode: () => ({
    viewMode: 'compact',
    setViewMode: vi.fn(),
    availableViewModes: ['compact'],
  }),
}));
vi.mock('../matrix/hooks/useRoomsNotificationPreferences', () => ({
  getRoomNotificationMode: () => 'all_messages',
  getRoomNotificationModeIcon: () => undefined,
  useRoomsNotificationPreferencesContext: () => ({}),
}));
vi.mock('../notifications/MarkRoomReadMenuItem', () => ({ MarkRoomReadMenuItem: () => null }));
vi.mock('../rooms/archive/ArchiveRoomMenuItem', () => ({ ArchiveRoomMenuItem: () => null }));
vi.mock('../notifications/RoomNotificationSwitcher', () => ({
  RoomNotificationModeSwitcher: () => null,
}));
vi.mock('../matrix/hooks/useMediaAuthentication', () => ({ useMediaAuthentication: () => false }));
vi.mock('../matrix/hooks/useSpace', () => ({ useSpaceOptionally: () => undefined }));
vi.mock('../matrix/hooks/useRoomPermissions', () => ({
  useRoomPermissions: () => ({ action: () => false, event: () => true, stateEvent: () => false }),
}));
vi.mock('./ThreadView', () => ({
  ThreadView: ({
    roomHeader,
  }: {
    roomHeader?: (headerRef: RefObject<HTMLElement | null>) => ReactNode;
  }) => (
    <>
      {roomHeader?.({ current: null })}
      <button type="button">Thread action</button>
    </>
  ),
}));
vi.mock('../timeline/RoomTimeline', () => ({ RoomTimeline: () => null }));
vi.mock('../timeline/typing/RoomViewTyping', () => ({ RoomViewTyping: () => null }));
vi.mock('../timeline/RoomViewFollowing', () => ({ RoomViewFollowing: () => null }));
vi.mock('../background-jobs/BackgroundJobsBar', () => ({ BackgroundJobsBar: () => null }));
vi.mock('../approvals/ThreadApprovalProvider', () => ({
  ThreadApprovalProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../composer/RoomInput', () => ({ RoomInput: () => null }));

const tree = (
  store: ReturnType<typeof createStore>,
  activeRoom = room,
  threadId = threadRouteState.effectiveThreadId
) => (
  <Provider store={store}>
    <DestinationTestProvider>
      <MemoryRouter>
        <RoomProvider value={activeRoom}>
          <RoomView room={activeRoom} threadId={threadId} hasMindroomAgents />
        </RoomProvider>
      </MemoryRouter>
    </DestinationTestProvider>
  </Provider>
);

beforeEach(() => {
  // The real focus trap checks for rendered controls; jsdom does not lay them out.
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([
    new DOMRect(0, 0, 40, 40),
  ] as unknown as DOMRectList);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  capturedHeaderProps.length = 0;
  threadRouteState.effectiveThreadId = undefined;
  threadLayoutState.layout = 'full';
  threadLayoutState.roomy = false;
});

describe('RoomView schedule wiring', () => {
  it('passes agent presence and the active thread to the full-width thread header', () => {
    threadRouteState.effectiveThreadId = '$thread-1';
    render(tree(createStore()));
    expect(capturedHeaderProps).toContainEqual(
      expect.objectContaining({ hasMindroomAgents: true, threadId: '$thread-1' })
    );
  });

  it('passes the open thread to the room header in side-by-side layout', () => {
    threadRouteState.effectiveThreadId = '$thread-1';
    threadLayoutState.layout = 'beside';
    threadLayoutState.roomy = true;
    render(tree(createStore()));
    const roomHeader = capturedHeaderProps.find((props) => props.threadId === undefined);
    expect(roomHeader?.openThreadId).toBe('$thread-1');
    expect(roomHeader?.hasMindroomAgents).toBe(true);
  });
});

it.each(['Scheduled tasks', 'Triggers'])(
  'keeps %s open across a header swap and returns focus after backdrop dismissal',
  async (name) => {
    threadRouteState.effectiveThreadId = '$thread-1';
    threadLayoutState.layout = 'beside';
    const store = createStore();
    const { rerender } = render(tree(store));
    const oldHeader = screen.getByRole('banner');
    const opener = screen.getByRole<HTMLButtonElement>('button', { name: 'Thread action' });
    act(() => {
      if (name === 'Scheduled tasks')
        store.set(roomSchedulesDialogAtom, { roomId: room.roomId, threadId: '$thread-1', opener });
      else store.set(roomTriggersDialogAtom, { roomId: room.roomId, opener });
    });
    expect(screen.getByRole('dialog', { name })).toBeTruthy();

    threadLayoutState.roomy = true;
    rerender(tree(store));
    expect(oldHeader.isConnected).toBe(false);
    expect(opener.isConnected).toBe(true);
    const dialog = screen.getByRole('dialog', { name });
    const backdrop = dialog.parentElement?.previousElementSibling;
    expect(backdrop).toBeInstanceOf(HTMLElement);
    fireEvent.mouseDown(backdrop!);
    expect(screen.queryByRole('dialog', { name })).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(opener));
  }
);

it('clears schedules on a thread change, and both dialogs on a room change', () => {
  const thread = '$thread-1';
  threadRouteState.effectiveThreadId = thread;
  const store = createStore();
  const { rerender } = render(tree(store));
  const schedules = { roomId: room.roomId, threadId: thread };
  const triggers = { roomId: room.roomId };
  act(() => {
    store.set(roomSchedulesDialogAtom, schedules);
    store.set(roomTriggersDialogAtom, triggers);
  });
  threadRouteState.effectiveThreadId = '$thread-2';
  rerender(tree(store));
  expect(store.get(roomSchedulesDialogAtom)).toBeUndefined();
  expect(store.get(roomTriggersDialogAtom)).toBe(triggers);
  act(() => store.set(roomSchedulesDialogAtom, { ...schedules, threadId: '$thread-2' }));
  rerender(tree(store, new Room('!other:example.org', mx, '@alice:example.org')));
  expect(store.get(roomSchedulesDialogAtom)).toBeUndefined();
  expect(store.get(roomTriggersDialogAtom)).toBeUndefined();
});
