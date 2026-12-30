// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { type MutableRefObject, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getDefaultStore, useAtomValue } from 'jotai';
import { ThreadEvent, type MatrixClient, type Room as MatrixRoom } from 'matrix-js-sdk';
import { BackgroundJobsBar } from '../background-jobs/BackgroundJobsBar';
import { callPanelRoomAtom } from '../calls/callStore';
import { clearCallWindowStore, getCallWindowSettingsAtom } from '../calls/window/callWindowState';
import { openTranscriptPanel, transcriptPanelAtom } from '../calls/transcription/transcriptPanel';
import { useTypeToCompose } from '../composer/typeToCompose';
import { appThreadDraftsAtom, composerReplyDraftAtom } from '../composer/roomInputDrafts';
import { conversationKey, conversationPanelsAtom } from '../navigation/conversationPanels';
import type { BackgroundJob } from '../matrix/protocol/backgroundJobsContract';
import { type WorkflowRunCard as WorkflowRunCardData } from '../matrix/protocol/workflowRunContent';
import { parseWorkflowRunGraph } from '../matrix/protocol/workflowFrame';
import { putSession } from '../matrix/session/sessions';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { phoneDrawerOpenAtom } from '../members/useMembersDrawer';
import { phoneSheetSlotAtom } from '../navigation/phoneNavDrawer';
import { subagentsPanelAtom } from '../navigation/subagentsPanel';
import {
  conversationBehindPanelAtom,
  conversationCoveredAtom,
  conversationHiddenAtom,
  conversationUnderThreadAtom,
} from '../navigation/conversationCover';
import {
  SecondThreadContext,
  type SecondThreadControl,
  THREAD_DRAG_TYPE,
} from '../navigation/secondThread';
import { markMainTimelineAsRead, markThreadAsRead } from '../notifications/readReceipts';
import { destinationVisitState } from '../routes/historyStack';
import { withRoomThreadExitTargetState } from '../routes/roomNavigateState';
import { secondThreadStorageKey } from '../preferences/accountStorageKeys';
import { settingsAtom } from '../preferences/settings';
import { ShortcutRoot } from '../shell/shortcuts/ShortcutRoot';
import { usesCommandKey } from '../shortcuts/shortcuts';
import { runShortcut, useShortcut } from '../shortcuts/useShortcut';
import { panelExit } from '../ui/panels/panelPresence.css';
import {
  destinationNoticeAtom,
  openJobPanel,
  pendingRoomDestinationAtom,
  useDestinationNavigator,
  useLocalRoomAction,
} from '../navigation/destinationContext';
import {
  roomSchedulesDialogAtom,
  roomTriggersDialogAtom,
} from '../navigation/roomDestinationDialogs';
import { useReportUnsavedAnswer } from '../navigation/unsavedMessageAnswers';
import { resolveDestination } from '../destinations/destinationRegistry';
import { DestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import { CheckedMessageLink } from '../rich-text/CheckedMessageLink';
import { OpenDestinationLinkContext } from '../rich-text/messageDestinationLinks';
import type { RoomViewProps } from './RoomView';
import { importBeforeTests } from '../../test/utils/importBeforeTests';
import { useAppThreadDraft } from './threadHandoff';
import { useRetainSecondThread } from './useSecondThread';

// The second thread (B) beside the one the room page shows (A): a side panel of the room, which
// the thread menu's Open in second column opens through the page's SecondThreadContext.

const { mx, room, state } = vi.hoisted(() => {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const members = [{ membership: 'join', userId: '@alice:example.org', name: 'Alice' }];
  const route: { origin?: Record<string, unknown> } = {};
  return {
    state: {
      ...route,
      members,
      pathname: '/home/!r',
      entryKey: undefined as string | undefined,
      action: 'POP',
      viewMode: 'threaded',
      config: {},
      thread: undefined as string | undefined,
      view: undefined as RoomViewProps | undefined,
      inView: undefined as React.ReactNode,
      inSecond: undefined as React.ReactNode,
      inMembers: undefined as React.ReactNode,
      roomJobs: [] as BackgroundJob[],
      readOnly: false,
      trackSideDraft: false,
      reportUnavailable: undefined as (() => void) | undefined,
      second: undefined as SecondThreadControl | undefined,
      focusComposer: vi.fn(),
      navigateRoomThread: vi.fn(),
      listeners,
      /** What a header canvas still loading answers for: its last context. */
      canvasContext: '',
    },
    mx: {
      getUserId: () => '@alice:example.org',
      getSafeUserId: () => '@alice:example.org',
      getHomeserverUrl: () => 'https://matrix.example.org',
      getAccountData: () => undefined,
      isInitialSyncComplete: () => true,
      getSyncState: () => 'SYNCING',
      on: () => undefined,
      off: () => undefined,
      removeListener: () => undefined,
    },
    room: {
      roomId: '!r',
      name: 'Room',
      getMyMembership: (): 'join' | 'leave' => 'join',
      isSpaceRoom: () => false,
      currentState: { getStateEvents: () => [] },
      getJoinedMembers: () => members,
      getMember: (userId: string) => members.find((member) => member.userId === userId),
      getThread: () => undefined,
      findEventById: (eventId: string) =>
        ['$a', '$b', '$c'].includes(eventId)
          ? {
              getId: () => eventId,
              threadRootId: eventId,
              isSending: () => false,
              getUnsigned: () => ({}),
            }
          : undefined,
      on: (name: string, handler: (...args: unknown[]) => void) => {
        listeners.set(name, (listeners.get(name) ?? new Set()).add(handler));
      },
      removeListener: (name: string, handler: (...args: unknown[]) => void) => {
        listeners.get(name)?.delete(handler);
      },
    },
  };
});

// The route names no event.
vi.mock('../navigation/useRoomRouteParams', () => ({
  useRoomRouteParams: () => ({}),
}));

vi.mock('react-router-dom', async (original) => ({
  ...(await original<typeof import('react-router-dom')>()),
  NavigationType: { Push: 'PUSH', Pop: 'POP' },
  useNavigationType: () => state.action,
  useLocation: () => ({
    key: state.entryKey ?? state.pathname,
    pathname: state.pathname.split('?')[0],
    search: state.thread ? `?threadId=${state.thread}` : (state.pathname.match(/\?.*$/)?.[0] ?? ''),
    state: state.origin,
  }),
  useParams: () => ({}),
  useSearchParams: () => [new URLSearchParams(state.thread ? { threadId: state.thread } : {})],
}));
function SecondThreadConsumer() {
  state.second = useContext(SecondThreadContext);
  return null;
}

function CompactCard({
  rootId,
  label,
  cardRoomId,
}: {
  rootId: string;
  label: string;
  cardRoomId?: string;
}) {
  return (
    <div data-compact-room-view>
      <div data-scroll-anchor={rootId} data-room-id={cardRoomId ?? room.roomId}>
        <button type="button" data-thread-root-id={rootId}>
          {label}
        </button>
      </div>
    </div>
  );
}
vi.mock('./RoomView', () => ({
  RoomView: (props: RoomViewProps) => {
    state.view = props;
    const composer = useRef<HTMLDivElement>(null);
    const behindPanel = useAtomValue(conversationBehindPanelAtom);
    useTypeToCompose(() => {
      if (!composer.current) return false;
      composer.current.focus();
      return true;
    }, !behindPanel);
    // The room view stub stands in for the header's shortcut registration, not for the arbiter.
    useShortcut('members', () => {
      if (behindPanel) return false;
      props.onPanelToggle?.('members');
      return true;
    });
    return (
      <div data-testid="room-view" data-route-thread={props.threadId}>
        <SecondThreadConsumer />
        <button type="button">Elsewhere</button>
        <button type="button" data-room-more-options="">
          Room options
        </button>
        {state.inView}
        {/* A's column: an inline edit of one of its messages above its composer. */}
        <div data-testid="thread-column">
          <div contentEditable role="textbox" tabIndex={0} data-editable-name="MessageEditor" />
          <div data-room-footer="true" data-footer-of="thread">
            {!state.readOnly && (
              <div
                ref={composer}
                contentEditable
                role="textbox"
                tabIndex={0}
                data-editable-name="RoomInput"
                data-testid="a-composer"
              />
            )}
          </div>
        </div>
      </div>
    );
  },
}));
vi.mock('./ThreadView', () => ({
  ThreadView: ({
    threadId,
    header,
    focusRef,
    autoFocus,
    loadingRoot,
    onThreadHistoryUnavailable,
  }: {
    threadId: string;
    header: React.ReactNode;
    focusRef: MutableRefObject<(() => void) | undefined>;
    autoFocus?: boolean;
    loadingRoot?: boolean;
    onThreadHistoryUnavailable?: () => void;
  }) => {
    state.reportUnavailable = onThreadHistoryUnavailable;
    // As ThreadView, it reads autoFocus as it mounts.
    const [focusOnMount] = useState(!!autoFocus);
    const composer = useRef<HTMLDivElement>(null);
    focusRef.current = () => {
      state.focusComposer();
      composer.current?.focus();
    };
    useEffect(() => {
      if (focusOnMount) composer.current?.focus();
    }, [focusOnMount]);
    return (
      <div data-thread-view={threadId} data-auto-focus={String(focusOnMount)}>
        {header}
        {state.inSecond}
        {state.trackSideDraft && !loadingRoot && <SideDraftProbe threadId={threadId} />}
        {!loadingRoot && (
          <div
            ref={composer}
            contentEditable
            role="textbox"
            tabIndex={0}
            data-editable-name="RoomInput"
            data-testid="b-composer"
          />
        )}
        <p data-testid="b-timeline" tabIndex={-1}>
          beta
        </p>
        <div role="menu" tabIndex={-1} data-testid="b-menu" />
        {/* A popover of B's, such as its thread options, rendered outside B's nodes. */}
        {createPortal(<button type="button">Portal option</button>, document.body)}
      </div>
    );
  },
}));
vi.mock('../threads/ThreadContextBanner', () => ({
  ThreadContextBanner: ({
    onClose,
    onExpand,
    onSwap,
  }: {
    onClose?: () => void;
    onExpand?: () => void;
    onSwap?: () => void;
  }) => (
    <>
      <button type="button" onClick={onClose}>
        Close thread
      </button>
      {onSwap && (
        <button type="button" onClick={onSwap}>
          Swap sides
        </button>
      )}
      {onExpand && (
        <button type="button" onClick={onExpand}>
          Expand
        </button>
      )}
    </>
  ),
}));
vi.mock('../timeline/RoomMessageAnnouncer', () => ({
  RoomMessageAnnouncer: ({ threadId }: { threadId?: string }) => (
    <div data-announcer={threadId ?? 'room'} />
  ),
}));
vi.mock('../threads/fork/ThreadForkDivider', () => ({ useThreadTitle: () => 'Paper notes' }));
vi.mock('../members/MembersDrawer', () => ({
  MembersDrawer: ({ onClose }: { onClose: () => void }) => (
    <aside>
      <button type="button" onClick={onClose}>
        Close Members
      </button>
      {state.inMembers}
    </aside>
  ),
}));
vi.mock('../computer/ComputerPanel', () => ({ ComputerPanel: () => null }));
vi.mock('../canvas/RoomCanvasPanel', () => ({ RoomCanvasPanel: () => null }));
vi.mock('../calls/CallPanel', () => ({ CallPanel: () => null }));
vi.mock('../calls/transcription/LiveTranscriptPanel', () => ({ LiveTranscriptPanel: () => null }));
vi.mock('../subagents/SubagentsPanelPart', () => ({ SubagentsPanelPart: () => null }));
vi.mock('../subagents/workflow/WorkflowPanelPart', () => ({
  WorkflowPanelPart: ({ run, threadId }: { run: string; threadId?: string | null }) => (
    <div data-testid="workflow-panel" data-run={run} data-thread={threadId} />
  ),
}));
vi.mock('../canvas/canvasIndex', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../canvas/canvasIndex')>()),
  useConversationCanvases: () => [],
  useComputerShown: () => false,
  useOpenCanvasById: (_client: unknown, _room: unknown, context: string) => {
    state.canvasContext = context;
    return () => undefined;
  },
}));
vi.mock('../matrix/hooks/useRoom', async (original) => ({
  ...(await original<typeof import('../matrix/hooks/useRoom')>()),
  useRoom: () => (state.pathname === '/home/!other' ? otherRoom : room),
}));
const otherRoom = { ...room, roomId: '!other' };
const makeClient = () => ({
  ...mx,
  getRoom: (id: string) => [room, otherRoom].find((candidate) => candidate.roomId === id),
});
let activeClient = makeClient();
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => activeClient,
  useOptionalMatrixClient: () => activeClient,
}));
vi.mock('../matrix/hooks/useRoomCreators', () => ({ useRoomCreators: () => new Set<string>() }));
vi.mock('../event-store/threads/useThreadPinning', () => ({ usePinnedEventIds: () => [] }));
vi.mock('../matrix/hooks/useRoomMembers', () => ({ useRoomMembers: () => state.members }));
vi.mock('../matrix/hooks/useRoomBackgroundJobs', () => ({
  useRoomBackgroundJobs: () => ({
    jobs: state.roomJobs,
    total: state.roomJobs.length,
    passiveTotal: 0,
    activeTotal: state.roomJobs.length,
  }),
}));
vi.mock('../matrix/hooks/usePowerLevels', async (original) => ({
  ...(await original<typeof import('../matrix/hooks/usePowerLevels')>()),
  PowerLevelsContextProvider: ({ children }: { children: React.ReactNode }) => children,
  usePowerLevels: () => ({}),
}));
vi.mock('../config/useClientConfig', () => ({
  useClientConfig: () => state.config,
  useOptionalClientConfig: () => state.config,
}));
vi.mock('../computer/useAgentServers', () => ({
  useOpenIdBindingState: () => 'unbound',
  useRoomAgentServers: () => [],
  useBindsOpenIdTokens: () => false,
}));
vi.mock('../navigation/useRoomViewMode', () => ({
  useRoomViewMode: () => ({ viewMode: state.viewMode, setViewMode: () => undefined }),
}));
vi.mock('../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({
    navigateRoom: () => undefined,
    navigateRoomThread: state.navigateRoomThread,
  }),
}));
vi.mock('../plugins/pluginEntries', () => ({
  pluginEntries: [
    {
      id: 'test-board',
      version: '1.0.0',
      plugin: {
        sidePanels: [
          {
            id: 'threads',
            label: 'Board',
            remember: true,
            Component: () => (
              <>
                <CompactCard rootId="$c" label="Board thread" />
                <CompactCard rootId="$b" label="Other room thread" cardRoomId="!other" />
              </>
            ),
          },
        ],
      },
    },
  ],
}));
vi.mock('../shell/shortcuts/ShortcutHelpDialog', () => ({ ShortcutHelpDialog: () => null }));
vi.mock('../shell/shortcuts/ShortcutHints', () => ({
  ShortcutHints: () => null,
  useShortcutHintHold: () => false,
}));
vi.mock('../composer/voiceHoldShortcut', () => ({ useVoiceHoldShortcut: () => undefined }));
vi.mock('../notifications/readReceipts', async (original) => ({
  ...(await original<typeof import('../notifications/readReceipts')>()),
  markMainTimelineAsRead: vi.fn(),
  markThreadAsRead: vi.fn(),
}));

importBeforeTests(() => import('./Room'));

const storageKey = secondThreadStorageKey('@alice:example.org');
const storedPick = (rootId: string, roomId = room.roomId) => ({ roomId, rootId });
const panel = () => screen.queryByTestId('second-thread-panel');

function UnsavedEdit() {
  useReportUnsavedAnswer(true);
  return <textarea aria-label="Unsaved inline edit" defaultValue="Do not discard" />;
}

function SideDraftProbe({ threadId }: { threadId: string }) {
  const draft = useAppThreadDraft(
    activeClient as unknown as MatrixClient,
    room as unknown as MatrixRoom,
    threadId,
    true
  );
  const reply = composerReplyDraftAtom(room.roomId, draft?.view ?? '');
  const value = useAtomValue(reply);
  return (
    <button
      type="button"
      data-reading-place={JSON.stringify(draft?.reading?.place)}
      onClick={() => {
        if (draft?.reading) draft.reading.place = { eventId: '$earlier', offset: -12 };
        getDefaultStore().set(reply, {
          userId: mx.getUserId(),
          eventId: '$reply',
          body: 'Unsent side reply',
        });
      }}
    >
      {value?.body ?? 'Stage side reply'}
    </button>
  );
}

const setMembersPreferences = (open: boolean) => {
  const store = getDefaultStore();
  store.set(settingsAtom, {
    ...store.get(settingsAtom),
    isPeopleDrawer: open,
    membersBesideNarrowRoom: open,
  });
};

function PanelDestinationLink({ panel }: { panel: string }) {
  const { openHref } = useDestinationNavigator();
  return (
    <OpenDestinationLinkContext value={{ open: openHref }}>
      <CheckedMessageLink href={`mindroom://ui/room/panel/${panel}`}>
        Open side panel
      </CheckedMessageLink>
    </OpenDestinationLinkContext>
  );
}

let rerenderRoom: (() => Promise<void>) | undefined;
let size = ScreenSize.Desktop;
const renderRoom = async (thread?: string, screenSize: ScreenSize = ScreenSize.Desktop) => {
  state.thread = thread;
  size = screenSize;
  const { Room } = await import('./Room');
  const ui = () => (
    <ScreenSizeProvider value={size}>
      <DestinationTestProvider>
        <Room />
      </DestinationTestProvider>
    </ScreenSizeProvider>
  );
  const { rerender } = await act(async () => render(ui()));
  rerenderRoom = () => act(async () => rerender(ui()));
};
const openBeside = (rootId: string) => act(async () => state.second?.open('!r', rootId));
const liveViews = () => document.querySelectorAll('[data-thread-view]').length;
const announcers = () =>
  [...document.querySelectorAll('[data-announcer]')].map((node) =>
    node.getAttribute('data-announcer')
  );

const mockPanelExitAnimation = (shell: HTMLElement) => {
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
    const style = computed(element, pseudo);
    if (element === shell && element.getAttribute('data-panel-motion') === 'exit') {
      Object.defineProperty(style, 'animationName', { value: panelExit });
    }
    return style;
  });
};

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  // The app window is on desktop even when a test gives the room row less space.
  vi.spyOn(document.body, 'clientWidth', 'get').mockReturnValue(1440);
  localStorage.clear();
  setMembersPreferences(false);
  activeClient = makeClient();
  state.origin = undefined;
  state.pathname = '/home/!r';
  state.entryKey = undefined;
  state.action = 'POP';
  state.viewMode = 'threaded';
  state.second = undefined;
  state.readOnly = false;
  state.focusComposer.mockClear();
  state.navigateRoomThread.mockClear();
});
afterEach(() => {
  cleanup();
  const store = getDefaultStore();
  store.set(callPanelRoomAtom, undefined);
  store.set(subagentsPanelAtom, undefined);
  store.set(pendingRoomDestinationAtom, undefined);
  store.set(destinationNoticeAtom, undefined);
  store.set(roomTriggersDialogAtom, undefined);
  store.set(roomSchedulesDialogAtom, undefined);
  store.set(transcriptPanelAtom, undefined);
  store.set(conversationPanelsAtom, {});
  store.set(phoneDrawerOpenAtom, {});
  store.set(phoneSheetSlotAtom, null);
  store.set(conversationBehindPanelAtom, false);
  store.set(conversationUnderThreadAtom, false);
  store.set(conversationCoveredAtom, false);
  state.inView = undefined;
  state.inSecond = undefined;
  state.inMembers = undefined;
  state.roomJobs = [];
  if (state.trackSideDraft) {
    for (const draft of store.get(appThreadDraftsAtom).values()) {
      if (Object.is(draft.client, activeClient)) draft.dispose();
    }
    state.trackSideDraft = false;
  }
  clearCallWindowStore('@alice:example.org');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the second thread beside the open one', () => {
  it.each(['/threads/', '/!workshop:example.org/threads/?needsYouOutside=1'])(
    'carries a room pick into %s and does not restore it after closing there',
    async (overview) => {
      const { Room } = await import('./Room');
      const { SecondThreadOverviewHost } = await import('./SecondThreadOverviewHost');
      state.thread = '$a';
      const ui = () => (
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          {state.pathname === overview ? (
            <SecondThreadOverviewHost>All Threads</SecondThreadOverviewHost>
          ) : (
            <Room />
          )}
        </ScreenSizeProvider>
      );
      const { rerender } = await act(async () => render(ui()));
      await openBeside('$b');
      expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();

      state.pathname = overview;
      state.thread = undefined;
      await act(async () => rerender(ui()));
      expect(screen.getByText('All Threads')).toBeTruthy();
      expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
      await act(async () => screen.getByRole('button', { name: 'Close thread' }).click());

      state.pathname = '/home/!r';
      state.thread = '$a';
      await act(async () => rerender(ui()));
      expect(panel()).toBeNull();
    }
  );

  it('Open in second column shows the thread in a second column', async () => {
    setMembersPreferences(true);
    await renderRoom('$a');
    await openBeside('$b');
    const view = panel()?.querySelector('[data-thread-view]');
    expect(view?.getAttribute('data-thread-view')).toBe('$b');
    expect(screen.getByTestId('room-view').getAttribute('data-route-thread')).toBe('$a');
    expect(JSON.parse(localStorage.getItem(storageKey) ?? '{}')).toEqual(storedPick('$b'));
    expect(getDefaultStore().get(settingsAtom)).toMatchObject({
      isPeopleDrawer: true,
      membersBesideNarrowRoom: true,
    });
  });

  it.each([
    ['closes the timeline’s remembered panel when keeping a thread beside it', false],
    ['leaves the timeline’s remembered panel alone when keeping from an overview', true],
  ] as const)('%s', async (_, overview) => {
    const userId = mx.getUserId();
    putSession({
      baseUrl: 'https://example.org',
      userId,
      deviceId: 'ROOMTEST',
      accessToken: 'room-test',
    });
    const remembered = `mindroom.plugin:${encodeURIComponent(userId)}/:side-panel/conversations`;
    const timeline = conversationKey(room.roomId);
    const outgoing = conversationKey(room.roomId, '$a');
    const choice = { id: 'test-board/threads' };
    const overviewPath = '/!workshop:example.org/threads/?needsYouOutside=1';
    await renderRoom();
    await act(async () => state.view?.onPanelToggle?.('test-board/threads'));
    expect(state.view?.shownPanel).toBe('test-board/threads');
    const timelinePanel = () => getDefaultStore().get(conversationPanelsAtom)[timeline];
    const originalPanel = timelinePanel();
    expect(originalPanel).toMatchObject({ kind: 'plugin', id: 'test-board/threads' });
    expect(JSON.parse(localStorage.getItem(remembered) ?? '[]')).toEqual([[timeline, choice]]);

    if (overview)
      state.origin = withRoomThreadExitTargetState(undefined, {
        roomId: room.roomId,
        threadId: '$a',
        exitPath: overviewPath,
        returnToOrigin: true,
      });
    state.entryKey = 'thread-entry';
    state.thread = '$a';
    await rerenderRoom?.();
    expect(state.view?.shownPanel).toBeUndefined();
    await act(async () => state.view?.onPanelToggle?.('test-board/threads'));
    expect(state.view?.shownPanel).toBe('test-board/threads');
    const outgoingPanel = getDefaultStore().get(conversationPanelsAtom)[outgoing];
    const exit = vi.fn(() => {
      state.thread = undefined;
      state.entryKey = 'exit-entry';
      if (overview) state.pathname = overviewPath;
    });
    await act(async () =>
      state.view?.onKeepThread?.(exit, overview ? {} : { roomId: room.roomId })
    );
    expect(exit).toHaveBeenCalledOnce();
    expect(localStorage.getItem(storageKey)).toBe(JSON.stringify(storedPick('$a')));
    if (!overview) await rerenderRoom?.();
    expect(JSON.parse(localStorage.getItem(remembered) ?? '[]')).toEqual(
      overview
        ? [
            [outgoing, choice],
            [timeline, choice],
          ]
        : [[outgoing, choice]]
    );
    expect(getDefaultStore().get(conversationPanelsAtom)[outgoing]).toBe(outgoingPanel);
    if (overview) {
      expect(timelinePanel()).toBe(originalPanel);
    } else {
      expect(panel()?.querySelector('[data-thread-view="$a"]')).toBeTruthy();
      expect(state.view?.shownPanel).toBe('thread');
      expect(timelinePanel()).toBeNull();
    }

    cleanup();
    state.origin = undefined;
    state.pathname = '/home/!r';
    await renderRoom('$a');
    expect(state.view?.shownPanel).toBe('test-board/threads');
  });

  it('replaces room-wide Sub-agents with the kept thread when returning to its room', async () => {
    state.entryKey = 'thread-entry';
    await renderRoom('$a');
    await act(async () => state.view?.onPanelToggle?.('subagents'));
    expect(state.view?.shownPanel).toBe('subagents');

    await act(async () =>
      state.view?.onKeepThread?.(
        () => {
          state.thread = undefined;
          state.entryKey = 'timeline-entry';
        },
        { roomId: room.roomId }
      )
    );
    await rerenderRoom?.();

    expect(state.view?.threadId).toBeUndefined();
    expect(state.view?.shownPanel).toBe('thread');
    expect(panel()?.querySelector('[data-thread-view="$a"]')).toBeTruthy();
    expect(getDefaultStore().get(subagentsPanelAtom)).toBeUndefined();
  });

  it('closes the source thread’s panel, not the timeline’s, when keeping a shared-link thread', async () => {
    const userId = mx.getUserId();
    putSession({
      baseUrl: 'https://example.org',
      userId,
      deviceId: 'ROOMTEST',
      accessToken: 'room-test',
    });
    const remembered = `mindroom.plugin:${encodeURIComponent(userId)}/:side-panel/conversations`;
    const timeline = conversationKey(room.roomId);
    const source = conversationKey(room.roomId, '$a');
    const records = () => getDefaultStore().get(conversationPanelsAtom);
    await renderRoom();
    await act(async () => state.view?.onPanelToggle?.('test-board/threads'));
    const timelinePanel = records()[timeline];
    state.thread = '$a';
    await rerenderRoom?.();
    await act(async () => state.view?.onPanelToggle?.('test-board/threads'));
    expect(state.view?.shownPanel).toBe('test-board/threads');

    state.thread = '$b';
    state.entryKey = 'linked-entry';
    state.origin = destinationVisitState('room', 'return');
    await rerenderRoom?.();
    const back = () => {
      state.thread = '$a';
      state.entryKey = 'source-entry';
      state.origin = undefined;
    };
    await act(async () =>
      state.view?.onKeepThread?.(back, { roomId: room.roomId, threadId: '$a' })
    );
    await rerenderRoom?.();

    expect(state.view?.threadId).toBe('$a');
    expect(state.view?.shownPanel).toBe('thread');
    expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
    expect(records()[source]).toBeNull();
    expect(records()[timeline]).toBe(timelinePanel);
    expect(JSON.parse(localStorage.getItem(remembered) ?? '[]')).toEqual([
      [timeline, { id: 'test-board/threads' }],
    ]);
  });

  it('clears only the incoming cross-room conversation panel on Keep', async () => {
    const elsewhere = conversationKey(otherRoom.roomId, '$a');
    const unrelated = conversationKey(otherRoom.roomId, '$c');
    const theirs = { kind: 'plugin', id: 'test-board/threads' } as const;
    getDefaultStore().set(conversationPanelsAtom, { [elsewhere]: theirs, [unrelated]: theirs });
    await renderRoom();
    state.thread = '$b';
    await rerenderRoom?.();
    const exit = vi.fn();
    await act(async () =>
      state.view?.onKeepThread?.(exit, { roomId: otherRoom.roomId, threadId: '$a' })
    );
    expect(exit).toHaveBeenCalledOnce();
    expect(getDefaultStore().get(conversationPanelsAtom)[elsewhere]).toBe(theirs);
    state.pathname = '/home/!other';
    state.thread = '$a';
    await rerenderRoom?.();
    expect(getDefaultStore().get(conversationPanelsAtom)[elsewhere]).toBeNull();
    expect(getDefaultStore().get(conversationPanelsAtom)[unrelated]).toBe(theirs);
    expect(localStorage.getItem(storageKey)).toBe(JSON.stringify(storedPick('$b')));
  });

  it.each(['$a', '$c'])(
    'only replaces Sub-agents at the intended cross-room return (%s)',
    async (returnThread) => {
      const store = getDefaultStore();
      state.pathname = '/home/!other';
      state.entryKey = 'return-entry';
      await renderRoom('$a');
      await act(async () => state.view?.onPanelToggle?.('subagents'));
      expect(state.view?.shownPanel).toBe('subagents');

      state.pathname = '/home/!r';
      state.entryKey = 'linked-entry';
      state.thread = '$b';
      state.origin = destinationVisitState('room', 'return');
      await rerenderRoom?.();
      expect(state.view?.shownPanel).toBeUndefined();

      const back = vi.fn();
      await act(async () =>
        state.view?.onKeepThread?.(back, { roomId: otherRoom.roomId, threadId: '$a' })
      );
      expect(back).toHaveBeenCalledOnce();
      expect(store.get(subagentsPanelAtom)?.roomId).toBe(otherRoom.roomId);
      state.pathname = '/home/!other';
      state.entryKey = 'return-entry';
      state.thread = returnThread;
      state.origin = undefined;
      await rerenderRoom?.();

      expect(state.view?.threadId).toBe(returnThread);
      if (returnThread === '$a') {
        expect(state.view?.shownPanel).toBe('thread');
        expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
        expect(store.get(subagentsPanelAtom)).toBeUndefined();
      } else {
        state.entryKey = 'later-entry';
        state.thread = '$a';
        await rerenderRoom?.();
        expect(state.view?.shownPanel).toBe('subagents');
        expect(store.get(subagentsPanelAtom)?.roomId).toBe(otherRoom.roomId);
      }
    }
  );

  it('closes the incoming thread’s remembered panel when swapping the two columns', async () => {
    putSession({
      baseUrl: 'https://example.org',
      userId: mx.getUserId(),
      deviceId: 'ROOMTEST',
      accessToken: 'room-test',
    });
    const remembered = `mindroom.plugin:${encodeURIComponent(mx.getUserId())}/:side-panel/conversations`;
    await renderRoom('$c');
    await act(async () => state.view?.onPanelToggle?.('test-board/threads'));
    expect(state.view?.shownPanel).toBe('test-board/threads');
    expect(localStorage.getItem(remembered)).not.toBeNull();
    state.thread = '$a';
    await rerenderRoom?.();
    await openBeside('$c');
    expect(panel()?.querySelector('[data-thread-view="$c"]')).toBeTruthy();

    expect(state.view?.onSwapThreads).toBeTypeOf('function');
    await act(async () => state.view?.onSwapThreads?.());
    expect(state.navigateRoomThread).toHaveBeenCalledWith(
      room.roomId,
      '$c',
      undefined,
      expect.anything()
    );
    state.thread = '$c';
    state.entryKey = 'swap-entry';
    await rerenderRoom?.();
    expect(panel()?.querySelector('[data-thread-view="$a"]')).toBeTruthy();
    expect(state.view?.shownPanel).toBe('thread');
    expect(localStorage.getItem(remembered)).toBeNull();
  });

  it.each(['in memory', 'on disk'])(
    'restores a returning conversation panel ahead of the pin (%s)',
    async (remembered) => {
      putSession({
        baseUrl: 'https://example.org',
        userId: mx.getUserId(),
        deviceId: 'ROOMTEST',
        accessToken: 'room-test',
      });
      await renderRoom('$c');
      await act(async () => state.view?.onPanelToggle?.('test-board/threads'));
      expect(state.view?.shownPanel).toBe('test-board/threads');
      state.thread = '$a';
      await rerenderRoom?.();
      await openBeside('$b');
      expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
      if (remembered === 'on disk') {
        await act(async () => getDefaultStore().set(conversationPanelsAtom, {}));
      }

      state.thread = '$c';
      await rerenderRoom?.();
      expect(state.view?.shownPanel).toBe('test-board/threads');
      expect(panel()).toBeNull();
      state.thread = '$a';
      await rerenderRoom?.();
      expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
    }
  );

  it('shows the cross-room pick over default Members without widening room-card actions', async () => {
    setMembersPreferences(true);
    localStorage.setItem(storageKey, JSON.stringify(storedPick('$b', otherRoom.roomId)));
    await renderRoom('$a');
    expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
    expect(state.view?.shownPanel).toBe('thread');
    expect(state.second?.offers(otherRoom.roomId, '$c')).toBe(false);
    await openBeside('$c');
    expect(panel()?.querySelector('[data-thread-view="$c"]')).toBeTruthy();
    await act(async () => screen.getByRole('button', { name: 'Close thread' }).click());
    expect(state.view?.shownPanel).toBe('members');
    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  it('dismisses linked Members without saving an opening', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
    state.inView = <PanelDestinationLink panel="members" />;
    await renderRoom();
    expect(state.view?.shownPanel).toBeUndefined();

    fireEvent.click(screen.getByRole('link', { name: 'Open side panel' }));
    expect(state.view?.shownPanel).toBe('members');
    expect(getDefaultStore().get(settingsAtom)).toMatchObject({
      isPeopleDrawer: false,
      membersBesideNarrowRoom: false,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close Members' }));
    expect(state.view?.shownPanel).toBeUndefined();

    state.pathname = '/home/!r/$event';
    await rerenderRoom?.();
    state.pathname = '/home/!r';
    await rerenderRoom?.();
    expect(state.view?.shownPanel).toBeUndefined();
    expect(getDefaultStore().get(settingsAtom)).toMatchObject({
      isPeopleDrawer: false,
      membersBesideNarrowRoom: false,
    });
  });

  it.each([
    { width: 1200, overview: false, visible: 'second-thread-panel' },
    { width: 680, overview: true, visible: 'second-thread-recovery' },
  ])('linked Members covers the saved second thread at width $width', async (test) => {
    const { width, overview, visible } = test;
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
    const key = storageKey;
    const saved = JSON.stringify(storedPick('$b', overview ? otherRoom.roomId : room.roomId));
    if (overview) {
      setMembersPreferences(true);
      state.origin = withRoomThreadExitTargetState(undefined, {
        roomId: '!r',
        threadId: '$a',
        exitPath: '/threads/',
        returnToOrigin: true,
      });
    }
    localStorage.setItem(key, saved);
    state.inView = <PanelDestinationLink panel="members" />;
    await renderRoom('$a');
    expect(screen.getByTestId(visible)).toBeTruthy();

    fireEvent.click(screen.getByRole('link', { name: 'Open side panel' }));
    expect(state.view?.shownPanel).toBe('members');
    expect(screen.queryByTestId(visible)).toBeNull();
    expect(localStorage.getItem(key)).toBe(saved);

    fireEvent.click(screen.getByRole('button', { name: 'Close Members' }));
    expect(state.view?.shownPanel).toBe('thread');
    expect(screen.getByTestId(visible)).toBeTruthy();
    expect(localStorage.getItem(key)).toBe(saved);
  });

  it('opens linked Members on a phone before the responsive render catches up', async () => {
    state.inView = <PanelDestinationLink panel="members" />;
    await renderRoom();
    const store = getDefaultStore();
    store.set(phoneSheetSlotAtom, document.body);

    // The viewport has resized, but this click still sees the desktop Room render.
    vi.spyOn(document.body, 'clientWidth', 'get').mockReturnValue(390);
    fireEvent.click(screen.getByRole('link', { name: 'Open side panel' }));
    size = ScreenSize.Mobile;
    await rerenderRoom?.();

    expect(screen.getByRole('dialog', { name: 'Members' })).toBeTruthy();
    expect(store.get(settingsAtom)).toMatchObject({
      isPeopleDrawer: false,
      membersBesideNarrowRoom: false,
    });
  });

  it.each(['local', 'link'] as const)(
    'does not restore wide linked Members after closing the overlay opened via %s',
    async (source) => {
      setMembersPreferences(true);
      state.inView = <PanelDestinationLink panel="members" />;
      const store = getDefaultStore();
      const width = vi.spyOn(document.body, 'clientWidth', 'get');
      await renderRoom('$a');
      await openBeside('$b');
      fireEvent.click(screen.getByRole('link', { name: 'Open side panel' }));
      expect(state.view?.shownPanel).toBe('members');
      expect(panel()).toBeNull();

      await act(async () => store.set(phoneSheetSlotAtom, document.body));
      width.mockReturnValue(390);
      size = ScreenSize.Mobile;
      await rerenderRoom?.();
      expect(state.view?.shownPanel).toBeUndefined();
      if (source === 'link') fireEvent.click(screen.getByRole('link', { name: 'Open side panel' }));
      else await act(async () => state.view?.onPanelToggle?.('members'));
      expect(screen.getByRole('dialog', { name: 'Members' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Close Members' }));
      expect(state.view?.shownPanel).toBeUndefined();

      width.mockReturnValue(1440);
      size = ScreenSize.Desktop;
      await rerenderRoom?.();
      expect(state.view?.shownPanel).toBe('thread');
      expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
      expect(store.get(settingsAtom)).toMatchObject({
        isPeopleDrawer: true,
        membersBesideNarrowRoom: true,
      });
    }
  );

  it('opens a new second thread over linked Members without closing saved Members', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200);
    setMembersPreferences(true);
    state.origin = withRoomThreadExitTargetState(undefined, {
      roomId: '!r',
      threadId: '$a',
      exitPath: '/threads/',
      returnToOrigin: true,
    });
    state.inView = <PanelDestinationLink panel="members" />;
    await renderRoom('$a');
    await openBeside('$b');
    expect(state.view?.shownPanel).toBe('thread');
    fireEvent.click(screen.getByRole('link', { name: 'Open side panel' }));
    expect(state.view?.shownPanel).toBe('members');

    await openBeside('$c');
    expect(panel()?.querySelector('[data-thread-view="$c"]')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close thread' }));
    expect(state.view?.shownPanel).toBe('members');
    expect(getDefaultStore().get(settingsAtom)).toMatchObject({
      isPeopleDrawer: true,
      membersBesideNarrowRoom: true,
    });
  });

  it('leaves saved Members unchanged when a linked panel takes its place', async () => {
    setMembersPreferences(true);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
    state.inView = <PanelDestinationLink panel="plugin/test-board/threads" />;
    await renderRoom();
    expect(state.view?.shownPanel).toBe('members');

    fireEvent.click(screen.getByRole('link', { name: 'Open side panel' }));
    expect(state.view?.shownPanel).toBe('test-board/threads');
    expect(getDefaultStore().get(settingsAtom)).toMatchObject({
      isPeopleDrawer: true,
      membersBesideNarrowRoom: true,
    });
    await act(async () => state.view?.onPanelToggle?.('test-board/threads'));
    expect(state.view?.shownPanel).toBeUndefined();
    expect(getDefaultStore().get(settingsAtom)).toMatchObject({
      isPeopleDrawer: true,
      membersBesideNarrowRoom: true,
    });

    state.pathname = '/home/!r/$event';
    await rerenderRoom?.();
    state.pathname = '/home/!r';
    await rerenderRoom?.();
    expect(state.view?.shownPanel).toBe('members');
    expect(getDefaultStore().get(settingsAtom)).toMatchObject({
      isPeopleDrawer: true,
      membersBesideNarrowRoom: true,
    });
  });

  it('saves explicit Members header choices even beside a narrow room', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);
    await renderRoom();
    await act(async () => state.view?.onPanelToggle?.('members'));
    expect(getDefaultStore().get(settingsAtom)).toMatchObject({
      isPeopleDrawer: true,
      membersBesideNarrowRoom: true,
    });
    await act(async () => state.view?.onPanelToggle?.('members'));
    expect(getDefaultStore().get(settingsAtom)).toMatchObject({
      isPeopleDrawer: false,
      membersBesideNarrowRoom: false,
    });
  });

  it.each(['Close thread', 'Expand'])(
    'restores Members after overview Keep and %s',
    async (action) => {
      setMembersPreferences(true);
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200);
      const { Room } = await import('./Room');
      const { SecondThreadOverviewHost } = await import('./SecondThreadOverviewHost');
      const showThread = () => {
        state.pathname = '/home/!r';
        state.thread = '$a';
      };
      showThread();
      state.origin = withRoomThreadExitTargetState(undefined, {
        roomId: room.roomId,
        threadId: '$a',
        exitPath: '/threads/',
        returnToOrigin: true,
      });
      const ui = () => (
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          {state.pathname === '/threads/' ? (
            <SecondThreadOverviewHost>All Threads</SecondThreadOverviewHost>
          ) : (
            <Room />
          )}
        </ScreenSizeProvider>
      );
      const { rerender } = await act(async () => render(ui()));
      expect(screen.getByTestId('resizable-members-panel')).toBeTruthy();

      await act(async () => {
        state.view?.onKeepThread?.(() => {
          state.pathname = '/threads/';
          state.thread = undefined;
        }, {});
        rerender(ui());
      });
      expect(screen.getByText('All Threads')).toBeTruthy();
      expect(panel()?.querySelector('[data-thread-view="$a"]')).toBeTruthy();
      const membersPreferences = { isPeopleDrawer: true, membersBesideNarrowRoom: true };
      expect(getDefaultStore().get(settingsAtom)).toMatchObject(membersPreferences);

      if (action === 'Expand') state.navigateRoomThread.mockImplementationOnce(showThread);
      await act(async () => screen.getByRole('button', { name: action }).click());
      if (action === 'Expand') {
        expect(state.navigateRoomThread).toHaveBeenCalledExactlyOnceWith(
          room.roomId,
          '$a',
          undefined,
          { returnToOrigin: true }
        );
      } else {
        expect(panel()).toBeNull();
        showThread();
      }
      await act(async () => rerender(ui()));
      expect(screen.getByTestId('resizable-members-panel')).toBeTruthy();
      expect(panel()).toBeNull();
      expect(getDefaultStore().get(settingsAtom)).toMatchObject(membersPreferences);
    }
  );

  it('does not change the kept selection when Swap finds its room has left', async () => {
    state.origin = withRoomThreadExitTargetState(undefined, {
      roomId: room.roomId,
      threadId: '$a',
      exitPath: '/threads/',
      returnToOrigin: true,
    });
    const key = storageKey;
    const selection = storedPick('$b', otherRoom.roomId);
    localStorage.setItem(key, JSON.stringify(selection));
    await renderRoom('$a');
    expect(state.view?.onSwapThreads).toBeTypeOf('function');
    vi.spyOn(otherRoom, 'getMyMembership').mockReturnValue('leave');
    await act(async () => state.view?.onSwapThreads?.());
    expect(state.navigateRoomThread).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(key) ?? '{}')).toEqual(selection);
  });

  it('offers neither the open thread nor the second one', async () => {
    await renderRoom('$a');
    await openBeside('$b');
    expect(state.second?.offers('!r', '$a')).toBe(false);
    expect(state.second?.offers('!r', '$b')).toBe(false);
    expect(state.second?.offers('!r', '$c')).toBe(true);
  });

  describe('Mod+Enter', () => {
    const toggleBoard = () => act(async () => state.view?.onPanelToggle?.('test-board/threads'));
    const focusCard = (label: string) => {
      const card = screen.getByText(label);
      card.focus();
      return card;
    };
    const pressModEnter = (card: HTMLElement) => {
      expect(document.activeElement).toBe(card);
      const apple = usesCommandKey();
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
        ctrlKey: !apple,
        metaKey: apple,
      });
      fireEvent(card, event);
      return event.defaultPrevented;
    };

    beforeEach(() => {
      state.inView = <CompactCard rootId="$b" label="Conversation thread" />;
      render(<ShortcutRoot />);
    });

    it.each([false, true])(
      'opens a focused conversation card and cancels Enter (side panel shown: %s)',
      async (boardShown) => {
        await renderRoom('$a');
        if (boardShown) await toggleBoard();
        expect(pressModEnter(focusCard('Conversation thread'))).toBe(true);
        expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
        expect(screen.getByTestId('room-view').getAttribute('data-route-thread')).toBe('$a');
      }
    );

    it('leaves Mod+Enter alone while a pointer-opened menu is in document.body', async () => {
      await renderRoom('$a');
      const card = focusCard('Conversation thread');
      // A pointer-opened Folds PopOut mounts in body without moving focus off the card.
      const menu = render(createPortal(<div role="menu">Thread actions</div>, document.body));
      expect(pressModEnter(card)).toBe(false);
      expect(panel()).toBeNull();

      menu.unmount();
      expect(pressModEnter(card)).toBe(true);
      expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
    });

    it.each([
      ['behind a side panel', conversationBehindPanelAtom],
      ['under a thread', conversationUnderThreadAtom],
    ] as const)('does not open a conversation card hidden %s', async (_, atom) => {
      await renderRoom('$a');
      act(() => getDefaultStore().set(atom, true));
      expect(pressModEnter(focusCard('Conversation thread'))).toBe(false);
      expect(panel()).toBeNull();
    });

    it('only opens cards on the cover while a plugin covers the conversation', async () => {
      state.inView = (
        <>
          {state.inView}
          <div data-conversation-cover>
            <CompactCard rootId="$c" label="Cover thread" />
          </div>
        </>
      );
      await renderRoom('$a');
      const store = getDefaultStore();
      act(() => store.set(conversationCoveredAtom, true));
      expect(pressModEnter(focusCard('Conversation thread'))).toBe(false);
      expect(panel()).toBeNull();

      const coverCard = focusCard('Cover thread');
      for (const atom of [conversationBehindPanelAtom, conversationUnderThreadAtom]) {
        act(() => store.set(atom, true));
        expect(pressModEnter(coverCard)).toBe(false);
        expect(panel()).toBeNull();
        act(() => store.set(atom, false));
      }

      expect(pressModEnter(coverCard)).toBe(true);
      expect(panel()?.querySelector('[data-thread-view="$c"]')).toBeTruthy();
    });

    it.each([false, true])(
      'opens a side panel card and gives its composer Escape priority (fills room: %s)',
      async (filled) => {
        await renderRoom('$a');
        await toggleBoard();
        if (filled)
          fireEvent.click(screen.getByRole('button', { name: 'Fill the room with Board' }));
        expect(getDefaultStore().get(conversationHiddenAtom)).toBe(filled);
        const card = focusCard('Board thread');
        expect(card.closest('[data-side-panel-host]')).not.toBeNull();
        expect(card.closest('[data-conversation-behind-panel]')).toBeNull();
        expect(pressModEnter(card)).toBe(true);
        expect(panel()?.querySelector('[data-thread-view="$c"]')).toBeTruthy();
        expect(getDefaultStore().get(conversationBehindPanelAtom)).toBe(false);

        const timeline = screen.getByTestId('b-timeline');
        timeline.focus();
        fireEvent.keyDown(timeline, { key: 'Escape' });
        expect(document.activeElement).toBe(screen.getByTestId('b-composer'));
      }
    );

    it.each([false, true])(
      'rejects a foreign plugin card with overview origin=%s',
      async (overview) => {
        if (overview) {
          state.origin = withRoomThreadExitTargetState(undefined, {
            roomId: '!r',
            threadId: '$a',
            exitPath: '/threads/',
            returnToOrigin: true,
          });
        }
        await renderRoom('$a');
        await toggleBoard();
        expect(pressModEnter(focusCard('Other room thread'))).toBe(false);
        expect(state.view?.shownPanel).toBe('test-board/threads');
        expect(panel()).toBeNull();
      }
    );

    it('does not open a card in a side panel that is still mounted but closing', async () => {
      vi.stubGlobal('matchMedia', () => ({ matches: false }));
      await renderRoom('$a');
      await toggleBoard();
      const shell = screen.getByTestId('resizable-plugin-panel');
      mockPanelExitAnimation(shell);
      await toggleBoard();
      expect(state.view?.shownPanel).toBeUndefined();
      expect(shell.dataset.panelMotion).toBe('exit');
      shell.dispatchEvent(Object.assign(new Event('animationstart'), { animationName: panelExit }));
      const card = focusCard('Board thread');
      expect(card.closest('[inert]')).toBeNull();
      expect(pressModEnter(card)).toBe(false);
      expect(panel()).toBeNull();
    });

    it.each(['conversation', 'side panel'] as const)('ignores an inert %s card', async (place) => {
      await renderRoom('$a');
      if (place === 'side panel') await toggleBoard();
      const card = focusCard(place === 'side panel' ? 'Board thread' : 'Conversation thread');
      // Exercise the shortcut guard even when focus is left on a card that just became inert.
      card.parentElement!.setAttribute('inert', '');
      expect(pressModEnter(card)).toBe(false);
      expect(panel()).toBeNull();
    });

    it('leaves Enter alone on a phone', async () => {
      await renderRoom('$a', ScreenSize.Mobile);
      expect(pressModEnter(focusCard('Conversation thread'))).toBe(false);
      expect(panel()).toBeNull();
    });

    it('does not open either already open thread or a thread that is not confirmed', async () => {
      state.inView = (
        <>
          <CompactCard rootId="$a" label="Open thread" />
          {state.inView}
          <CompactCard rootId="~local" label="Sending thread" />
        </>
      );
      await renderRoom('$a');
      await openBeside('$b');
      for (const label of ['Open thread', 'Conversation thread', 'Sending thread']) {
        expect(pressModEnter(focusCard(label))).toBe(false);
      }
      expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
    });
  });

  it("offers and opens nothing for another room's card", async () => {
    await renderRoom('$a');
    expect(state.second?.offers('!y', '$c')).toBe(false);
    await act(async () => state.second?.open('!y', '$c'));
    expect(panel()).toBeNull();
  });

  it("a header canvas still loading answers for B's place, which a new second thread changes", async () => {
    await renderRoom('$a');
    await openBeside('$b');
    const withB = state.canvasContext;
    await openBeside('$c');
    expect(panel()?.querySelector('[data-thread-view="$c"]')).toBeTruthy();
    expect(state.canvasContext).not.toBe(withB);
  });

  it('explicit Members covers B and closing Members reveals it again', async () => {
    await renderRoom('$a');
    await openBeside('$b');
    expect(panel()).not.toBeNull();
    const store = getDefaultStore();
    store.set(destinationNoticeAtom, 'unavailable');
    await act(async () => state.view?.onPanelToggle?.('members'));
    expect(state.view?.shownPanel).toBe('members');
    expect(panel()).toBeNull();
    expect(localStorage.getItem(storageKey)).toBe(JSON.stringify(storedPick('$b')));
    expect(store.get(destinationNoticeAtom)).toBe('unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Close Members' }));
    expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
  });

  describe('with an inline edit in progress in B', () => {
    // As the timeline does for a message being edited, in whichever column renders it.
    function InlineEdit({ cancel }: { cancel: string }) {
      const [editing, setEditing] = useState(true);
      useReportUnsavedAnswer(editing);
      return (
        editing && (
          <button type="button" onClick={() => setEditing(false)}>
            {cancel}
          </button>
        )
      );
    }
    const store = getDefaultStore();
    const editing = () => screen.queryByRole('button', { name: 'Cancel side edit' });
    const shownThread = (rootId: string) =>
      panel()?.querySelector(`[data-thread-view="${rootId}"]`) ?? null;

    it.each(['members', 'workflow', 'thread'] as const)(
      'denies %s in Classic until the kept edit ends, then accepts a retry',
      async (target) => {
        state.viewMode = 'classic';
        state.inView = <InlineEdit cancel="Cancel main edit" />;
        state.inSecond = <InlineEdit cancel="Cancel side edit" />;
        await renderRoom();
        await openBeside('$b');
        const control = state.second;
        const panels = store.get(conversationPanelsAtom);
        const ask = () =>
          act(async () => {
            if (target === 'members') state.view?.onPanelToggle?.('members');
            // A different message's Graph button requests the kept thread's run locally.
            else if (target === 'workflow')
              openJobPanel(store, 'workflow', room.roomId, '$b', 'wf-run');
            else control?.open(room.roomId, '$c');
          });
        expect(state.view?.viewOverride?.viewMode).toBe('classic');
        expect(state.view?.threadId).toBeUndefined();
        await ask();
        expect(store.get(destinationNoticeAtom)).toBe('unfinishedWork');
        expect(state.view?.shownPanel).toBe('thread');
        expect(shownThread('$b')).not.toBeNull();
        expect(editing()).not.toBeNull();
        expect(localStorage.getItem(storageKey)).toBe(JSON.stringify(storedPick('$b')));
        expect(store.get(settingsAtom).isPeopleDrawer).toBe(false);
        expect(store.get(conversationPanelsAtom)).toBe(panels);
        expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
        await rerenderRoom?.();
        expect(state.second).toBe(control);

        await act(async () => editing()?.click());
        expect(shownThread('$b')).not.toBeNull();
        await ask();
        expect(state.view?.shownPanel).toBe(target);
        expect(shownThread('$b')).toBeNull();
        if (target === 'thread') expect(shownThread('$c')).not.toBeNull();
        if (target === 'workflow') {
          expect(screen.getByTestId('workflow-panel').dataset).toMatchObject({
            run: 'wf-run',
            thread: '$b',
          });
          expect(state.navigateRoomThread).not.toHaveBeenCalled();
        }
        expect(store.get(destinationNoticeAtom)).toBeUndefined();
        expect(screen.queryByRole('button', { name: 'Cancel main edit' })).not.toBeNull();
      }
    );

    it('still lets its Close button and a transcript opened elsewhere take its place', async () => {
      state.inSecond = <InlineEdit cancel="Cancel side edit" />;
      await renderRoom('$a');
      await openBeside('$b');
      expect(editing()).not.toBeNull();
      await act(async () => screen.getByRole('button', { name: 'Close thread' }).click());
      expect(panel()).toBeNull();

      await openBeside('$c');
      expect(editing()).not.toBeNull();
      await act(async () => openTranscriptPanel(store, room.roomId));
      expect(state.view?.shownPanel).toBe('transcript');
      expect(panel()).toBeNull();
      expect(store.get(destinationNoticeAtom)).toBeUndefined();
    });
  });

  describe('holds thread moves for inline edits', () => {
    it.each([
      ['Swap sides', 'kept'],
      ['Swap sides', 'main'],
      ['Expand', 'kept'],
      ['Expand', 'main'],
      ['Keep', 'main'],
    ] as const)('blocks room %s while editing in the %s thread', async (action, editing) => {
      const store = getDefaultStore();
      const pin = action === 'Keep' ? null : JSON.stringify(storedPick('$b'));
      if (pin) localStorage.setItem(storageKey, pin);
      if (editing === 'kept') state.inSecond = <UnsavedEdit />;
      else state.inView = <UnsavedEdit />;
      state.pathname = '/home/!other';
      await renderRoom('$a');

      const exit = vi.fn();
      const attempt = () =>
        act(async () => {
          if (action === 'Keep') {
            expect(state.view?.onKeepThread).toBeTypeOf('function');
            state.view?.onKeepThread?.(exit, { roomId: otherRoom.roomId });
          } else screen.getByRole('button', { name: action }).click();
        });
      const editor = screen.getByRole('textbox', { name: 'Unsaved inline edit' });
      fireEvent.change(editor, { target: { value: 'Changed inline reply' } });
      await attempt();
      expect(state.navigateRoomThread).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();
      expect(localStorage.getItem(storageKey)).toBe(pin);
      expect(store.get(destinationNoticeAtom)).toBe('unfinishedWork');
      expect(screen.getByRole('textbox', { name: 'Unsaved inline edit' })).toHaveProperty(
        'value',
        'Changed inline reply'
      );

      state.inSecond = undefined;
      state.inView = undefined;
      await rerenderRoom?.();
      const preserveNotice = action === 'Swap sides' && editing === 'main';
      if (preserveNotice) store.set(destinationNoticeAtom, 'unavailable');
      await attempt();
      if (action === 'Keep') expect(exit).toHaveBeenCalledOnce();
      else expect(state.navigateRoomThread).toHaveBeenCalledOnce();
      expect(localStorage.getItem(storageKey)).toBe(
        action === 'Expand' ? pin : JSON.stringify(storedPick('$a', otherRoom.roomId))
      );
      expect(store.get(destinationNoticeAtom)).toBe(preserveNotice ? 'unavailable' : undefined);
    });

    it('blocks overview Expand while editing in the kept thread', async () => {
      const { SecondThreadOverviewHost } = await import('./SecondThreadOverviewHost');
      const store = getDefaultStore();
      const pin = JSON.stringify(storedPick('$b'));
      localStorage.setItem(storageKey, pin);
      state.pathname = '/threads/';
      state.thread = undefined;
      state.inSecond = <UnsavedEdit />;
      const ui = () => (
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <DestinationTestProvider>
            <SecondThreadOverviewHost>All Threads</SecondThreadOverviewHost>
          </DestinationTestProvider>
        </ScreenSizeProvider>
      );
      const { rerender } = await act(async () => render(ui()));
      const expand = () => act(async () => screen.getByRole('button', { name: 'Expand' }).click());
      const editor = screen.getByRole('textbox', { name: 'Unsaved inline edit' });
      fireEvent.change(editor, { target: { value: 'Changed inline reply' } });
      await expand();
      expect(state.navigateRoomThread).not.toHaveBeenCalled();
      expect(store.get(destinationNoticeAtom)).toBe('unfinishedWork');
      expect(screen.getByRole('textbox', { name: 'Unsaved inline edit' })).toHaveProperty(
        'value',
        'Changed inline reply'
      );

      state.inSecond = undefined;
      await act(async () => rerender(ui()));
      await expand();
      expect(state.navigateRoomThread).toHaveBeenCalledExactlyOnceWith(
        room.roomId,
        '$b',
        undefined,
        {
          returnToOrigin: true,
        }
      );
      expect(localStorage.getItem(storageKey)).toBe(pin);
      expect(store.get(destinationNoticeAtom)).toBeUndefined();
    });
  });

  it('suppresses the duplicate while B is the page thread and reveals it on leaving', async () => {
    await renderRoom('$a');
    await openBeside('$b');
    expect(panel()).not.toBeNull();
    state.thread = '$b';
    await rerenderRoom?.();
    expect(panel()).toBeNull();
    expect(localStorage.getItem(storageKey)).toBe(JSON.stringify(storedPick('$b')));
    state.thread = '$a';
    await rerenderRoom?.();
    expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
  });

  it('opens an off-thread job from the room jobs bar without marking a destination visit', async () => {
    state.roomJobs = [
      {
        jobId: 'job-workflow',
        agentId: '@mindroom_workflow:example.org',
        threadId: '$b',
        kind: 'workflow',
        tool: 'workflow',
        status: 'running',
        startedAt: '2026-12-28T00:00:00Z',
        workflow: 'wf-room',
      },
    ];
    state.inView = (
      <BackgroundJobsBar room={room as unknown as MatrixRoom} threadId={null} canCancel={false} />
    );
    await renderRoom();

    fireEvent.click(screen.getByRole('button', { name: 'Open Workflow' }));

    expect(state.navigateRoomThread).toHaveBeenCalledExactlyOnceWith('!r', '$b');
  });

  it.each([
    { source: '/home/!other' },
    { source: '/home/!r' },
    { source: '/home/!r', classic: true },
    { source: '/threads/' },
    { source: '/!workshop:example.org/threads/?needsYouOutside=1' },
  ])('opens a kept workflow from $source (Classic: $classic)', async ({ source, classic }) => {
    const { Room } = await import('./Room');
    const { SecondThreadOverviewHost } = await import('./SecondThreadOverviewHost');
    const { WorkflowRunCard } = await import('../messages/workflow-run/WorkflowRunCard');
    const card: WorkflowRunCardData = {
      run: 'wf-kept',
      title: 'Kept workflow',
      status: 'completed',
      attempt: 1,
      counts: {
        queued: 0,
        running: 0,
        waiting: 0,
        completed: 1,
        failed: 0,
        indeterminate: 0,
        cached: 0,
      },
      usage: { inputTokens: 0, outputTokens: 0, toolCalls: 0, costUnknown: false },
      phases: [],
      startedAt: null,
      endedAt: null,
      large: false,
      jobId: null,
      requester: null,
      error: null,
      graph: parseWorkflowRunGraph({ phases: ['Audit'] })!,
    };
    state.inSecond = <WorkflowRunCard card={card} roomId={room.roomId} threadId="$b" readOnly />;
    const pin = JSON.stringify(storedPick('$b'));
    localStorage.setItem(storageKey, pin);
    const overview = !source.startsWith('/home/');
    const showSource = () => {
      state.pathname = source;
      state.thread = overview || classic ? undefined : '$a';
      state.origin = undefined;
    };
    showSource();
    if (classic) state.viewMode = 'classic';
    const entry = source === '/home/!r' ? 'in-place' : 'return';
    let editing = true;
    const ui = () => (
      <ScreenSizeProvider value={ScreenSize.Desktop}>
        <DestinationTestProvider>
          {editing && <UnsavedEdit />}
          {overview && state.pathname === source ? (
            <SecondThreadOverviewHost>Threads overview</SecondThreadOverviewHost>
          ) : (
            <Room />
          )}
        </DestinationTestProvider>
      </ScreenSizeProvider>
    );
    const { rerender } = await act(async () => render(ui()));
    const store = getDefaultStore();
    // Even a matching payload does not navigate unless it came from an explicit side action.
    if (source !== '/home/!r')
      await act(async () => openJobPanel(store, 'subagents', room.roomId, '$b', 'unrelated'));
    expect(state.navigateRoomThread).not.toHaveBeenCalled();
    expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();

    const previous = store.get(pendingRoomDestinationAtom);
    fireEvent.click(screen.getByRole('button', { name: 'Graph' }));
    expect(state.navigateRoomThread).not.toHaveBeenCalled();
    expect(store.get(pendingRoomDestinationAtom)).toBe(previous);
    if (classic) {
      expect(state.view?.shownPanel).toBe('workflow');
      expect(store.get(destinationNoticeAtom)).toBeUndefined();
      return;
    }
    expect(store.get(destinationNoticeAtom)).toBe('unfinishedWork');
    expect(screen.getByRole('textbox', { name: 'Unsaved inline edit' })).toHaveProperty(
      'value',
      'Do not discard'
    );
    editing = false;
    await act(async () => rerender(ui()));
    fireEvent.click(screen.getByRole('button', { name: 'Graph' }));
    expect(store.get(destinationNoticeAtom)).toBeUndefined();
    const pending = store.get(pendingRoomDestinationAtom);
    const visitId = pending && 'visitId' in pending ? pending.visitId : undefined;
    expect(visitId).toBeTruthy();
    expect(state.navigateRoomThread).toHaveBeenCalledExactlyOnceWith(room.roomId, '$b', undefined, {
      state: destinationVisitState('room', entry, visitId),
    });
    expect(store.get(pendingRoomDestinationAtom)).toMatchObject({
      id: 'workflow',
      roomId: room.roomId,
      threadId: '$b',
      request: card.run,
    });
    state.origin = destinationVisitState('room', entry, visitId);
    state.pathname = '/home/!r';
    state.thread = '$b';
    state.action = 'PUSH';
    await act(async () => rerender(ui()));
    expect(state.view?.shownPanel).toBe('workflow');
    expect(screen.getByTestId('workflow-panel').dataset).toMatchObject({
      run: card.run,
      thread: '$b',
    });
    expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
    expect(panel()).toBeNull();

    showSource();
    state.action = 'POP';
    await act(async () => rerender(ui()));
    expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
    expect(localStorage.getItem(storageKey)).toBe(pin);
  });

  it.each([
    ...['/home/!other', '/threads/', '/home/!r'].flatMap((source) =>
      (['triggers', 'schedules'] as const).map((id) => ({ source, id, main: '$a' }))
    ),
    { source: '/home/!r', id: 'schedules' as const, main: undefined },
  ])(
    'opens $id from a side thread at $source with main $main without leaking its dialog',
    async ({ source, id, main }) => {
      const { Room } = await import('./Room');
      const { SecondThreadOverviewHost } = await import('./SecondThreadOverviewHost');
      const { TriggerHealthNotice } = await import('../messages/TriggerHealthNotice');
      const store = getDefaultStore();
      const triggerId = 'deleted-trigger';
      const isSchedule = id === 'schedules';
      const readDialog = () =>
        isSchedule ? store.get(roomSchedulesDialogAtom) : store.get(roomTriggersDialogAtom);
      function ScheduleChip() {
        const open = useLocalRoomAction();
        return (
          <button
            type="button"
            onClick={(e) =>
              open({
                id: 'schedules',
                roomId: room.roomId,
                threadId: '$b',
                opener: e.currentTarget,
              })
            }
          >
            Open scheduled tasks
          </button>
        );
      }
      state.inSecond = isSchedule ? (
        <ScheduleChip />
      ) : (
        <TriggerHealthNotice
          health={{ triggerId, status: 'failed', rawBody: '' }}
          roomId={room.roomId}
        />
      );
      localStorage.setItem(storageKey, JSON.stringify(storedPick('$b')));
      state.pathname = source;
      state.thread = main;
      let editing = true;
      const ui = () => (
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          <DestinationTestProvider>
            {editing && <UnsavedEdit />}
            {state.pathname === '/threads/' ? (
              <SecondThreadOverviewHost>Threads overview</SecondThreadOverviewHost>
            ) : (
              <Room />
            )}
          </DestinationTestProvider>
        </ScreenSizeProvider>
      );
      const { rerender } = await act(async () => render(ui()));
      const opener = screen.getByRole('button', {
        name: isSchedule ? 'Open scheduled tasks' : `View trigger ${triggerId}`,
      });
      fireEvent.click(opener);
      if (source === '/home/!r') {
        expect(state.navigateRoomThread).not.toHaveBeenCalled();
        expect(readDialog()).toMatchObject({
          roomId: room.roomId,
          ...(isSchedule ? { threadId: main, openThreadId: '$b' } : { triggerId }),
        });
        expect(readDialog()?.opener).toBe(opener);
        return;
      }
      expect(readDialog()).toBeUndefined();
      expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
      expect(store.get(destinationNoticeAtom)).toBe('unfinishedWork');
      expect(state.navigateRoomThread).not.toHaveBeenCalled();
      editing = false;
      await act(async () => rerender(ui()));
      fireEvent.click(opener);
      expect(readDialog()).toBeUndefined();
      const pending = store.get(pendingRoomDestinationAtom);
      expect(pending).toMatchObject({
        id,
        roomId: room.roomId,
        threadId: '$b',
        request: isSchedule ? undefined : triggerId,
      });
      const visitId = pending && 'visitId' in pending ? pending.visitId : undefined;
      expect(visitId).toBeTruthy();
      expect(state.navigateRoomThread).toHaveBeenCalledExactlyOnceWith(
        room.roomId,
        '$b',
        undefined,
        {
          state: destinationVisitState('room', 'return', visitId),
        }
      );
      state.pathname = '/home/!r';
      state.thread = '$b';
      state.action = 'PUSH';
      state.origin = destinationVisitState('room', 'return', visitId);
      await act(async () => rerender(ui()));
      expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
      expect(readDialog()).toMatchObject({
        roomId: room.roomId,
        ...(isSchedule ? { threadId: '$b' } : { triggerId }),
      });
    }
  );

  it('restores the saved side thread and draft after Back from a destination visit', async () => {
    state.trackSideDraft = true;
    await renderRoom('$a');
    await openBeside('$b');
    fireEvent.click(screen.getByRole('button', { name: 'Stage side reply' }));
    expect(screen.getByRole('button', { name: 'Unsent side reply' })).toBeTruthy();
    const saved = localStorage.getItem(storageKey);
    expect(saved).toBe(JSON.stringify(storedPick('$b')));

    const store = getDefaultStore();
    const request = {
      destination: 'room/panel/members',
      params: { room: room.roomId, thread: '$b' },
    };
    const destination = resolveDestination(request.destination, request.params);
    if (!destination.ok) throw new Error(destination.code);
    const visitId = 'visit-b';
    const visit = destinationVisitState('room', 'in-place', visitId);
    store.set(pendingRoomDestinationAtom, {
      visitId,
      roomId: room.roomId,
      threadId: '$b',
      request,
      destination,
    });
    const goTo = async (thread: string, origin?: Record<string, unknown>) => {
      state.thread = thread;
      state.origin = origin;
      state.pathname = `/home/!r/${thread}`;
      await rerenderRoom?.();
    };
    await goTo('$b', visit);
    expect(state.view?.shownPanel).toBe('members');
    expect(panel()).toBeNull();
    expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Close Members' }));

    await goTo('$a');
    expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unsent side reply' })).toBeTruthy();
    expect(localStorage.getItem(storageKey)).toBe(saved);

    await goTo('$b', visit);
    expect(state.view?.shownPanel).toBeUndefined();
    expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
    expect(localStorage.getItem(storageKey)).toBe(saved);
  });

  it('retains the pinned reading place and unsent reply through a Space lobby', async () => {
    const { Room } = await import('./Room');
    state.trackSideDraft = true;
    state.thread = '$a';
    const lobby = '/!workshop:example.org/lobby';
    function Account() {
      useRetainSecondThread(activeClient as unknown as MatrixClient);
      return (
        <ScreenSizeProvider value={ScreenSize.Desktop}>
          {state.pathname === lobby ? <div>Workshop lobby</div> : <Room />}
        </ScreenSizeProvider>
      );
    }
    const { rerender } = await act(async () => render(<Account />));
    await openBeside('$b');
    fireEvent.click(screen.getByRole('button', { name: 'Stage side reply' }));
    const place = screen.getByRole('button', { name: 'Unsent side reply' }).dataset.readingPlace;
    expect(JSON.parse(place ?? 'null')).toEqual({ eventId: '$earlier', offset: -12 });

    state.pathname = lobby;
    await act(async () => rerender(<Account />));
    expect(screen.getByText('Workshop lobby')).toBeTruthy();
    expect(panel()).toBeNull();

    state.pathname = '/!workshop:example.org/!r';
    state.thread = '$c';
    await act(async () => rerender(<Account />));
    expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Unsent side reply' }).dataset.readingPlace).toBe(
      place
    );
  });

  it('drops a saved side pick when history is forbidden and never composes into an unknown root', async () => {
    const rootId = '$forbidden';
    localStorage.setItem(storageKey, JSON.stringify(storedPick(rootId)));
    await renderRoom('$a');
    expect(panel()).not.toBeNull();
    expect(screen.queryByTestId('b-composer')).toBeNull();
    expect(state.view?.onSwapThreads).toBeUndefined();
    expect(announcers()).toEqual(['$a']);
    expect(state.reportUnavailable).toBeTypeOf('function');
    await act(async () => state.reportUnavailable?.());
    expect(panel()).toBeNull();
    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  it('Close removes B and forgets it', async () => {
    await renderRoom('$a');
    await openBeside('$b');
    await act(async () => screen.getByRole('button', { name: 'Close thread' }).click());
    expect(panel()).toBeNull();
    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  it.each([true, false])(
    'closing narrow recovery hands back focus only when it owned it (%s)',
    async (focused) => {
      const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(480);
      try {
        await renderRoom('$a');
        await openBeside('$b');
        const recovery = screen.getByTestId('second-thread-recovery');
        const close = screen.getByRole('button', { name: 'Close thread' });
        const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
        (focused ? close : elsewhere).focus();
        await act(async () => close.click());
        expect(recovery.isConnected).toBe(false);
        expect(document.activeElement).toBe(focused ? screen.getByTestId('a-composer') : elsewhere);
      } finally {
        width.mockRestore();
      }
    }
  );

  it('Escape on narrow recovery marks the main conversation read', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(480);
    await renderRoom();
    await openBeside('$b');
    const restore = screen.getByRole('button', { name: 'Open side thread: Paper notes' });
    expect(panel()).toBeNull();
    restore.focus();
    vi.mocked(markMainTimelineAsRead).mockClear();
    vi.mocked(markThreadAsRead).mockClear();

    fireEvent.keyDown(restore, { key: 'Escape' });

    expect(markMainTimelineAsRead).toHaveBeenCalledExactlyOnceWith(
      activeClient,
      room.roomId,
      false
    );
    expect(markThreadAsRead).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'the Members shortcut replaces focused narrow recovery without taking focus from Members (%s)',
    async (membersTakesFocus) => {
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(680);
      if (membersTakesFocus) {
        state.inMembers = (
          <button type="button" ref={(button) => button?.focus()}>
            Member options
          </button>
        );
      }
      render(<ShortcutRoot />);
      await renderRoom('$a');
      await openBeside('$b');
      const recovery = screen.getByTestId('second-thread-recovery');
      const open = screen.getByRole('button', { name: 'Open side thread: Paper notes' });
      open.focus();
      expect(document.activeElement).toBe(open);

      const apple = usesCommandKey();
      fireEvent.keyDown(open, { key: 'M', shiftKey: true, ctrlKey: !apple, metaKey: apple });

      expect(state.view?.shownPanel).toBe('members');
      expect(recovery.isConnected).toBe(false);
      const destination = membersTakesFocus
        ? screen.getByRole('button', { name: 'Member options' })
        : screen.getByTestId('a-composer');
      expect(document.activeElement).toBe(destination);
    }
  );

  it('focuses room options without a composer or a focusable conversation', async () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(680);
    state.readOnly = true;
    await renderRoom('$a');
    await openBeside('$b');
    const close = screen.getByRole('button', { name: 'Close thread' });
    close.focus();
    await act(async () => close.click());
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Room options' }));
    const conversation = screen
      .getByTestId('room-view')
      .closest('[data-conversation-behind-panel]');
    expect(conversation?.hasAttribute('tabindex')).toBe(false);
  });

  it.each([false, true])(
    'returns splitter focus to the overview list (reduced motion: %s)',
    async (reducedMotion) => {
      vi.stubGlobal('matchMedia', () => ({ matches: reducedMotion }));
      state.pathname = '/threads/';
      state.thread = undefined;
      localStorage.setItem(storageKey, JSON.stringify(storedPick('$b')));
      const { SecondThreadOverviewHost } = await import('./SecondThreadOverviewHost');
      await act(async () =>
        render(
          <ScreenSizeProvider value={ScreenSize.Desktop}>
            <SecondThreadOverviewHost>
              <button type="button">Overview card</button>
            </SecondThreadOverviewHost>
          </ScreenSizeProvider>
        )
      );
      const shell = screen.getByTestId('second-thread-panel');
      mockPanelExitAnimation(shell);
      const splitter = screen.getByRole('separator');
      splitter.focus();
      expect(document.activeElement).toBe(splitter);
      await act(async () => screen.getByRole('button', { name: 'Close thread' }).click());
      if (!reducedMotion) expect(shell.dataset.panelMotion).toBe('exit');
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'Overview card' }).parentElement
      );
    }
  );

  it('closing narrow recovery returns focus to the overview list', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(480);
    try {
      state.pathname = '/threads/';
      state.thread = undefined;
      localStorage.setItem(storageKey, JSON.stringify(storedPick('$b')));
      const { SecondThreadOverviewHost } = await import('./SecondThreadOverviewHost');
      await act(async () =>
        render(
          <ScreenSizeProvider value={ScreenSize.Desktop}>
            <SecondThreadOverviewHost>
              <button type="button">Overview card</button>
            </SecondThreadOverviewHost>
          </ScreenSizeProvider>
        )
      );
      const close = screen.getByRole('button', { name: 'Close thread' });
      close.focus();
      await act(async () => close.click());
      expect(screen.queryByTestId('second-thread-recovery')).toBeNull();
      const list = screen.getByRole('button', { name: 'Overview card' }).parentElement;
      expect(document.activeElement).toBe(list);
    } finally {
      width.mockRestore();
    }
  });

  it('offers Keep only before another thread takes the side', async () => {
    await renderRoom('$a');
    expect(state.view?.onKeepThread).toBeTypeOf('function');
    await openBeside('$b');
    expect(state.view?.onKeepThread).toBeUndefined();
    expect(state.view?.onSwapThreads).toBeTypeOf('function');
    await act(async () => screen.getByRole('button', { name: 'Close thread' }).click());
    expect(state.view?.onKeepThread).toBeTypeOf('function');
  });

  it('can Keep over a saved pin whose room has not loaded', async () => {
    localStorage.setItem(storageKey, JSON.stringify(storedPick('$b', '!cold:example.org')));
    await renderRoom('$a');
    expect(panel()).toBeNull();
    expect(JSON.parse(localStorage.getItem(storageKey) ?? 'null')).toEqual(
      storedPick('$b', '!cold:example.org')
    );
    const exit = vi.fn();
    await act(async () => state.view?.onKeepThread?.(exit, { roomId: room.roomId }));
    expect(exit).toHaveBeenCalledOnce();
    expect(JSON.parse(localStorage.getItem(storageKey) ?? 'null')).toEqual(storedPick('$a'));
  });

  it("a letter typed in B's column goes to B's composer", async () => {
    await renderRoom('$a');
    await openBeside('$b');
    const timeline = screen.getByTestId('b-timeline');
    timeline.focus();
    fireEvent.keyDown(timeline, { code: 'KeyA', key: 'a' });
    expect(state.focusComposer).toHaveBeenCalledTimes(1);

    timeline.addEventListener('keydown', (evt) => evt.preventDefault(), { once: true });
    fireEvent.keyDown(timeline, { code: 'KeyA', key: 'a' });
    const menu = screen.getByTestId('b-menu');
    menu.focus();
    fireEvent.keyDown(menu, { code: 'KeyA', key: 'a' });
    expect(state.focusComposer).toHaveBeenCalledTimes(1);
  });

  it("Escape (focusComposer) while focus is inside B's column focuses B's composer", async () => {
    await renderRoom('$a');
    await openBeside('$b');
    const timeline = screen.getByTestId('b-timeline');
    timeline.focus();
    expect(runShortcut('focusComposer', new KeyboardEvent('keydown', { key: 'Escape' }))).toBe(
      true
    );
    expect(state.focusComposer).toHaveBeenCalledTimes(1);

    screen.getByTestId('b-menu').focus();
    expect(runShortcut('focusComposer', new KeyboardEvent('keydown', { key: 'Escape' }))).toBe(
      false
    );
    screen.getByRole('button', { name: 'Elsewhere' }).focus();
    expect(runShortcut('focusComposer', new KeyboardEvent('keydown', { key: 'Escape' }))).toBe(
      true
    );
    expect(document.activeElement).toBe(screen.getByTestId('a-composer'));
    expect(state.focusComposer).toHaveBeenCalledTimes(1);
  });

  it("a thread card dropped on the room's end edge opens in the second column", async () => {
    await renderRoom('$a');
    await openBeside('$b');
    const dataTransfer = {
      types: [THREAD_DRAG_TYPE],
      getData: () => JSON.stringify({ roomId: '!r', rootId: '$c' }),
      dropEffect: 'none',
    };
    fireEvent.dragStart(document.body, { dataTransfer });
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    const zone = screen.getByTestId('second-thread-drop-zone');
    fireEvent.dragEnter(zone, { dataTransfer });
    await act(async () => fireEvent.drop(zone, { dataTransfer }));
    expect(panel()?.querySelector('[data-thread-view]')?.getAttribute('data-thread-view')).toBe(
      '$c'
    );
    expect(screen.queryByTestId('second-thread-drop-zone')).toBeNull();
  });

  it('phone: no context and no panel', async () => {
    localStorage.setItem(storageKey, JSON.stringify(storedPick('$b')));
    await renderRoom('$a', ScreenSize.Mobile);
    expect(state.second).toBeUndefined();
    expect(panel()).toBeNull();
    // Nothing there to drop a card on either.
    fireEvent.dragStart(document.body, { dataTransfer: { types: [THREAD_DRAG_TYPE] } });
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.queryByTestId('second-thread-drop-zone')).toBeNull();
  });

  it('a remembered B shows again with its room', async () => {
    localStorage.setItem(storageKey, JSON.stringify(storedPick('$b')));
    await renderRoom('$a');
    expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
  });
  it('a closing B keeps no live thread view while its panel moves out', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    await renderRoom('$a');
    await openBeside('$b');
    const shell = panel()!;
    mockPanelExitAnimation(shell);
    expect(liveViews()).toBe(1);

    await act(async () => screen.getByRole('button', { name: 'Close thread' }).click());
    expect(panel()).toBe(shell);
    expect(shell.dataset.panelMotion).toBe('exit');
    // Leave the exit in flight so reopening B interrupts it.
    shell.dispatchEvent(Object.assign(new Event('animationstart'), { animationName: panelExit }));
    expect(liveViews()).toBe(0);

    await openBeside('$b');
    expect(liveViews()).toBe(1);
    state.thread = '$b';
    await rerenderRoom?.();
    expect(liveViews()).toBe(0);
  });

  it("closing B with the focus in it focuses A's composer, not an inline edit", async () => {
    await renderRoom('$a');
    await openBeside('$b');
    screen.getByTestId('b-composer').focus();
    await act(async () => screen.getByRole('button', { name: 'Close thread' }).click());
    expect(document.activeElement).toBe(screen.getByTestId('a-composer'));
  });

  it('B replaced by a call with the focus in its portaled popover hands the focus to A', async () => {
    await renderRoom('$a');
    await openBeside('$b');
    screen.getByRole('button', { name: 'Portal option' }).focus();
    await act(async () => {
      getDefaultStore().set(getCallWindowSettingsAtom('@alice:example.org'), { mode: 'docked' });
      getDefaultStore().set(callPanelRoomAtom, room.roomId);
    });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('a-composer'));
  });

  it('B replaced by a call with the focus on its splitter hands the focus to A', async () => {
    await renderRoom('$a');
    await openBeside('$b');
    screen.getByRole('separator', { name: 'Resize second thread' }).focus();
    await act(async () => {
      getDefaultStore().set(getCallWindowSettingsAtom('@alice:example.org'), { mode: 'docked' });
      getDefaultStore().set(callPanelRoomAtom, room.roomId);
    });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('a-composer'));
  });

  it('B replaced by a call hands the focus to A, unless it already moved elsewhere', async () => {
    const store = getDefaultStore();
    await renderRoom('$a');
    await openBeside('$b');
    screen.getByTestId('b-composer').focus();
    await act(async () => {
      store.set(getCallWindowSettingsAtom('@alice:example.org'), { mode: 'docked' });
      store.set(callPanelRoomAtom, room.roomId);
    });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('a-composer'));

    await act(async () => store.set(callPanelRoomAtom, undefined));
    expect(panel()?.querySelector('[data-thread-view="$b"]')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByTestId('a-composer'));
    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' });
    elsewhere.focus();
    await act(async () => screen.getByRole('button', { name: 'Close thread' }).click());
    expect(document.activeElement).toBe(elsewhere);
  });

  it('a restored B that never had the focus leaves it on the page when a call replaces it', async () => {
    localStorage.setItem(storageKey, JSON.stringify(storedPick('$b')));
    await renderRoom('$a');
    expect(panel()).not.toBeNull();
    expect(document.activeElement).toBe(document.body);
    await act(async () => {
      getDefaultStore().set(getCallWindowSettingsAtom('@alice:example.org'), { mode: 'docked' });
      getDefaultStore().set(callPanelRoomAtom, room.roomId);
    });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it('a phone width and back does not take the focus from A again', async () => {
    await renderRoom('$a');
    await openBeside('$b');
    expect(document.activeElement).toBe(screen.getByTestId('b-composer'));
    screen.getByTestId('a-composer').focus();
    size = ScreenSize.Mobile;
    await rerenderRoom?.();
    size = ScreenSize.Desktop;
    await rerenderRoom?.();
    expect(panel()?.querySelector('[data-thread-view="$b"]')?.getAttribute('data-auto-focus')).toBe(
      'false'
    );
    expect(document.activeElement).toBe(screen.getByTestId('a-composer'));
  });

  it('only an explicit Open in second column takes the focus, not a restored B', async () => {
    localStorage.setItem(storageKey, JSON.stringify(storedPick('$b')));
    await renderRoom('$a');
    expect(panel()?.querySelector('[data-thread-view="$b"]')?.getAttribute('data-auto-focus')).toBe(
      'false'
    );
    await openBeside('$c');
    expect(panel()?.querySelector('[data-thread-view="$c"]')?.getAttribute('data-auto-focus')).toBe(
      'true'
    );
  });

  it('is a region named Second thread', async () => {
    await renderRoom('$a');
    await openBeside('$b');
    expect(
      screen.getByRole('region', { name: 'Second thread' }).querySelector('[data-thread-view="$b"]')
    ).toBeTruthy();
  });

  it('announces B from its own pane whether the main route names a thread or a room', async () => {
    await renderRoom('$a');
    await openBeside('$b');
    expect(announcers()).toEqual(['$a', '$b']);
    cleanup();
    await renderRoom(undefined);
    expect(announcers()).toEqual(['room', '$b']);
  });

  it("initializes B's SDK thread model when it arrives after B opened", async () => {
    await renderRoom('$a');
    await openBeside('$b');
    const initialize = vi.fn(() => Promise.resolve());
    act(() => {
      state.listeners.get(ThreadEvent.New)?.forEach((handler) => handler({ id: '$b', initialize }));
    });
    expect(initialize).toHaveBeenCalledTimes(1);
  });
});
