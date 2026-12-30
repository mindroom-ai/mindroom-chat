// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { FocusTrap } from 'focus-trap-react';
import { createClient, Room } from 'matrix-js-sdk';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { RegisteredPlugin } from '../plugins/registry';
import type { ThreadDetailProps } from '../plugins/threadDetails';
import {
  effectiveIgnoredThreadsAtom,
  ignoredThreadsAccountAtom,
  pendingIgnoredThreadsAtom,
} from '../preferences/roamingIgnoredThreads';
import { threadIgnoreUndoAtom } from './ignore/threadIgnoreUndo';
import { ThreadActionsMenu } from './ThreadActionsMenu';

vi.mock('../triggers/useClientTriggers', () => import('../triggers/useRoomTriggers.test.shared'));
vi.mock('./fork/useStartThreadFork', () => ({ useStartThreadFork: () => () => undefined }));
vi.mock('../matrix/hooks/useRoomThreadMode', () => ({ useRoomThreadMode: () => undefined }));
vi.mock('../ui/styles/Motion.css', () => ({
  motion: { duration: { Normal: '0ms', Fast: '0ms' }, easing: { Standard: 'linear' } },
}));
vi.mock('./tags/useThreadTags', () => ({
  useThreadTags: () => ({ displayTags: [], availableTags: [], canEdit: false, isResolved: false }),
}));
vi.mock('./tags/useMutateThreadTags', () => ({ useMutateThreadTags: () => ({ updating: false }) }));
const pinning = vi.hoisted(() => ({ pinnedEventIds: [], canPin: false, updating: false }));
vi.mock('../event-store/threads/useThreadPinning', () => ({ useThreadPinning: () => pinning }));
vi.mock('./summary/threadSummaryActions', () => ({
  getThreadSummaryActionError: () => 'unavailable',
  requestThreadSummary: vi.fn(),
  saveThreadSummary: vi.fn(),
  SUMMARY_MAX_LENGTH: 300,
}));
vi.mock('../matrix/hooks/useMatrixClient', async () => {
  const { createClient } = await import('matrix-js-sdk');
  const mx = createClient({ baseUrl: 'https://example.org' });
  return { useMatrixClient: () => mx };
});
vi.mock('../matrix/hooks/useRoomMembers', () => ({ useRoomMembers: () => [] }));
vi.mock('folds', async (original) => ({
  ...(await original<typeof import('folds')>()),
  PopOut: ({ children, content, anchor }: React.ComponentProps<typeof import('folds').PopOut>) => (
    <>
      {children}
      {anchor ? content : null}
    </>
  ),
}));
// JSDOM lays nothing out, so every element counts as shown for the trap.
vi.mock('focus-trap-react', async (original) => {
  const { FocusTrap: RealTrap } = await original<{ FocusTrap: typeof FocusTrap }>();
  return {
    FocusTrap: ({ focusTrapOptions, ...props }: React.ComponentProps<typeof FocusTrap>) => (
      <RealTrap
        {...props}
        focusTrapOptions={{ ...focusTrapOptions, tabbableOptions: { displayCheck: 'none' } }}
      />
    ),
  };
});

const room = {
  roomId: '!room:test',
  getThread: () => undefined,
  findEventById: () => undefined,
} as unknown as Room;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  pinning.updating = false;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it.each([{ saving: false }, { saving: true }])(
  'owns Escape and returns focus only when the menu can close (saving: $saving)',
  async ({ saving }) => {
    pinning.updating = saving;
    const trigger = document.createElement('button');
    document.body.append(trigger);
    const onClose = vi.fn(() => trigger.focus());
    const windowKeydown = vi.fn();
    window.addEventListener('keydown', windowKeydown);
    try {
      act(() =>
        root.render(
          <ThreadActionsMenu
            room={room}
            rootId="$root"
            anchor={{ x: 0, y: 0, width: 0, height: 0 }}
            onClose={onClose}
            onOpenThread={() => undefined}
          />
        )
      );
      const item = host.querySelector<HTMLElement>('[data-thread-action="open"]')!;
      act(() => item.focus());
      expect(document.activeElement).toBe(item);

      await act(async () => {
        item.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        );
        await Promise.resolve();
      });

      expect(windowKeydown).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledTimes(saving ? 0 : 1);
      expect(document.activeElement).toBe(saving ? item : trigger);
    } finally {
      window.removeEventListener('keydown', windowKeydown);
      trigger.remove();
    }
  }
);

it('returns focus to the trigger when a thread detail calls onClose', async () => {
  const trigger = document.createElement('button');
  document.body.append(trigger);
  const onClose = vi.fn();
  function InteractiveDetail({ onClose: close }: ThreadDetailProps) {
    return (
      <button type="button" role="menuitem" onClick={close}>
        Open pull request
      </button>
    );
  }
  const plugin: RegisteredPlugin = {
    id: 'test',
    tag: 'test@1.0.0',
    displayName: 'Test',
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
    threadDetails: [{ Component: InteractiveDetail }],
  };
  function Harness() {
    const [open, setOpen] = useState(true);
    if (!open) return null;
    return (
      <ThreadActionsMenu
        room={room}
        rootId="$root"
        anchor={{ x: 0, y: 0, width: 0, height: 0 }}
        onClose={() => {
          onClose();
          setOpen(false);
          trigger.focus();
        }}
        plugins={[plugin]}
      />
    );
  }
  try {
    act(() => root.render(<Harness />));
    const button = host.querySelector<HTMLButtonElement>(
      '[data-thread-details] [role="menuitem"]'
    )!;
    act(() => button.focus());
    expect(document.activeElement).toBe(button);

    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger);
  } finally {
    trigger.remove();
  }
});

it('uses live account state to stop ignoring and releases menu focus before applying it', () => {
  const roomId = '!garden:test';
  const userId = '@gardener:test';
  const threadRootId = '$seedlings';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const garden = new Room(roomId, mx, userId, { timelineSupport: true });
  const store = createStore();
  store.set(ignoredThreadsAccountAtom, { userId, rooms: {} });
  store.set(pendingIgnoredThreadsAtom, { userId, deviceId: 'garden-bench', edits: {} });
  const trigger = document.createElement('button');
  document.body.append(trigger);
  try {
    const onClose = vi.fn(() => trigger.focus());
    act(() =>
      root.render(
        <Provider store={store}>
          <ThreadActionsMenu
            room={garden}
            rootId={threadRootId}
            anchor={{ x: 0, y: 0, width: 0, height: 0 }}
            onClose={onClose}
            onOpenThread={() => undefined}
          />
        </Provider>
      )
    );
    const item = host.querySelector<HTMLElement>('[data-thread-action="ignore"]')!;
    expect(item.textContent).toBe('Not for me');
    act(() => {
      store.set(ignoredThreadsAccountAtom, {
        userId,
        rooms: { [roomId]: { [threadRootId]: { ignored_at: 20, watermark_ts: 10 } } },
      });
    });
    expect(item.textContent).toBe('Stop ignoring');
    act(() => item.focus());
    expect(document.activeElement).toBe(item);
    act(() => item.click());
    expect(onClose).toHaveBeenCalledWith(false);
    expect(document.activeElement).toBe(trigger);
    expect(store.get(effectiveIgnoredThreadsAtom)[roomId]).toBeUndefined();
    expect(store.get(threadIgnoreUndoAtom)).toBeUndefined();
  } finally {
    trigger.remove();
  }
});
