// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { fireEvent, waitFor } from '@testing-library/react';
import { createRoot, type Root } from 'react-dom/client';
import type { FocusTrap } from 'focus-trap-react';
import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadActionsMenu } from './ThreadActionsMenu';
import { ThreadContextBanner } from './ThreadContextBanner';
import { deferred } from './open/test-utils/deferred';

vi.mock('./useThreadRootEvent', () => ({ useThreadRootEvent: () => '$root' }));
vi.mock('./useThreadHeaderInfo', () => ({
  useThreadHeaderInfo: () => ({ scheduledTaskCount: 0 }),
}));
vi.mock('./ThreadHeaderSlot', () => ({ ThreadHeaderSlot: () => null }));
vi.mock('../event-store/sdk/cachedThreadRoots', () => ({ useCachedThreadRoot: () => undefined }));
vi.mock('../triggers/useRoomTriggers', () => import('../triggers/useRoomTriggers.test.shared'));
vi.mock('../approvals/ThreadApprovalControls', () => ({ ThreadApprovalPermissions: () => null }));
vi.mock('../approvals/auto-approve/AutoApproveChip', () => ({ AutoApproveChip: () => null }));
vi.mock('../ui/glass/liquid/useLiquidGlass', () => ({ useLiquidGlass: (ref: unknown) => ref }));

vi.mock('./fork/useStartThreadFork', () => ({ useStartThreadFork: () => () => undefined }));
vi.mock('../matrix/hooks/useRoomThreadMode', () => ({ useRoomThreadMode: () => undefined }));
vi.mock('../ui/styles/Motion.css', () => ({
  motion: { duration: { Normal: '0ms', Fast: '0ms' }, easing: { Standard: 'linear' } },
}));

const state = vi.hoisted(() => ({
  updatingTags: false,
  save: vi.fn(),
  regenerate: vi.fn(),
  resolve: vi.fn<() => Promise<void>>(),
}));
vi.mock('./tags/useThreadTags', () => ({
  useThreadTags: () => ({
    tags: { triage: { set_by: '@me:test', set_at: '2026-01-01T00:00:00Z' } },
    displayTags: ['triage'],
    availableTags: ['urgent'],
    canEdit: true,
    isResolved: false,
  }),
}));
vi.mock('./tags/useMutateThreadTags', () => ({
  useMutateThreadTags: () => {
    const [pending, setPending] = useState(false);
    return {
      updating: state.updatingTags || pending,
      setResolved: async () => {
        setPending(true);
        try {
          await state.resolve();
        } finally {
          setPending(false);
        }
      },
    };
  },
}));
vi.mock('../event-store/threads/useThreadPinning', () => ({
  useThreadPinning: () => ({ pinnedEventIds: [], canPin: false, updating: false }),
}));
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({ getSafeUserId: () => '@me:test' }),
  useOptionalMatrixClient: () => undefined,
}));
vi.mock('../matrix/hooks/usePowerLevels', () => ({ usePowerLevels: () => ({}) }));
vi.mock('../matrix/hooks/useRoomCreators', () => ({ useRoomCreators: () => new Set() }));
vi.mock('../matrix/hooks/useRoomMembers', () => ({
  useRoomMembers: () => [{ userId: '@mindroom_helper:test', name: 'Helper', membership: 'join' }],
}));
vi.mock('./summary/threadSummaryActions', async (original) => ({
  ...(await original<typeof import('./summary/threadSummaryActions')>()),
  saveThreadSummary: state.save,
  requestThreadSummary: state.regenerate,
}));
vi.mock('focus-trap-react', async (original) => {
  const { FocusTrap: RealFocusTrap } = await original<{ FocusTrap: typeof FocusTrap }>();
  return {
    FocusTrap: ({ focusTrapOptions, ...props }: React.ComponentProps<typeof FocusTrap>) => (
      <RealFocusTrap
        {...props}
        focusTrapOptions={{
          ...focusTrapOptions,
          delayInitialFocus: false,
          // JSDOM has no layout; retain the real keyboard and focus behavior.
          tabbableOptions: { displayCheck: 'none' },
        }}
      />
    ),
  };
});
vi.mock('folds', async (original) => ({
  ...(await original<typeof import('folds')>()),
  PopOut: ({ children, content, anchor }: React.ComponentProps<typeof import('folds').PopOut>) => (
    <>
      {children}
      {anchor ? content : null}
    </>
  ),
  Overlay: ({ children }: { children: React.ReactNode }) => children,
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
  currentState: { getStateEvents: () => [], maySendEvent: () => true },
  on: vi.fn(),
  removeListener: vi.fn(),
} as unknown as Room;

describe('ThreadActionsMenu focus while saving', () => {
  let root: Root;
  let host: HTMLDivElement;
  let errors: unknown[];
  const captureError = (event: ErrorEvent) => {
    errors.push(event.error);
    event.preventDefault();
  };
  const renderMenu = () =>
    root.render(
      <ThreadActionsMenu
        room={room}
        rootId="$root"
        summaryText="Saved summary"
        anchor={{ x: 1, y: 1, width: 1, height: 1 }}
        onClose={() => undefined}
      />
    );
  const openDialog = (action: string) => {
    act(renderMenu);
    act(() => {
      host.querySelector<HTMLButtonElement>(`[data-thread-action="${action}"]`)!.click();
    });
  };
  const pressTab = (shiftKey = false) => {
    const event = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey,
      bubbles: true,
      cancelable: true,
    });
    document.activeElement!.dispatchEvent(event);
    expect(errors).toEqual([]);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(host.querySelector('[role="dialog"]'));
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    state.updatingTags = false;
    errors = [];
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    window.addEventListener('error', captureError);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    window.removeEventListener('error', captureError);
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('keeps the banner More menu open and its actions disabled while Resolve is pending', async () => {
    const { promise, resolve: finish } = deferred<void>();
    state.resolve.mockReturnValue(promise);
    act(() =>
      root.render(<ThreadContextBanner room={room} threadId="$root" onExitThread={vi.fn()} />)
    );
    fireEvent.click(host.querySelector('[aria-label="Thread options"]')!);
    const resolve = () => host.querySelector<HTMLButtonElement>('[data-thread-action="resolve"]');
    await waitFor(() => expect(resolve()).not.toBeNull());
    fireEvent.click(resolve()!);
    expect(state.resolve).toHaveBeenCalledOnce();
    try {
      expect(resolve()?.disabled).toBe(true);
      await act(async () => {
        fireEvent.keyDown(document, { key: 'Escape' });
      });
      expect(resolve()).not.toBeNull();
      await act(async () => {
        fireEvent.mouseDown(document.body);
      });
      expect(resolve()).not.toBeNull();
    } finally {
      await act(async () => finish());
    }
    expect(resolve()?.disabled).toBe(false);
    await act(async () => {
      fireEvent.keyDown(document, { key: 'Escape' });
    });
    expect(resolve()).toBeNull();
  });

  it.each(['editSummary', 'regenerate'] as const)(
    'keeps focus inside the %s dialog until its request finishes',
    async (action) => {
      let finish: () => void = () => undefined;
      const request = new Promise<void>((resolve) => {
        finish = resolve;
      });
      (action === 'editSummary' ? state.save : state.regenerate).mockReturnValue(request);
      openDialog(action);
      act(() => host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
      expect(
        host.querySelectorAll(
          'button:not(:disabled), textarea:not(:disabled), select:not(:disabled)'
        )
      ).toHaveLength(0);

      pressTab();
      pressTab(true);

      await act(async () => finish());
      expect(host.querySelectorAll('button:not(:disabled)').length).toBeGreaterThan(0);
    }
  );

  it('keeps focus inside the tag dialog while all mutation controls are disabled', () => {
    openDialog('tags');
    state.updatingTags = true;
    act(renderMenu);
    expect(host.querySelectorAll('button:not(:disabled)')).toHaveLength(0);

    pressTab();
    pressTab(true);

    state.updatingTags = false;
    act(renderMenu);
    expect(host.querySelectorAll('button:not(:disabled)').length).toBeGreaterThan(0);
  });

  it('moves focus to the first preset when Snooze swaps the menu for the picker', () => {
    openDialog('snooze');
    const presets = host.querySelectorAll('[role="menuitemradio"]');
    expect(presets.length).toBeGreaterThan(0);
    expect(document.activeElement).toBe(presets[0]);
  });
});
