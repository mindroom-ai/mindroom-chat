// @vitest-environment jsdom
import type { ReactNode, RefObject } from 'react';
import { cleanup, render } from '@testing-library/react';
import { createClient, Room } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
vi.mock('../matrix/hooks/useRoomPermissions', () => ({
  useRoomPermissions: () => ({ event: () => true }),
}));
vi.mock('../matrix/hooks/useStateEvent', () => ({ useStateEvent: () => undefined }));
vi.mock('../event-store/engine/engineContext', () => ({
  useSyncEngine: () => ({ noteRoomFocused: () => undefined, clearRoomFocus: () => undefined }),
}));
vi.mock('./threadLayout', () => ({
  THREAD_COLUMN_WIDTH_KEY: 'thread-col-width',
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
vi.mock('./RoomViewHeader', () => ({
  RoomViewHeader: (props: RoomViewHeaderProps) => {
    capturedHeaderProps.push(props);
    return null;
  },
}));
vi.mock('./ThreadView', () => ({
  ThreadView: ({
    roomHeader,
  }: {
    roomHeader?: (headerRef: RefObject<HTMLElement | null>) => ReactNode;
  }) => roomHeader?.({ current: null }) ?? null,
}));
vi.mock('../timeline/RoomTimeline', () => ({ RoomTimeline: () => null }));
vi.mock('../timeline/typing/RoomViewTyping', () => ({ RoomViewTyping: () => null }));
vi.mock('../timeline/RoomViewFollowing', () => ({ RoomViewFollowing: () => null }));
vi.mock('../background-jobs/BackgroundJobsBar', () => ({ BackgroundJobsBar: () => null }));
vi.mock('../approvals/ThreadApprovalProvider', () => ({
  ThreadApprovalProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../composer/RoomInput', () => ({ RoomInput: () => null }));

afterEach(() => {
  cleanup();
  capturedHeaderProps.length = 0;
  threadRouteState.effectiveThreadId = undefined;
  threadLayoutState.layout = 'full';
  threadLayoutState.roomy = false;
});

describe('RoomView schedule wiring', () => {
  it('passes agent presence and the active thread to the full-width thread header', () => {
    threadRouteState.effectiveThreadId = '$thread-1';
    render(<RoomView room={room} threadId="$thread-1" hasMindroomAgents />);
    expect(capturedHeaderProps).toContainEqual(
      expect.objectContaining({ hasMindroomAgents: true, threadId: '$thread-1' })
    );
  });

  it('passes the open thread to the room header in side-by-side layout', () => {
    const prevResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    try {
      threadRouteState.effectiveThreadId = '$thread-1';
      threadLayoutState.layout = 'beside';
      threadLayoutState.roomy = true;
      render(<RoomView room={room} threadId="$thread-1" forkAt="$event-1" hasMindroomAgents />);
      const roomHeader = capturedHeaderProps.find((props) => props.threadId === undefined);
      expect(roomHeader?.openThreadId).toBe('$thread-1');
      expect(roomHeader?.hasMindroomAgents).toBe(true);
    } finally {
      globalThis.ResizeObserver = prevResizeObserver;
    }
  });
});
