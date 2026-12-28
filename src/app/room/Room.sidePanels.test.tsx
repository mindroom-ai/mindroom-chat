// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useContext, useEffect, useLayoutEffect, useState } from 'react';
import * as router from 'react-router-dom';
import * as roomNavigation from '../navigation/useRoomNavigate';
import { createStore, getDefaultStore, Provider, type PrimitiveAtom } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { destinationVisitState } from '../routes/historyStack';
import { ClientEvent, MatrixEvent, RoomEvent } from 'matrix-js-sdk';
import type { ClientConfig } from '../config/useClientConfig';
import {
  activeCallAtom,
  callPanelRequestAtom,
  callPanelRoomAtom,
  type ActiveCall,
} from '../calls/callStore';
import { useActiveCallShortcut } from '../calls/useActiveCallShortcut';
import {
  closeTranscriptPanel,
  openTranscriptPanel,
  transcriptPanelAtom,
} from '../calls/transcription/transcriptPanel';
import {
  clearCallWindowStore,
  focusHandOffAtom,
  getCallWindowSettingsAtom,
  type CallWindowMode,
} from '../calls/window/callWindowState';
import {
  destinationNoticeAtom,
  openJobPanel,
  pendingRoomDestinationAtom,
  useDestinationNavigator,
} from '../navigation/destinationContext';
import {
  conversationKey,
  conversationPanelsAtom,
  useBindConversationPanels,
} from '../navigation/conversationPanels';
import { getStoredRoomViewMode, roomViewModeAtomFamily } from '../navigation/roomViewMode';
import { phoneSheetSlotAtom } from '../navigation/phoneNavDrawer';
import { DestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import { useReportUnsavedAnswer } from '../navigation/unsavedMessageAnswers';
import { resolveDestination } from '../destinations/destinationRegistry';
import { conversationOutOfSightAtom } from '../navigation/conversationCover';
import { desktopAccessModalAtom } from '../navigation/desktopAccessModal';
import { clearAgentOwnershipCache } from '../desktop-access/agentOwnership';
import { subagentsPanelAtom } from '../navigation/subagentsPanel';
import { MINDROOM_BACKGROUND_JOBS_EVENT } from '../matrix/protocol/backgroundJobsContract';
import type { AgentServer } from '../computer/agentServer';
import type { ComputerPanelProps } from '../computer/ComputerPanel';
import { getComputerServicePreferenceAtom } from '../computer/computerServiceSettings';
import * as membersDrawer from '../members/useMembersDrawer';
import { desktopAccountKey } from '../lib/desktopAccountKey';
import { PaneCollapsedContext } from '../lib/hooks/usePaneCollapsed';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { createSessionId, putSession } from '../matrix/session/sessions';
import { secondThreadStorageKey } from '../preferences/accountStorageKeys';
import {
  type PluginPanelControls,
  PluginPanelControlsContext,
  type RoomSidePanelControl,
  useRoomSidePanel,
} from '../plugins/sidePanels';
import { type PanelFrame, usePanelFrame } from '../ui/panels/panelFrameContext';
import { panelExit } from '../ui/panels/panelPresence.css';
import { AttachmentDockContext, describeAttachment } from '../messages/viewers/attachmentDock';
import { CheckedMessageLink } from '../rich-text/CheckedMessageLink';
import { OpenDestinationLinkContext } from '../rich-text/messageDestinationLinks';
import type { RoomViewProps } from './RoomView';
import { importBeforeTests } from '../../test/utils/importBeforeTests';
import { ChatUiActionButton } from '../ui-actions/ChatUiActionButton';
import { agentId, makeUiEvent } from '../ui-actions/testUtils';
import { useRoomNavigate as useSdkRoomNavigate } from '../../client-sdk/room';
import workflowFrames from '../messages/live/__fixtures__/workflow-frames-v1.json';
import { useBindWorkflowPanelPins } from '../messages/live/bindWorkflowFrames';
import {
  getWorkflowRunStore,
  useWorkflowRun,
  WORKFLOW_RUN_KEPT_MS,
} from '../messages/live/workflowRunStore';
import { parseWorkflowFrame } from '../matrix/protocol/workflowFrame';
import {
  parseWorkflowRunCard,
  WORKFLOW_RUN_CONTENT_KEY,
} from '../matrix/protocol/workflowRunContent';

// The room's side panels (the computer, a canvas, the call, its live transcript, the sub-agents, the
// members and a plugin's panel), opened as their users open them, through the room: the header's
// controls, an agent's live request, the call store, which the call buttons, a call started
// elsewhere, the call controls' Transcript and a call row's Transcript set, the jobs bar's sub-agent
// rows, and a plugin's code in the room (a card in the conversation).

const { reportBoundaryError, boardMounted } = vi.hoisted(() => ({
  reportBoundaryError: vi.fn(),
  boardMounted: vi.fn(),
}));
vi.mock('../bug-reports/error-reporting/errorReporting', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  reportBoundaryError,
}));

const { mx, room, state } = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;
  const listeners = new Map<string, Set<Listener>>();
  const removeListener = (name: string, handler: Listener) => listeners.get(name)?.delete(handler);
  const members = [
    { membership: 'join', userId: '@mindroom_helper:example.org', name: 'Helper' },
    { membership: 'join', userId: '@alice:example.org', name: 'Alice' },
  ];
  const route: { roomId: string; threadId: string | null; routeState: unknown } = {
    roomId: '!room:example.org',
    threadId: '$thread',
    routeState: undefined,
  };
  return {
    state: {
      ...route,
      listeners,
      members,
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
      config: {} as ClientConfig,
      // The servers the room's agents publish, which count when the homeserver binds tokens.
      servers: [] as AgentServer[],
      bindsOpenIdTokens: false,
      checkingOpenIdBinding: false,
      view: undefined as RoomViewProps | undefined,
      viewRenders: 0,
      // What the conversation shows besides the mock's own element, such as a plugin's cards.
      inView: undefined as React.ReactNode,
      inBoard: undefined as React.ReactNode,
      userId: '@alice:example.org',
      /** How many times the conversation mounted. */
      mounts: 0,
      loadedEvents: new Map<string, MatrixEvent>(),
      jobEvents: [] as MatrixEvent[],
    },
    mx: {
      getSafeUserId: () => state.userId,
      getUserId: () => state.userId,
      getHomeserverUrl: () => 'https://matrix.example.org',
      getAccessToken: () => 'matrix-token',
      getOpenIdToken: async () => ({ access_token: 'openid' }),
      getRoom: () => null,
      isInitialSyncComplete: () => true,
      getSyncState: () => 'SYNCING',
      on: (name: string, handler: Listener) => {
        const handlers = listeners.get(name) ?? new Set<Listener>();
        handlers.add(handler);
        listeners.set(name, handlers);
      },
      emit: (name: string, ...args: unknown[]) =>
        listeners.get(name)?.forEach((handle) => handle(...args)),
      removeListener,
      off: removeListener,
    },
    room: {
      roomId: '!room:example.org',
      isSpaceRoom: () => false,
      name: 'Planning Room',
      myUserId: '@alice:example.org',
      getMembers: () => members,
      currentState: {
        getStateEvents: (type: string, key?: string) => {
          const events = type === MINDROOM_BACKGROUND_JOBS_EVENT ? state.jobEvents : [];
          return key === undefined
            ? events
            : (events.find((event) => event.getStateKey() === key) ?? null);
        },
      },
      membersLoaded: (): boolean => true,
      loadMembersIfNeeded: async () => true,
      getMyMembership: () => 'join',
      getMember: (userId: string) => members.find((member) => member.userId === userId),
      getThread: () => undefined,
      findTimelineEventById: (eventId: string) => state.loadedEvents.get(eventId),
      findEventById: (eventId: string) =>
        state.loadedEvents.get(eventId) ??
        (['$thread', '$other'].includes(eventId)
          ? { getId: () => eventId, isSending: () => false }
          : undefined),
      on: () => undefined,
      off: () => undefined,
      removeListener: () => undefined,
    },
  };
});

// The route names no event.
vi.mock('../navigation/useRoomRouteParams', async (original) => ({
  ...(await original<typeof import('../navigation/useRoomRouteParams')>()),
  useRoomRouteParams: () => ({}),
}));

vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  NavigationType: { Push: 'PUSH' },
  useNavigationType: () => 'POP',
  useLocation: () => ({
    pathname: '/room/!room:example.org',
    search: '',
    key: 'default',
    state: state.routeState,
  }),
  useParams: () => ({}),
  useSearchParams: () => [new URLSearchParams(state.threadId ? { threadId: state.threadId } : {})],
}));
vi.mock('./RoomView', async () => {
  const { useState } = await vi.importActual<typeof import('react')>('react');
  return {
    RoomView: (props: RoomViewProps) => {
      state.view = props;
      state.viewRenders += 1;
      // Which mount of the conversation this is: one that stays keeps its draft and recording.
      const [mount] = useState(() => (state.mounts += 1));
      return (
        <div data-testid="room-view" data-mount={mount}>
          <input aria-label="Message" />
          {state.inView}
        </div>
      );
    },
  };
});
vi.mock('../messages/viewers/AttachmentViewer', () => ({ AttachmentViewer: () => null }));
vi.mock('../members/MembersDrawer', () => ({ MembersDrawer: () => <aside /> }));
vi.mock('../members/useMembersDrawer', async () => {
  const { atom, useAtom } = await vi.importActual<typeof import('jotai')>('jotai');
  const membersOpenAtom = atom(false);
  return { membersOpenAtom, useMembersDrawer: () => useAtom(membersOpenAtom) };
});
vi.mock('../computer/ComputerPanel', async () => {
  const { PanelHeaderControls } = await import('../ui/panels/PanelFrame');
  return {
    ComputerPanel: ({
      onClose,
      onInteractionChange,
      requestedAgent,
    }: Pick<ComputerPanelProps, 'onClose' | 'onInteractionChange' | 'requestedAgent'>) => (
      <aside aria-label="Computer panel" data-requested-agent={requestedAgent?.userId}>
        <PanelHeaderControls onClose={onClose} closeLabel="Close computer" />
        <button
          type="button"
          onClick={() => onInteractionChange?.({ locked: true, agentUserId: agentId })}
        >
          Take control
        </button>
        <button
          type="button"
          onClick={() => onInteractionChange?.({ locked: false, agentUserId: agentId })}
        >
          Release control
        </button>
      </aside>
    ),
  };
});
vi.mock('../calls/CallPanel', async () => {
  const { PanelHeaderControls } = await import('../ui/panels/PanelFrame');
  return { CallPanel: () => <PanelHeaderControls /> };
});
vi.mock('../calls/transcription/LiveTranscriptPanel', async () => {
  const { PanelHeaderControls } = await import('../ui/panels/PanelFrame');
  return { LiveTranscriptPanel: () => <PanelHeaderControls /> };
});
vi.mock('../subagents/SubagentsPanel', async () => {
  const { PanelHeaderControls } = await import('../ui/panels/PanelFrame');
  return {
    SubagentsPanel: ({ onClose }: { onClose: () => void }) => (
      <PanelHeaderControls onClose={onClose} closeLabel="Close the sub-agents" />
    ),
  };
});
const workflowClient = () => mx as unknown as Parameters<typeof getWorkflowRunStore>[0];
function RetainedGraph({ roomId, run }: { roomId: string; run: string }) {
  const graph = useWorkflowRun(roomId, run)?.graph;
  return <p>{graph ? `Graph with ${graph.nodes.length} nodes` : 'No workflow graph'}</p>;
}
vi.mock('../subagents/workflow/WorkflowPanelPart', () => ({
  WorkflowPanelPart: ({
    run,
    room,
    threadId,
  }: {
    room: { roomId: string };
    run: string;
    threadId: string | null;
  }) =>
    run === workflowFrames[0]?.run ? (
      <RetainedGraph roomId={room.roomId} run={run} />
    ) : (
      <p data-thread-id={JSON.stringify(threadId)}>Graph of {run}</p>
    ),
}));
vi.mock('../canvas/canvasIndex', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../canvas/canvasIndex')>()),
  useConversationCanvases: () => [],
  useComputerShown: () => false,
}));
// The room the route shows: `room`, or the same room under another id.
vi.mock('../matrix/hooks/useRoom', () => ({
  useRoom: () => (state.roomId === room.roomId ? room : { ...room, roomId: state.roomId }),
}));
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => mx,
  useOptionalMatrixClient: () => mx,
}));
vi.mock('../matrix/hooks/useRoomMembers', () => ({ useRoomMembers: () => state.members }));
vi.mock('../matrix/hooks/useStateEvent', () => ({ useStateEvent: () => undefined }));
vi.mock('../event-store/threads/useThreadPinning', () => ({ usePinnedEventIds: () => [] }));

vi.mock('../config/useClientConfig', () => ({
  getClientConfig: () => state.config,
  useClientConfig: () => state.config,
  useOptionalClientConfig: () => state.config,
}));
vi.mock('../computer/useAgentServers', () => ({
  useOpenIdBindingState: () =>
    state.checkingOpenIdBinding ? 'pending' : state.bindsOpenIdTokens ? 'bound' : 'unbound',
  useRoomAgentServers: () => state.servers,
  useBindsOpenIdTokens: () => state.bindsOpenIdTokens,
}));
const { navigateRoom, navigateRoomThread } = vi.hoisted(() => ({
  navigateRoom: vi.fn(),
  navigateRoomThread: vi.fn(),
}));
vi.mock('../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({
    navigateRoom: (...args: unknown[]) => navigateRoom(...args),
    navigateRoomThread,
  }),
}));
const { bumpRecentRoom } = vi.hoisted(() => ({ bumpRecentRoom: vi.fn() }));
vi.mock('../navigation/recentRooms', () => ({ bumpRecentRoom }));
// The room's own back swipe (RoomView, which has the thread's, is a stub here).
const edgeSwipe = vi.hoisted(() => ({ onBack: (): void => undefined, enabled: false }));
vi.mock('../navigation/useEdgeSwipeBack', () => ({
  useEdgeSwipeBack: (onBack: () => void, enabled = true) => {
    edgeSwipe.onBack = onBack;
    edgeSwipe.enabled = enabled;
  },
}));
const { neverLoads } = vi.hoisted(() => ({ neverLoads: new Promise<never>(() => undefined) }));
/**
 * What the sketch below last saw of its frame, and, while `fillFromEffect`, how often its effect
 * filled the room (20 at most).
 */
const sketchSeen = {
  frame: undefined as PanelFrame | undefined,
  fillFromEffect: false,
  fillOnThread: '',
  fills: 0,
};

/** A plugin's panel that draws its own frame: a card with its own Fill and Hide. */
function Sketch({ roomId }: { roomId: string }) {
  // As the client SDK gives it.
  const frame = usePanelFrame();
  sketchSeen.frame = frame;
  const thread = useContext(PluginPanelControlsContext)?.thread;
  useLayoutEffect(() => {
    if (thread !== sketchSeen.fillOnThread || !frame) return;
    sketchSeen.fillOnThread = '';
    frame.setLayout('filled');
  }, [frame, thread]);
  // A plugin may set its layout from an effect that depends on its frame.
  useEffect(() => {
    if (!sketchSeen.fillFromEffect || sketchSeen.fills >= 20) return;
    sketchSeen.fills += 1;
    frame?.setLayout('filled');
  }, [frame]);
  const layout = frame?.layout;
  return (
    <div data-testid="sketch">
      <p>
        Sketch of {roomId}, {layout ?? 'no layout'}
      </p>
      <button
        type="button"
        onClick={() => frame?.setLayout(layout === 'filled' ? 'beside' : 'filled')}
      >
        Fill the room with the sketch
      </button>
      <button type="button" onClick={() => frame?.setLayout('folded')}>
        Hide the sketch
      </button>
    </div>
  );
}

// Two plugins of the build: one whose panels name their room and request and say what they see of
// their frame, the last two of which remember they are open and the third draws its own frame,
// and one whose panels fail or wait for their code (a lazy component that never loads).
vi.mock('../plugins/pluginEntries', () => ({
  pluginEntries: [
    {
      id: 'notes',
      version: '1.0.0',
      plugin: {
        sidePanels: [
          {
            id: 'panel',
            label: 'Notes',
            Component: ({ roomId, request }: { roomId: string; request?: unknown }) => {
              const layout = usePanelFrame()?.layout;
              if (request === 'missing note') throw new Error('no such note');
              return (
                <>
                  <p>Notes of {roomId}</p>
                  <p>Notes frame {layout ?? 'none'}</p>
                  {request !== undefined && <p>Notes request {JSON.stringify(request)}</p>}
                </>
              );
            },
          },
          {
            id: 'board',
            label: 'Board',
            remember: true,
            Component: ({ roomId, request }: { roomId: string; request?: unknown }) => {
              useLayoutEffect(() => {
                boardMounted(request);
              }, [request]);
              return (
                <>
                  <p>Board of {roomId}</p>
                  {state.inBoard}
                  {request !== undefined && <p>Board request {JSON.stringify(request)}</p>}
                </>
              );
            },
          },
          {
            id: 'sketch',
            label: 'Sketch',
            frame: 'own',
            remember: true,
            opensOverMembers: true,
            Component: Sketch,
          },
        ],
        headerActions: [{ id: 'add', label: 'Add a note', icon: () => null, run: () => undefined }],
      },
    },
    {
      id: 'broken',
      version: '2.0.0',
      plugin: {
        sidePanels: [
          {
            id: 'panel',
            label: 'Broken',
            Component: () => {
              throw new Error('no notes today');
            },
          },
          {
            id: 'opaque',
            label: 'Opaque',
            Component: () => {
              // A value with no way to become text.
              throw Object.create(null);
            },
          },
          {
            id: 'waiting',
            label: 'Waiting',
            Component: () => {
              throw neverLoads;
            },
          },
          {
            id: 'own',
            label: 'Broken sketch',
            frame: 'own',
            Component: () => {
              throw new Error('no sketch today');
            },
          },
          {
            id: 'later',
            label: 'Later sketch',
            frame: 'own',
            Component: () => {
              throw neverLoads;
            },
          },
        ],
      },
    },
  ],
}));

importBeforeTests(() => import('./Room'));

const store = getDefaultStore();
const ALICE = '@alice:example.org';
/** Where the call view shows on desktop: the floating window, or this side panel. */
const setCallMode = (mode: CallWindowMode) =>
  act(async () => store.set(getCallWindowSettingsAtom(ALICE), { mode }));
const { membersOpenAtom } = membersDrawer as unknown as { membersOpenAtom: PrimitiveAtom<boolean> };

const PANELS = ['computer', 'canvas', 'call', 'transcript', 'subagents', 'members'] as const;
type CorePanel = (typeof PANELS)[number];
const panelTestId = (panel: CorePanel) => `resizable-${panel}-panel`;
/** The panels the members stay open behind. */
const MEMBERS_YIELD_TO: readonly CorePanel[] = ['call', 'transcript'];

let serial = 0;
/** An agent's live request in the conversation, as sync delivers it. */
const agentRequest = (action: string, extra: Record<string, unknown> = {}) =>
  act(async () => {
    const event = makeUiEvent(
      { action, ...extra },
      { event_id: `$request-${(serial += 1)}`, origin_server_ts: Date.now() }
    );
    state.loadedEvents.set(event.getId()!, event);
    for (const listener of state.listeners.get(ClientEvent.Event)!) listener(event);
  });

const open = async (panel: CorePanel) => {
  if (panel === 'computer') {
    await act(async () => state.view?.onComputerToggle?.());
  } else if (panel === 'canvas') {
    await agentRequest('show_canvas', { canvas: { title: 'Choose', html: '<p></p>' } });
  } else if (panel === 'call') {
    await act(async () => store.set(callPanelRoomAtom, room.roomId));
  } else if (panel === 'transcript') {
    await act(async () => openTranscriptPanel(store, room.roomId));
  } else if (panel === 'subagents') {
    // A sub-agent job's row in the jobs bar and the header's toggle both open it so.
    await act(async () => openJobPanel(store, 'subagents', room.roomId));
  } else {
    await agentRequest('open_panel', { panel: 'members' });
  }
};

const isOpen = (panel: CorePanel): boolean => {
  if (panel === 'computer') return state.view?.computerOpen === true;
  if (panel === 'canvas') return state.view?.openCanvasId !== undefined;
  if (panel === 'call') return store.get(callPanelRoomAtom) === room.roomId;
  if (panel === 'transcript') return store.get(transcriptPanelAtom)?.roomId === room.roomId;
  if (panel === 'subagents') return store.get(subagentsPanelAtom)?.roomId === room.roomId;
  return state.view?.shownPanel === 'members';
};

const shown = () => PANELS.filter((panel) => screen.queryByTestId(panelTestId(panel)));

function BoundConversationPanels({ children }: { children: React.ReactNode }) {
  useBindConversationPanels(mx as unknown as Parameters<typeof useBindConversationPanels>[0]);
  useBindWorkflowPanelPins(workflowClient());
  return children;
}

const renderRoom = async (size: ScreenSize = ScreenSize.Desktop, accountStore = store) => {
  const { Room } = await import('./Room');
  let screenSize = size;
  let paused = false;
  const { rerender } = await act(async () =>
    render(<Room />, {
      wrapper: ({ children }) => (
        <Provider store={accountStore}>
          <ScreenSizeProvider value={screenSize}>
            <PaneCollapsedContext value={paused}>
              <DestinationTestProvider>
                <BoundConversationPanels>{children}</BoundConversationPanels>
              </DestinationTestProvider>
            </PaneCollapsedContext>
          </ScreenSizeProvider>
        </Provider>
      ),
    })
  );
  /** Shows a room or thread in the same place, as a link does. */
  return async (
    roomId: string,
    threadId = state.threadId,
    nextSize = screenSize,
    nextPaused = false
  ) => {
    screenSize = nextSize;
    paused = nextPaused;
    state.roomId = roomId;
    state.threadId = threadId;
    await act(async () => rerender(<Room />));
  };
};

describe('the side panels of a room', () => {
  /** What the room gives the plugins' code in the conversation, as the room has it now. */
  let roomControls: PluginPanelControls | undefined;

  beforeEach(() => {
    roomControls = undefined;
    edgeSwipe.enabled = false;
    state.config = {
      mindroom: {
        computers: { apiUrl: 'https://computer.example.org' },
        uiActions: { autoOpenFromHomeservers: ['example.org'] },
        canvas: { enabled: true },
      },
    };
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    // The rule between the panels holds for the call docked beside the conversation.
    store.set(getCallWindowSettingsAtom(ALICE), { mode: 'docked' });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
  });

  afterEach(() => {
    cleanup();
    store.set(activeCallAtom, undefined);
    store.set(callPanelRoomAtom, undefined);
    store.set(callPanelRequestAtom, undefined);
    store.set(pendingRoomDestinationAtom, undefined);
    store.set(focusHandOffAtom, undefined);
    store.set(transcriptPanelAtom, undefined);
    store.set(subagentsPanelAtom, undefined);
    store.set(conversationPanelsAtom, {});
    store.set(membersOpenAtom, false);
    store.set(phoneSheetSlotAtom, null);
    store.set(getComputerServicePreferenceAtom(ALICE), null);
    clearCallWindowStore(ALICE);
    state.servers = [];
    state.bindsOpenIdTokens = false;
    state.checkingOpenIdBinding = false;
    store.set(destinationNoticeAtom, undefined);
    state.view = undefined;
    state.inView = undefined;
    state.inBoard = undefined;
    state.userId = '@alice:example.org';
    localStorage.clear();
    state.mounts = 0;
    state.loadedEvents.clear();
    state.jobEvents = [];
    state.roomId = room.roomId;
    state.threadId = '$thread';
    state.routeState = undefined;
    navigateRoom.mockClear();
    navigateRoomThread.mockClear();
    sketchSeen.frame = undefined;
    sketchSeen.fillFromEffect = false;
    sketchSeen.fillOnThread = '';
    sketchSeen.fills = 0;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    reportBoundaryError.mockClear();
    boardMounted.mockClear();
  });

  it('presents a destination thread without saving Threads, even after the handoff is consumed', async () => {
    const session = createSessionId(mx.getHomeserverUrl(), state.userId);
    store.set(roomViewModeAtomFamily(session, room.roomId), 'classic');
    const source = '!source:example.org';
    state.roomId = source;
    state.threadId = null;
    const showRoom = await renderRoom();
    const request = {
      destination: 'room/panel/members',
      params: { room: room.roomId, thread: '$thread' },
    };
    const destination = resolveDestination(request.destination, request.params);
    if (!destination.ok) throw new Error(destination.code);
    act(() => {
      store.set(pendingRoomDestinationAtom, {
        visitId: 'visit',
        roomId: room.roomId,
        threadId: '$thread',
        request,
        destination,
      });
    });
    state.routeState = destinationVisitState('room', 'in-place', 'visit');
    await showRoom(room.roomId, '$thread');
    expect(state.view?.viewOverride?.viewMode).toBe('threaded');
    expect(shown()).toEqual(['members']);
    expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
    expect(getStoredRoomViewMode(session, room.roomId)).toBe('classic');

    state.routeState = undefined;
    await showRoom(source, null);
    await showRoom(room.roomId, null);
    expect(state.view?.viewOverride?.viewMode).toBe('classic');

    // An ordinary thread link still brings back and saves Threads.
    await showRoom(room.roomId, '$thread');
    expect(state.view?.viewOverride?.viewMode).toBe('threaded');
    expect(getStoredRoomViewMode(session, room.roomId)).toBe('threaded');
  });

  it.each([
    { action: 'open_destination', destination: 'room/panel/members' },
    { action: 'open_panel', panel: 'members' },
  ])('opens a trusted $action notice from Classic without changing preferences', async (notice) => {
    const session = createSessionId(mx.getHomeserverUrl(), state.userId);
    store.set(roomViewModeAtomFamily(session, room.roomId), 'classic');
    state.threadId = null;
    const event = makeUiEvent(notice);
    state.inView = <ChatUiActionButton event={event} />;
    const showRoom = await renderRoom();

    fireEvent.click(screen.getByRole('button', { name: 'Members' }));
    expect(navigateRoomThread).toHaveBeenCalledWith(room.roomId, '$thread', undefined, {
      state: destinationVisitState('room', 'in-place'),
    });
    expect(getStoredRoomViewMode(session, room.roomId)).toBe('classic');

    state.routeState = destinationVisitState('room', 'in-place');
    await showRoom(room.roomId, '$thread');
    expect(shown()).toEqual(['members']);
    expect(state.view?.viewOverride?.viewMode).toBe('threaded');
    expect(getStoredRoomViewMode(session, room.roomId)).toBe('classic');
  });

  it('immediately updates a trusted Members button when computer control changes', async () => {
    const request = { action: 'open_panel', panel: 'members' };
    state.inView = <ChatUiActionButton event={makeUiEvent(request)} />;
    await renderRoom();
    await open('computer');
    const members = () => screen.getByRole('button', { name: 'Members' });
    const reason = 'Finish controlling the computer, then try again.';
    expect(members().hasAttribute('disabled')).toBe(false);
    expect(screen.queryByText(reason)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Take control' }));
    expect(members().hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('note').textContent).toBe(reason);
    await agentRequest(request.action, { panel: request.panel });
    expect(shown()).toEqual(['computer']);

    fireEvent.click(screen.getByRole('button', { name: 'Release control' }));
    expect(members().hasAttribute('disabled')).toBe(false);
    expect(screen.queryByText(reason)).toBeNull();
    fireEvent.click(members());
    expect(shown()).toContain('members');
  });

  it('keeps the saved second thread when a live agent opens Members on a phone', async () => {
    const key = secondThreadStorageKey(ALICE);
    const saved = JSON.stringify({ [room.roomId]: '$other' });
    localStorage.setItem(key, saved);
    store.set(phoneSheetSlotAtom, document.body);
    await renderRoom(ScreenSize.Mobile);

    await agentRequest('open_panel', { panel: 'members' });
    await waitFor(() =>
      expect(screen.getByRole('dialog', { name: 'Members' }).dataset.open).toBe('true')
    );
    expect(localStorage.getItem(key)).toBe(saved);
  });

  it.each([
    {
      kind: 'verified hosted agent',
      userId: '@studio.agent:example.org',
      status: 200,
      visible: true,
    },
    {
      kind: 'hosted agent paired at the active homeserver',
      userId: '@studio.agent:example.org',
      status: 503,
      visible: true,
      pairedHomeserver: mx.getHomeserverUrl(),
    },
    {
      kind: 'hosted agent paired at another homeserver for the same Matrix user',
      userId: '@studio.agent:example.org',
      status: 503,
      visible: false,
      pairedHomeserver: `${mx.getHomeserverUrl()}/other`,
    },
    { kind: 'local agent', userId: '@mindroom_studio:example.org', status: 503, visible: true },
    { kind: 'human-only DM', userId: '@room_member:example.org', status: 503, visible: false },
  ])(
    'shows the Mac Access header action for $kind (HTTP $status): $visible',
    async ({ userId, status, visible, pairedHomeserver }) => {
      clearAgentOwnershipCache();
      const previousMembers = state.members;
      state.members = [
        { userId: state.userId, name: 'Viewer', membership: 'join' },
        { userId, name: 'Room member', membership: 'join' },
      ];
      const provisioningRequest = vi.fn(async ({ url }: { url: string }) => ({
        ok: true,
        value: url.endsWith('/owned-agents')
          ? {
              status,
              text:
                status === 200
                  ? JSON.stringify({ owned_agents: [{ user_id: userId, agent_name: 'studio' }] })
                  : '',
            }
          : { status: 404, text: '' },
      }));
      const accountKey = pairedHomeserver && desktopAccountKey(pairedHomeserver, state.userId);
      vi.stubGlobal('mindroomDesktop', {
        desktopAccess: {
          status: async () => ({
            ok: true,
            value: {
              accounts: accountKey
                ? {
                    [accountKey]: {
                      accountKey,
                      homeserver: pairedHomeserver,
                      userId: state.userId,
                      consent: {},
                      status: {
                        config: {
                          controllers: [
                            {
                              controller_key: 'paired-controller',
                              user_id: userId,
                              allowed_requester_ids: [state.userId],
                              allowed_agent_names: ['studio'],
                            },
                          ],
                        },
                        bridge: { state: 'control' },
                      },
                    },
                  }
                : {},
            },
          }),
        },
        onShellEvent: () => () => undefined,
        provisioningRequest,
      });
      try {
        await renderRoom();
        expect(provisioningRequest).toHaveBeenCalledTimes(2);
        await waitFor(() => expect(state.view?.canGiveMacAccess).toBe(visible));
        expect(state.view?.macAccessActive).toBe(pairedHomeserver === mx.getHomeserverUrl());
        if (visible) {
          act(() => state.view?.onOpenMacAccess?.());
          expect(store.get(desktopAccessModalAtom)).toEqual({ roomId: room.roomId });
        }
      } finally {
        state.members = previousMembers;
        store.set(desktopAccessModalAtom, null);
        clearAgentOwnershipCache();
      }
    }
  );

  it.each(
    PANELS.flatMap((first) =>
      PANELS.filter((then) => then !== first).map((then) => ({ first, then }))
    )
  )('$then takes the side panel from $first', async ({ first, then }) => {
    await renderRoom();
    await open(first);
    expect(isOpen(first)).toBe(true);
    expect(shown()).toEqual([first]);

    await open(then);
    expect(isOpen(then)).toBe(true);
    expect(shown()).toEqual([then]);
    if (first === 'members' && MEMBERS_YIELD_TO.includes(then)) {
      // The members stay open behind the call or its transcript and come back when it closes.
      expect(store.get(membersOpenAtom)).toBe(false);
      await act(async () => {
        store.set(callPanelRoomAtom, undefined);
        closeTranscriptPanel(store, room.roomId);
      });
      expect(shown()).toEqual(['members']);
    } else {
      expect(isOpen(first)).toBe(false);
    }
  });

  it('leaves the call to the floating window on desktop, and shows it on phones and docked', async () => {
    await setCallMode('floating');
    await renderRoom();
    await open('canvas');
    await open('call');
    expect(isOpen('canvas')).toBe(true);
    expect(shown()).toEqual(['canvas']);

    // Docking the window shows the call here, in place of the canvas; floating again gives the
    // side panel back to the conversation.
    await setCallMode('docked');
    expect(shown()).toEqual(['call']);
    expect(isOpen('canvas')).toBe(false);
    await setCallMode('floating');
    expect(shown()).toEqual([]);
    cleanup();

    await renderRoom(ScreenSize.Mobile);
    expect(shown()).toEqual(['call']);
  });

  it('unfolds a call request once even if the composer takes focus before the room shows', async () => {
    const showRoom = await renderRoom();
    await open('call');
    const fold = () =>
      act(() => screen.getByRole('button', { name: 'Fold Call to the edge' }).click());
    const unfold = () => screen.queryByRole('button', { name: 'Unfold Call' });
    fold();
    expect(unfold()).not.toBeNull();

    await showRoom('!other:example.org');
    const callState = { phase: 'connected', microphone: true, participants: [] };
    const call = {
      kind: 'agent',
      origin: { roomId: room.roomId, threadId: '$thread' },
      call: {
        room,
        subscribe: () => () => undefined,
        getState: () => callState,
      },
    } as unknown as ActiveCall;
    function ReturnShortcut() {
      const { openHome } = useActiveCallShortcut(call);
      return (
        <button type="button" onClick={(event) => openHome(event.currentTarget)}>
          Return
        </button>
      );
    }
    act(() => store.set(activeCallAtom, call));
    render(<ReturnShortcut />);
    fireEvent.click(screen.getByRole('button', { name: 'Return' }));
    // The person can move the focus before the room consumes the unfold request.
    screen.getByRole('textbox', { name: 'Message' }).focus();
    expect(store.get(focusHandOffAtom)).toBeUndefined();
    await showRoom(room.roomId);
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Message' }));
    expect(shown()).toEqual(['call']);
    expect(unfold()).toBeNull();
    expect(store.get(callPanelRequestAtom)).toBeUndefined();

    fold();
    act(() => store.set(callPanelRequestAtom, { roomId: room.roomId }));
    expect(unfold()).toBeNull();
    expect(store.get(callPanelRequestAtom)).toBeUndefined();
  });

  it('discards a call request if the call panel has since been closed', async () => {
    await renderRoom();
    await open('transcript');
    act(() => store.set(callPanelRequestAtom, { roomId: room.roomId }));
    expect(shown()).toEqual(['transcript']);
    expect(store.get(callPanelRequestAtom)).toBeUndefined();
  });

  it('renders again when the call docks or floats, not when the floating window moves', async () => {
    await setCallMode('floating');
    await renderRoom();
    await open('call');
    const before = state.viewRenders;
    const rect = { x: 100, y: 100, width: 400, height: 480 };
    await act(async () => store.set(getCallWindowSettingsAtom(ALICE), { mode: 'floating', rect }));
    expect(state.viewRenders).toBe(before);
    await setCallMode('docked');
    expect(state.viewRenders).toBeGreaterThan(before);
  });

  it('keeps the members beside the conversation while the call floats', async () => {
    await setCallMode('floating');
    await renderRoom(ScreenSize.Tablet);
    await open('members');
    await open('call');
    expect(shown()).toEqual(['members']);
  });

  it.each(['computer', 'canvas', 'members'] as const)(
    'leaves the floating call window open while %s opens in its room',
    async (other) => {
      await setCallMode('floating');
      await renderRoom();
      await open('call');
      await open(other);
      expect(shown()).toEqual([other]);
      expect(isOpen('call')).toBe(true);
    }
  );

  it("leaves the floating call window open while a plugin's panel opens in its room, and while it closes", async () => {
    await setCallMode('floating');
    await renderRoom();
    await open('call');
    await act(async () => state.view?.onPanelToggle?.('notes/panel'));
    expect(notes()).not.toBeNull();
    expect(isOpen('call')).toBe(true);
    await act(async () => state.view?.onPanelToggle?.('notes/panel'));
    expect(notes()).toBeNull();
    expect(isOpen('call')).toBe(true);
  });

  it.each(['canvas', 'call', 'transcript', 'subagents', 'members'] as const)(
    "an agent's request for the computer takes the side panel from %s",
    async (first) => {
      await renderRoom();
      await open(first);
      await agentRequest('show_computer');
      expect(isOpen('computer')).toBe(true);
      expect(shown()).toEqual(['computer']);
      expect(isOpen(first)).toBe(false);
    }
  );

  it.each(['bound', 'unbound', 'departed'] as const)(
    'holds a cold Computer handoff only until its published server decision: %s',
    async (outcome) => {
      state.config = { mindroom: { ...state.config.mindroom, computers: {} } };
      state.servers = [
        {
          agentUserId: '@mindroom_helper:example.org',
          apiUrl: 'https://helper.example.org',
          computer: true,
          ts: 1,
        },
      ];
      state.checkingOpenIdBinding = true;
      state.routeState = destinationVisitState('room', 'in-place', 'visit');
      const request = {
        destination: 'room/panel/computer',
        params: { agent: '@mindroom_helper:example.org' },
      };
      const destination = resolveDestination(request.destination, request.params);
      if (!destination.ok) throw new Error(destination.code);
      const handoff = {
        visitId: 'visit',
        roomId: room.roomId,
        threadId: '$thread',
        request,
        destination,
      };
      store.set(pendingRoomDestinationAtom, handoff);
      const showRoom = await renderRoom();
      expect(store.get(pendingRoomDestinationAtom)).toBe(handoff);
      expect(store.get(destinationNoticeAtom)).toBeUndefined();
      expect(shown()).not.toContain('computer');
      state.checkingOpenIdBinding = false;
      state.bindsOpenIdTokens = outcome !== 'unbound';
      if (outcome === 'departed') state.routeState = undefined;
      await showRoom(room.roomId, state.threadId);
      expect(shown().includes('computer')).toBe(outcome === 'bound');
      expect(store.get(destinationNoticeAtom)).toBe(
        outcome === 'unbound' ? 'unavailable' : undefined
      );
    }
  );

  it.each(['found', 'failed', 'disabled'] as const)(
    'settles a named Computer link when lazy membership matters: %s',
    async (outcome) => {
      const helper = state.members.find(({ userId }) => userId === '@mindroom_helper:example.org')!;
      const cached = { ...helper, userId: '@mindroom_cached:example.org' };
      const previousMembers = state.members;
      state.members = previousMembers.filter((member) => member !== helper).concat(cached);
      state.routeState = destinationVisitState('room', 'in-place', 'visit');
      const loaded = vi.spyOn(room, 'membersLoaded').mockReturnValue(false);
      let finish!: (loaded: boolean) => void;
      let fail!: (error: Error) => void;
      const load = vi.spyOn(room, 'loadMembersIfNeeded').mockImplementation(
        () =>
          new Promise((resolve, reject) => {
            finish = resolve;
            fail = reject;
          })
      );
      if (outcome === 'disabled') store.set(getComputerServicePreferenceAtom(ALICE), '');
      const request = { destination: 'room/panel/computer', params: { agent: helper.userId } };
      const destination = resolveDestination(request.destination, request.params);
      if (!destination.ok) throw new Error(destination.code);
      const handoff = {
        visitId: 'visit',
        roomId: room.roomId,
        threadId: '$thread',
        request,
        destination,
      };
      store.set(pendingRoomDestinationAtom, handoff);
      try {
        const showRoom = await renderRoom();
        if (outcome === 'disabled') {
          expect(load).not.toHaveBeenCalled();
        } else {
          expect(store.get(pendingRoomDestinationAtom)).toBe(handoff);
          expect(store.get(destinationNoticeAtom)).toBeUndefined();
          expect(shown()).not.toContain('computer');
          if (outcome === 'found') {
            state.members = previousMembers;
            loaded.mockReturnValue(true);
            await act(async () => finish(true));
            await showRoom(room.roomId, state.threadId);
          } else await act(async () => fail(new Error('members unavailable')));
        }
        expect(shown().includes('computer')).toBe(outcome === 'found');
        expect(store.get(destinationNoticeAtom)).toBe(
          outcome === 'found' ? undefined : 'unavailable'
        );
        expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
      } finally {
        state.members = previousMembers;
      }
    }
  );

  it.each(['canvas', 'call', 'members'] as const)(
    "an agent's request for its published computer leaves %s open while computers are off here",
    async (first) => {
      // The agent publishes its server with a computer; no deployment server is configured.
      state.config = { mindroom: { ...state.config.mindroom, computers: {} } };
      state.bindsOpenIdTokens = true;
      state.servers = [
        {
          agentUserId: '@mindroom_helper:example.org',
          apiUrl: 'https://helper.example.org',
          computer: true,
          ts: 1,
        },
      ];
      await renderRoom();
      await open(first);
      await agentRequest('show_computer');
      expect(shown()).toEqual(['computer']);
      await open(first);

      // Turned off in this device's settings.
      await act(async () => store.set(getComputerServicePreferenceAtom(ALICE), ''));
      await agentRequest('show_computer');
      expect(isOpen(first)).toBe(true);
      expect(isOpen('computer')).toBe(false);
      expect(shown()).toEqual([first]);
    }
  );

  it('toggles the members from the header by the same rule, even behind the call', async () => {
    await renderRoom();
    await open('computer');
    await act(async () => state.view?.onPanelToggle?.('members'));
    expect(isOpen('computer')).toBe(false);
    expect(shown()).toEqual(['members']);
    expect(state.view?.shownPanel).toBe('members');

    await open('call');
    expect(shown()).toEqual(['call']);
    await act(async () => state.view?.onPanelToggle?.('members'));
    expect(isOpen('call')).toBe(false);
    expect(shown()).toEqual(['members']);

    await act(async () => state.view?.onPanelToggle?.('members'));
    expect(isOpen('members')).toBe(false);
    expect(shown()).toEqual([]);
  });

  it('toggles the sub-agents from the header by the same rule, and closes them from their panel', async () => {
    await renderRoom();
    await open('members');
    await act(async () => state.view?.onPanelToggle?.('subagents'));
    expect(isOpen('members')).toBe(false);
    expect(shown()).toEqual(['subagents']);
    expect(state.view?.shownPanel).toBe('subagents');

    await act(async () => state.view?.onPanelToggle?.('subagents'));
    expect(isOpen('subagents')).toBe(false);
    expect(shown()).toEqual([]);

    await act(async () => state.view?.onPanelToggle?.('subagents'));
    await act(async () => screen.getByRole('button', { name: 'Close the sub-agents' }).click());
    expect(isOpen('subagents')).toBe(false);
    expect(shown()).toEqual([]);
  });

  it("shows the live transcript in the call panel's place, and the call again when it closes", async () => {
    await renderRoom();
    await open('call');
    await open('transcript');
    expect(isOpen('call')).toBe(false);
    expect(shown()).toEqual(['transcript']);

    await act(async () => closeTranscriptPanel(store, room.roomId));
    expect(isOpen('transcript')).toBe(false);
    expect(shown()).toEqual(['call']);
  });

  it("lets another panel take the live transcript's place for good", async () => {
    await renderRoom();
    await open('call');
    await open('transcript');
    await open('canvas');
    expect(shown()).toEqual(['canvas']);
    expect(isOpen('transcript')).toBe(false);
    expect(isOpen('call')).toBe(false);
  });

  const notes = () => screen.queryByRole('region', { name: 'Notes' });

  it('consumes navigation requests in the current room or after a cross-room handoff, once', async () => {
    const showRoom = await renderRoom();
    const other = '!other:example.org';
    const requestPanel = (roomId: string, request: unknown) =>
      act(() => store.set(pendingRoomDestinationAtom, { roomId, id: 'notes/panel', request }));
    await open('members');
    requestPanel(room.roomId, 'same room');
    expect(isOpen('members')).toBe(false);
    expect(notes()?.textContent).toContain('Notes request "same room"');
    expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();

    fireEvent.click(screen.getByRole('button', { name: 'Fold Notes to the edge' }));
    expect(screen.queryByRole('button', { name: 'Unfold Notes' })).not.toBeNull();
    requestPanel(room.roomId, 'same room');
    expect(screen.queryByRole('button', { name: 'Unfold Notes' })).toBeNull();

    requestPanel(other, 'other room');
    expect(notes()?.textContent).toContain('Notes request "same room"');
    expect(store.get(pendingRoomDestinationAtom)?.roomId).toBe(other);
    await showRoom(other);
    expect(notes()?.textContent).toContain('Notes request "other room"');
    expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: 'Close Notes' }));
    await showRoom(room.roomId);
    await showRoom(other);
    expect(notes()).toBeNull();
    cleanup();
    await renderRoom();
    expect(notes()).toBeNull();
  });

  function RootCard() {
    const thread = useContext(PluginPanelControlsContext)?.thread;
    const openBeside = useRoomSidePanel('notes', 'panel')?.openBesideThread;
    useEffect(() => {
      if (thread) openBeside?.(thread, `root of ${thread}`);
    }, [openBeside, thread]);
    return null;
  }

  it('keeps the explicit request when same-room navigation shows a thread with an auto-opening root', async () => {
    state.inView = <RootCard />;
    state.threadId = null;
    const showRoom = await renderRoom();
    act(() =>
      store.set(pendingRoomDestinationAtom, {
        roomId: room.roomId,
        threadId: '$thread',
        id: 'notes/panel',
        request: 'explicit',
      })
    );
    // The request waits for the route to commit.
    expect(store.get(pendingRoomDestinationAtom)).toMatchObject({ threadId: '$thread' });
    expect(notes()).toBeNull();
    await showRoom(room.roomId, '$thread');
    expect(notes()?.textContent).toContain('Notes request "explicit"');

    await showRoom(room.roomId, '$other');
    expect(notes()?.textContent).toContain('Notes request "root of $other"');
    await showRoom(room.roomId, null);
    await showRoom(room.roomId, '$thread');
    expect(notes()?.textContent).toContain('Notes request "explicit"');
  });

  it.each(['missing/panel', 'broken/panel', 'workflow'])(
    'lets the root open beside a thread whose handoff %s is unavailable',
    async (id) => {
      state.config = { ...state.config, plugins: { broken: { enabled: false } } } as ClientConfig;
      state.inView = <RootCard />;
      state.threadId = null;
      const showRoom = await renderRoom();
      act(() =>
        store.set(pendingRoomDestinationAtom, { roomId: room.roomId, threadId: '$thread', id })
      );
      await showRoom(room.roomId, '$thread');
      expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
      expect(screen.getByText('Notes request "root of $thread"')).toBeTruthy();
    }
  );

  it.each(['notes/panel', 'notes/board'])(
    'opens explicit %s without mounting a remembered panel or request first',
    async (id) => {
      signIn();
      await renderRoom();
      await act(async () => state.view?.onPanelToggle?.('notes/board'));
      expect(boardMounted).toHaveBeenCalledWith(undefined);
      expect(Object.keys(localStorage).some((key) => key.includes(':side-panel/'))).toBe(true);
      reload();
      boardMounted.mockClear();

      store.set(pendingRoomDestinationAtom, { roomId: room.roomId, id, request: 'new' });
      await renderRoom();
      expect(state.view?.shownPanel).toBe(id);
      expect(boardMounted.mock.calls).toEqual(id === 'notes/board' ? [['new']] : []);

      act(() =>
        store.set(pendingRoomDestinationAtom, { roomId: room.roomId, id: 'missing/panel' })
      );
      expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
      expect(state.view?.shownPanel).toBe(id);
    }
  );

  it('drops unmatched, unknown and disabled panel requests without opening a panel', async () => {
    const other = '!other:example.org';
    state.config = { ...state.config, plugins: { notes: { enabled: false } } } as ClientConfig;
    store.set(pendingRoomDestinationAtom, { roomId: other, id: 'broken/panel' });
    const showRoom = await renderRoom();
    expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
    await showRoom(other);
    for (const id of ['notes/panel', 'missing/panel']) {
      act(() => store.set(pendingRoomDestinationAtom, { roomId: other, id }));
      expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
    }
    expect(screen.queryByRole('region', { name: /Notes|Broken/ })).toBeNull();
  });

  it.each(PANELS)(
    "a plugin's panel takes the side panel from %s, and gives it back",
    async (core) => {
      await renderRoom();
      await open(core);
      await act(async () => state.view?.onPanelToggle?.('notes/panel'));
      expect(notes()).not.toBeNull();
      expect(screen.getByText(`Notes of ${room.roomId}`)).toBeTruthy();
      expect(state.view?.shownPanel).toBe('notes/panel');
      expect(isOpen(core)).toBe(false);
      expect(shown()).toEqual([]);

      await open(core);
      expect(notes()).toBeNull();
      expect(shown()).toEqual([core]);
    }
  );

  it("closes a plugin's panel from its Close button and from the header", async () => {
    await renderRoom();
    await act(async () => state.view?.onPanelToggle?.('notes/panel'));
    await act(async () => screen.getByRole('button', { name: 'Close Notes' }).click());
    expect(notes()).toBeNull();

    await act(async () => state.view?.onPanelToggle?.('notes/panel'));
    expect(notes()).not.toBeNull();
    await act(async () => state.view?.onPanelToggle?.('notes/panel'));
    expect(notes()).toBeNull();
  });

  it("keeps a plugin's panel with the room it was opened in", async () => {
    const showRoom = await renderRoom();
    await act(async () => state.view?.onPanelToggle?.('notes/panel'));
    await showRoom('!other:example.org');
    expect(notes()).toBeNull();
    expect(state.view?.shownPanel).toBeUndefined();
    await showRoom(room.roomId);
    expect(notes()).not.toBeNull();
  });

  /** What the plugin's code in the conversation gets for each of its panels. */
  const controls: Record<string, RoomSidePanelControl | undefined> = {};
  function Card({ panel }: { panel: string }) {
    controls[panel] = useRoomSidePanel('notes', panel);
    return null;
  }
  const withCards = () => {
    state.inView = ['panel', 'board', 'missing'].map((panel) => <Card key={panel} panel={panel} />);
  };
  const board = () => screen.queryByRole('region', { name: 'Board' });
  function PanelDestinationLink({ path, label }: { path: string; label: string }) {
    const { openHref } = useDestinationNavigator();
    return (
      <OpenDestinationLinkContext value={{ open: openHref }}>
        <CheckedMessageLink href={`mindroom://ui/room/panel/${path}`}>{label}</CheckedMessageLink>
      </OpenDestinationLinkContext>
    );
  }
  const rememberedPanelKey = `mindroom.plugin:${encodeURIComponent(
    ALICE
  )}/:side-panel/conversations`;
  const threadKey = conversationKey(room.roomId, '$thread');
  const threadPanel = () => store.get(conversationPanelsAtom)[threadKey];
  const savedPanel = (id: string, request?: unknown) =>
    JSON.stringify([[threadKey, { id, request }]]);
  const reload = () => {
    cleanup();
    store.set(conversationPanelsAtom, {});
  };
  /** Stores Alice's login in this browser, without which nothing is remembered for her. */
  const signIn = () =>
    putSession({
      baseUrl: 'https://example.org',
      userId: '@alice:example.org',
      deviceId: 'ROOMTEST',
      accessToken: 'room-test',
    });

  it.each([
    ['live', 'local'],
    ['restored', 'local'],
    ['live', 'presentation'],
    ['restored', 'presentation'],
    ['live', 'no'],
    ['restored', 'no'],
  ] as const)('re-enables a %s panel after %s replacement while disabled', async (source, mode) => {
    signIn();
    withCards();
    let showRoom = await renderRoom();
    await act(async () => controls.board?.open('kept'));
    if (source === 'restored') {
      reload();
      showRoom = await renderRoom();
      expect(threadPanel()).toBeUndefined();
    } else expect(threadPanel()).toMatchObject({ id: 'notes/board' });
    expect(board()?.textContent).toContain('Board request "kept"');

    const enabled = state.config;
    state.config = { ...enabled, plugins: { notes: { enabled: false } } } as ClientConfig;
    await showRoom(room.roomId);
    expect(board()).toBeNull();

    if (mode === 'local') {
      await act(async () => state.view?.onPanelToggle?.('subagents'));
      expect(state.view?.shownPanel).toBe('subagents');
      expect(localStorage.getItem(rememberedPanelKey)).toBeNull();
    } else if (mode === 'presentation') {
      await agentRequest('open_panel', { panel: 'members' });
      expect(state.view?.shownPanel).toBe('members');
    }

    state.config = enabled;
    await showRoom(room.roomId);
    if (mode === 'local') {
      expect(state.view?.shownPanel).toBe('subagents');
      expect(board()).toBeNull();
      expect(threadPanel()).toBeNull();
    } else {
      expect(board()?.textContent).toContain('Board request "kept"');
      expect(localStorage.getItem(rememberedPanelKey)).toBe(savedPanel('notes/board', 'kept'));
    }
  });

  it.each(['opens', 'closes', 'replaces'] as const)(
    'leaves the first tab alone on rerender when the second tab %s its remembered panel',
    async (action) => {
      signIn();
      withCards();
      const original = 'Board request "original"';
      const changed = 'Board request "other tab"';
      if (action !== 'opens')
        localStorage.setItem(rememberedPanelKey, savedPanel('notes/board', 'original'));
      const firstTab = await renderRoom();
      await renderRoom(ScreenSize.Desktop, createStore());
      const requests = () =>
        screen.queryAllByText(/^Board request /).map((node) => node.textContent);
      expect(requests()).toEqual(action === 'opens' ? [] : [original, original]);

      await act(async () => {
        if (action === 'closes') controls.board?.close();
        else controls.board?.open('other tab');
      });
      const expected =
        action === 'opens' ? [changed] : action === 'closes' ? [original] : [original, changed];
      expect(requests()).toEqual(expected);
      await firstTab(room.roomId);
      expect(requests()).toEqual(expected);
    }
  );

  it('ignores a plugin close saved by a conversation that no longer shows', async () => {
    signIn();
    withCards();
    const showRoom = await renderRoom();
    await act(async () => controls.board?.open('first'));
    const lateClose = controls.board!.close;
    await showRoom(room.roomId, '$other');
    await act(async () => controls.board?.open('second'));
    await act(async () => lateClose());
    expect(screen.getByText('Board request "second"')).toBeTruthy();
    await showRoom(room.roomId, '$thread');
    expect(screen.getByText('Board request "first"')).toBeTruthy();
  });

  it('uncovers a linked thread on a phone and restores the previous panel on Back', async () => {
    const actualRouter = await vi.importActual<typeof router>('react-router-dom');
    const actualNavigation = await vi.importActual<typeof roomNavigation>(
      '../navigation/useRoomNavigate'
    );
    vi.spyOn(router, 'useLocation').mockImplementation(actualRouter.useLocation);
    vi.spyOn(router, 'useSearchParams').mockImplementation(actualRouter.useSearchParams);
    vi.spyOn(router, 'useNavigationType').mockImplementation(actualRouter.useNavigationType);
    vi.spyOn(roomNavigation, 'useRoomNavigate').mockImplementation(
      actualNavigation.useRoomNavigate
    );

    function LinkedThread() {
      const { navigateRoomThread } = useSdkRoomNavigate();
      const [query] = router.useSearchParams();
      const target = query.get('threadId') === '$thread' ? '$other' : '$thread';
      const open = (panelId?: string) =>
        navigateRoomThread(room.roomId, target, {
          sidePanel: panelId ? { pluginId: 'notes', panelId, request: 'linked' } : undefined,
        });
      return (
        <>
          <button type="button" onClick={() => open()}>
            Open linked thread
          </button>
          <button type="button" onClick={() => open('board')}>
            Open with its board
          </button>
          <button type="button" onClick={() => open('gone')}>
            Open with a panel that is gone
          </button>
        </>
      );
    }
    function RouteControls() {
      const navigate = router.useNavigate();
      const [query] = router.useSearchParams();
      return (
        <button type="button" onClick={() => void navigate(-1)}>
          Back from {query.get('threadId')}
        </button>
      );
    }

    signIn();
    state.inBoard = <LinkedThread />;
    const { Room } = await import('./Room');
    await act(async () =>
      render(
        <router.MemoryRouter
          initialEntries={[`/home/${encodeURIComponent(room.roomId)}?threadId=$thread`]}
        >
          <ScreenSizeProvider value={ScreenSize.Mobile}>
            <DestinationTestProvider>
              <RouteControls />
              <Room />
            </DestinationTestProvider>
          </ScreenSizeProvider>
        </router.MemoryRouter>
      )
    );
    await act(async () => state.view?.onPanelToggle?.('notes/board'));
    expect(board()).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open linked thread' }));
    expect(screen.getByRole('button', { name: 'Back from $other' })).toBeTruthy();
    expect(board()).toBeNull();
    await act(async () => state.view?.onPanelToggle?.('notes/board'));
    fireEvent.click(screen.getByRole('button', { name: 'Open linked thread' }));
    expect(screen.getByRole('button', { name: 'Back from $thread' })).toBeTruthy();
    expect(board()).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Back from $thread' }));
    expect(screen.getByRole('button', { name: 'Back from $other' })).toBeTruthy();
    expect(board()).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Open with its board' }));
    expect(screen.getByRole('button', { name: 'Back from $thread' })).toBeTruthy();
    expect(screen.getByText('Board request "linked"')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open with a panel that is gone' }));
    expect(screen.getByRole('button', { name: 'Back from $other' })).toBeTruthy();
    expect(board()).toBeNull();
  });

  it('remembers an SDK linked-thread opening, but not a UI destination presentation', async () => {
    function LinkedThread() {
      const { navigateRoomThread: sdkNavigate } = useSdkRoomNavigate();
      return (
        <button
          type="button"
          onClick={() =>
            sdkNavigate(room.roomId, '$other', {
              sidePanel: { pluginId: 'notes', panelId: 'board', request: 'my selection' },
            })
          }
        >
          Open linked thread
        </button>
      );
    }

    signIn();
    state.inView = <LinkedThread />;
    const showRoom = await renderRoom();
    fireEvent.click(screen.getByRole('button', { name: 'Open linked thread' }));
    expect(board()).toBeNull();
    await showRoom(room.roomId, '$other');
    expect(board()?.textContent).toContain('Board request "my selection"');

    state.inView = <PanelDestinationLink path="plugin/notes/board" label="Open Board" />;
    await showRoom(room.roomId, '$elsewhere');
    fireEvent.click(screen.getByRole('link', { name: 'Open Board' }));
    expect(board()).not.toBeNull();
    cleanup();

    const showFreshRoom = await renderRoom(ScreenSize.Desktop, createStore());
    expect(board()).toBeNull();
    await showFreshRoom(room.roomId, '$other');
    expect(board()?.textContent).toContain('Board request "my selection"');
    await showFreshRoom(room.roomId, '$thread');
    expect(board()).toBeNull();
  });

  const openLocalCanvas = (id: string) => {
    state.loadedEvents.set(
      id,
      makeUiEvent(
        { action: 'show_canvas', canvas: { title: 'Choose', html: '<p></p>' } },
        { event_id: id }
      )
    );
    state.view?.onCanvasOpen?.(id);
  };
  const workflowJobs = (
    jobs: ReadonlyArray<{ run: string; thread: string | null }>,
    sender = '@mindroom_helper:example.org'
  ) =>
    new MatrixEvent({
      type: MINDROOM_BACKGROUND_JOBS_EVENT,
      sender,
      state_key: sender,
      room_id: room.roomId,
      content: {
        jobs: jobs.map(({ run, thread }) => ({
          job_id: `job-${run}`,
          thread_id: thread,
          kind: 'workflow',
          tool: 'workflow',
          status: 'running',
          started_at: '2026-12-01T00:00:00Z',
          workflow: run,
        })),
      },
    });

  it.each(['subagents', 'workflow', 'call', 'transcript', 'canvas'] as const)(
    'forgets a remembered plugin on a local %s opening',
    async (panel) => {
      signIn();
      withCards();
      await renderRoom();
      await act(async () => controls.board?.open('kept'));
      expect(localStorage.getItem(rememberedPanelKey)).not.toBeNull();
      await act(async () => store.set(membersOpenAtom, true));

      await act(async () => {
        if (panel === 'workflow')
          openJobPanel(store, 'workflow', room.roomId, '$thread', 'wf-local');
        else if (panel === 'subagents')
          openJobPanel(store, 'subagents', room.roomId, '$thread', 'del-local');
        else if (panel === 'canvas') openLocalCanvas('$local-canvas');
        else if (panel === 'transcript') openTranscriptPanel(store, room.roomId);
        else store.set(callPanelRoomAtom, room.roomId);
      });
      expect(state.view?.shownPanel).toBe(panel);
      expect(localStorage.getItem(rememberedPanelKey)).toBeNull();
      const keepsMembers = panel === 'call' || panel === 'transcript';
      if (keepsMembers) expect(threadPanel()).toBeNull();
      expect(store.get(membersOpenAtom)).toBe(keepsMembers);
    }
  );

  it.each(['dock', 'resize'] as const)(
    'closes and forgets the plugin when a floating call moves into the side panel (%s)',
    async (transition) => {
      signIn();
      withCards();
      await setCallMode('floating');
      const showRoom = await renderRoom();
      await act(async () => controls.board?.open('kept'));
      await open('call');
      const saved = savedPanel('notes/board', 'kept');
      expect(screen.getByText('Board request "kept"')).toBeTruthy();
      expect(localStorage.getItem(rememberedPanelKey)).toBe(saved);

      if (transition === 'dock') await setCallMode('docked');
      else await showRoom(room.roomId, '$thread', ScreenSize.Mobile);
      expect(state.view?.shownPanel).toBe('call');
      expect(threadPanel()).toBeNull();
      expect(localStorage.getItem(rememberedPanelKey)).toBeNull();
    }
  );

  it.each(['call', 'transcript'] as const)(
    'closes and forgets the plugin when returning to a room where a %s opened',
    async (panel) => {
      signIn();
      withCards();
      const showRoom = await renderRoom();
      await act(async () => controls.board?.open('kept'));
      await showRoom('!other:example.org');
      await open(panel);
      const saved = savedPanel('notes/board', 'kept');
      expect(localStorage.getItem(rememberedPanelKey)).toBe(saved);

      await showRoom(room.roomId, '$thread');
      expect(state.view?.shownPanel).toBe(panel);
      expect(threadPanel()).toBeNull();
      expect(localStorage.getItem(rememberedPanelKey)).toBeNull();
    }
  );

  it('keeps the saved choice when the call opens in a paused pane', async () => {
    signIn();
    withCards();
    const showRoom = await renderRoom();
    await act(async () => controls.board?.open('kept'));
    const panel = threadPanel();
    expect(panel).toMatchObject({ kind: 'plugin', id: 'notes/board', request: 'kept' });
    await showRoom(room.roomId, '$thread', ScreenSize.Desktop, true);
    await open('call');
    const saved = savedPanel('notes/board', 'kept');
    expect(threadPanel()).toBe(panel);
    expect(localStorage.getItem(rememberedPanelKey)).toBe(saved);

    await showRoom(room.roomId, '$thread');
    expect(state.view?.shownPanel).toBe('call');
    expect(threadPanel()).toBe(panel);
    expect(localStorage.getItem(rememberedPanelKey)).toBe(saved);
    await act(async () => store.set(callPanelRoomAtom, undefined));
    expect(screen.getByText('Board request "kept"')).toBeTruthy();
  });

  it('reopens Sub-agents through a link without applying local preferences', async () => {
    signIn();
    state.inView = <PanelDestinationLink path="subagents" label="Open job panel" />;
    await renderRoom();
    await open('subagents');
    fireEvent.click(screen.getByRole('button', { name: 'Fold Sub-agents to the edge' }));
    const saved = savedPanel('notes/board', 'kept');
    localStorage.setItem(rememberedPanelKey, saved);
    await act(async () => store.set(membersOpenAtom, true));

    fireEvent.click(screen.getByRole('link', { name: 'Open job panel' }));
    expect(state.view?.shownPanel).toBe('subagents');
    expect(localStorage.getItem(rememberedPanelKey)).toBe(saved);
    expect(store.get(membersOpenAtom)).toBe(true);
  });

  it.each(['thread reply', 'room timeline', 'Classic timeline'] as const)(
    'links to the one active workflow in the %s without changing preferences',
    async (conversation) => {
      signIn();
      const thread = conversation === 'thread reply' ? '$thread' : null;
      if (thread) {
        state.threadId = '$reply';
        state.loadedEvents.set('$reply', makeUiEvent({}, { event_id: '$reply' }));
      } else {
        state.threadId = null;
        const session = createSessionId(mx.getHomeserverUrl(), state.userId);
        store.set(
          roomViewModeAtomFamily(session, room.roomId),
          conversation === 'Classic timeline' ? 'classic' : 'threaded'
        );
      }
      state.inView = [
        <Card key="board" panel="board" />,
        <PanelDestinationLink key="link" path="workflow" label="Open job panel" />,
      ];
      await renderRoom();
      await act(async () => controls.board?.open('kept'));
      const saved = localStorage.getItem(rememberedPanelKey);
      expect(saved).not.toBeNull();
      await act(async () => store.set(membersOpenAtom, true));

      // A state event may land without a Room rerender before the link is clicked.
      state.jobEvents = [
        workflowJobs([
          { run: 'wf-other', thread: '$other' },
          { run: 'wf-exact', thread },
        ]),
        workflowJobs([{ run: 'wf-untrusted', thread }], '@not_an_agent:example.org'),
      ];
      fireEvent.click(screen.getByRole('link', { name: 'Open job panel' }));
      expect(screen.getByText('Graph of wf-exact').dataset.threadId).toBe(JSON.stringify(thread));
      expect(store.get(conversationPanelsAtom)[conversationKey(room.roomId, thread)]).toMatchObject(
        { kind: 'workflow', run: 'wf-exact', threadId: thread }
      );
      expect(localStorage.getItem(rememberedPanelKey)).toBe(saved);
      expect(store.get(membersOpenAtom)).toBe(true);
      expect(navigateRoom).not.toHaveBeenCalled();
      expect(navigateRoomThread).not.toHaveBeenCalled();
    }
  );

  it('opens a pending Workflow over a docked call once its thread loads', async () => {
    const thread = '$loading';
    const request = {
      destination: 'room/panel/workflow',
      params: { room: room.roomId, thread },
    };
    const destination = resolveDestination(request.destination, request.params);
    if (!destination.ok) throw new Error(destination.code);
    state.threadId = thread;
    state.routeState = destinationVisitState('room', 'in-place', 'visit');
    state.jobEvents = [workflowJobs([{ run: 'wf-ready', thread }])];
    store.set(callPanelRoomAtom, room.roomId);
    store.set(pendingRoomDestinationAtom, {
      visitId: 'visit',
      roomId: room.roomId,
      threadId: thread,
      request,
      destination,
    });

    const showRoom = await renderRoom();
    expect(shown()).toEqual(['call']);
    expect(store.get(pendingRoomDestinationAtom)).toBeDefined();

    state.loadedEvents.set(thread, new MatrixEvent({ event_id: thread, type: 'm.room.message' }));
    await showRoom(room.roomId);
    expect(screen.getByText('Graph of wf-ready')).toBeTruthy();
    expect(store.get(callPanelRoomAtom)).toBeUndefined();
    expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
  });

  it('refuses an unrelated or ambiguous linked workflow in the current thread', async () => {
    state.inView = <PanelDestinationLink path="workflow" label="Open job panel" />;
    await renderRoom();
    const click = () => fireEvent.click(screen.getByRole('link', { name: 'Open job panel' }));

    state.jobEvents = [workflowJobs([{ run: 'wf-other', thread: '$other' }])];
    click();
    expect(store.get(destinationNoticeAtom)).toBe('unavailable');
    expect(threadPanel()).toBeUndefined();

    state.jobEvents = [
      workflowJobs([
        { run: 'wf-first', thread: '$thread' },
        { run: 'wf-second', thread: '$thread' },
      ]),
    ];
    click();
    expect(threadPanel()).toBeUndefined();
    expect(navigateRoomThread).not.toHaveBeenCalled();
  });

  function attachmentControls() {
    let dock: React.ContextType<typeof AttachmentDockContext>;
    const existing = state.inView;
    function ReadDock() {
      dock = useContext(AttachmentDockContext);
      return existing;
    }
    state.inView = <ReadDock />;
    return () => dock;
  }
  const attachment = (roomId: string) =>
    describeAttachment(
      {
        url: 'mxc://example.org/fixture',
        mimeType: 'text/plain',
        owner: { roomId, eventId: '$fixture', revisionTs: 0 },
      },
      'text',
      'fixture.txt'
    );
  const attachments = () => screen.queryByTestId('resizable-attachments-panel');

  it.each([
    ['workflow', 'wf-other'],
    ['subagents', 'subagent-other'],
  ] as const)(
    'opens a %s job in its own thread, without taking the source thread panel',
    async (kind, run) => {
      withCards();
      const showRoom = await renderRoom();
      await showRoom(room.roomId, '$other');
      await act(async () => controls.panel?.open('target panel'));
      await showRoom(room.roomId, '$thread');
      await act(async () => controls.panel?.open('source panel'));
      await act(async () => openJobPanel(store, kind, room.roomId, '$other', run));
      expect(navigateRoomThread).toHaveBeenCalledExactlyOnceWith(room.roomId, '$other');
      expect(screen.getByText('Notes request "source panel"')).toBeTruthy();
      await showRoom(room.roomId, '$other');
      expect(state.view?.shownPanel).toBe(kind);
      if (kind === 'workflow') expect(screen.getByText(`Graph of ${run}`)).toBeTruthy();
      else expect(store.get(subagentsPanelAtom)?.run).toBe(run);
      await showRoom(room.roomId, '$thread');
      expect(screen.getByText('Notes request "source panel"')).toBeTruthy();
      if (kind === 'subagents') expect(store.get(subagentsPanelAtom)?.roomId).toBe(room.roomId);
    }
  );

  it('opens a job in the Classic timeline, not in the thread recording the run', async () => {
    state.threadId = null;
    const session = createSessionId(mx.getHomeserverUrl(), state.userId);
    store.set(roomViewModeAtomFamily(session, room.roomId), 'classic');
    try {
      const showRoom = await renderRoom();
      await act(async () => openJobPanel(store, 'workflow', room.roomId, '$thread', 'wf-classic'));
      expect(navigateRoomThread).not.toHaveBeenCalled();
      expect(screen.getByText('Graph of wf-classic').dataset.threadId).toBe(
        JSON.stringify('$thread')
      );
      await showRoom(room.roomId, '$thread');
      expect(screen.queryByText('Graph of wf-classic')).toBeNull();
      await showRoom(room.roomId, null);
      expect(screen.getByText('Graph of wf-classic')).toBeTruthy();
    } finally {
      store.set(roomViewModeAtomFamily(session, room.roomId), undefined);
    }
  });

  it('opens a timeline job in the room timeline without taking the open thread panel', async () => {
    withCards();
    const showRoom = await renderRoom();
    await act(async () => controls.panel?.open('thread panel'));
    await act(async () => openJobPanel(store, 'subagents', room.roomId, null, 'timeline-run'));
    expect(navigateRoom).toHaveBeenCalledExactlyOnceWith(room.roomId);
    expect(screen.getByText('Notes request "thread panel"')).toBeTruthy();
    await showRoom(room.roomId, null);
    expect(state.view?.shownPanel).toBe('subagents');
    expect(store.get(subagentsPanelAtom)?.run).toBe('timeline-run');
    await showRoom(room.roomId, '$thread');
    expect(screen.getByText('Notes request "thread panel"')).toBeTruthy();
  });

  it.each(['thread', 'room'] as const)(
    'keeps a finished workflow graph after visiting another %s and its live entry expiring',
    async (where) => {
      const showRoom = await renderRoom();
      const live = workflowFrames[0]!;
      const meta = { ...live.meta, status: 'completed', ended_at: 1795389811 };
      const frame = parseWorkflowFrame({ ...live, meta });
      const card = parseWorkflowRunCard({
        [WORKFLOW_RUN_CONTENT_KEY]: { ...meta, run: live.run, graph: live.snapshot },
      });
      if (!frame || !card) throw new Error('Invalid workflow fixture');
      const runs = getWorkflowRunStore(workflowClient());
      vi.useFakeTimers();
      try {
        runs.ingest(room.roomId, agentId, frame, Date.now());
        runs.showCard(room.roomId, agentId, card, Date.now(), '$thread');
        act(() => openJobPanel(store, 'workflow', room.roomId, '$thread', live.run));
        expect(screen.getByText('Graph with 2 nodes')).toBeTruthy();
        await showRoom(where === 'room' ? '!other:example.org' : room.roomId, '$other');
        act(() => {
          vi.advanceTimersByTime(WORKFLOW_RUN_KEPT_MS);
        });
        expect(runs.get(room.roomId, live.run)).toBeUndefined();
        // The originating card is not mounted, even back in its thread.
        await showRoom(room.roomId, '$thread');
        expect(screen.getByText('Graph with 2 nodes')).toBeTruthy();
      } finally {
        runs.clear();
        vi.useRealTimers();
      }
    }
  );

  it('drops a handoff when the next conversation is not its target', async () => {
    const showRoom = await renderRoom();
    act(() =>
      store.set(pendingRoomDestinationAtom, {
        roomId: room.roomId,
        threadId: '$other',
        id: 'notes/panel',
        request: 'abandoned',
      })
    );
    expect(notes()).toBeNull();
    await showRoom(room.roomId, '$elsewhere');
    expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
    await showRoom(room.roomId, '$other');
    expect(notes()).toBeNull();
  });

  it.each(['plugin', 'workflow', 'attachments', 'canvas'] as const)(
    'shows the %s panel only in the thread it opened in, and again on return',
    async (panel) => {
      signIn();
      withCards();
      const getDock = attachmentControls();
      const showRoom = await renderRoom();
      await act(async () => {
        if (panel === 'plugin') controls.board?.open('of the thread');
        else if (panel === 'workflow')
          openJobPanel(store, 'workflow', room.roomId, '$thread', 'wf-thread');
        else if (panel === 'attachments') getDock()?.dock(attachment(room.roomId));
        else openLocalCanvas('$thread-canvas');
      });
      const id = panel === 'plugin' ? 'notes/board' : panel;
      expect(state.view?.shownPanel).toBe(id);

      await showRoom(room.roomId, '$other');
      expect(state.view?.shownPanel).toBeUndefined();
      await showRoom(room.roomId, '$thread');
      expect(state.view?.shownPanel).toBe(id);

      await showRoom('!other:example.org', null);
      expect(state.view?.shownPanel).toBeUndefined();
      await showRoom(room.roomId, '$thread');
      expect(state.view?.shownPanel).toBe(id);
    }
  );

  it('keeps attachment tabs behind the call and transcript and shows them again when both close', async () => {
    const getDock = attachmentControls();
    await renderRoom();
    await act(async () => getDock()?.dock(attachment(room.roomId)));
    const tabId = screen.getByRole('tab', { name: 'fixture.txt' }).id;
    await open('call');
    expect(shown()).toEqual(['call']);
    expect(attachments()).toBeNull();
    await open('transcript');
    expect(shown()).toEqual(['transcript']);
    await act(async () => closeTranscriptPanel(store, room.roomId));
    expect(shown()).toEqual(['call']);
    await act(async () => store.set(callPanelRoomAtom, undefined));
    expect(screen.getByRole('tab', { name: 'fixture.txt' }).id).toBe(tabId);
  });

  const resolveReply = () => {
    state.loadedEvents.set(
      '$reply',
      new MatrixEvent({
        event_id: '$reply',
        room_id: room.roomId,
        type: 'm.room.message',
        content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$thread' } },
      })
    );
  };

  it.each(['$reply', '~pending-root'])(
    'keeps a panel when %s resolves to its root',
    async (address) => {
      withCards();
      state.threadId = address;
      const showRoom = await renderRoom();
      await act(async () => controls.panel?.open('before resolution'));
      const root = '$thread';
      if (address === '$reply') {
        resolveReply();
        await showRoom(room.roomId, address);
      } else {
        await act(async () =>
          mx.emit(RoomEvent.LocalEchoUpdated, new MatrixEvent({ event_id: root }), room, address)
        );
        await showRoom(room.roomId, root);
      }
      expect(screen.getByText('Notes request "before resolution"')).toBeTruthy();
      await showRoom(room.roomId, '$other');
      expect(notes()).toBeNull();
      await showRoom(room.roomId, root);
      expect(screen.getByText('Notes request "before resolution"')).toBeTruthy();
    }
  );

  it.each(['redaction', 'revision', 'leave'])(
    'does not return a hidden attachment after %s',
    async (reason) => {
      vi.spyOn(mx, 'getRoom').mockReturnValue(room as never);
      const getDock = attachmentControls();
      const showRoom = await renderRoom();
      const eventId = '$file';
      const revisionId = '$revision';
      const descriptor = describeAttachment(
        {
          url: 'mxc://example.org/edited',
          mimeType: 'text/plain',
          owner: { roomId: room.roomId, eventId, revisionId, revisionTs: 1 },
        },
        'text',
        'edited.txt'
      );
      await act(async () => getDock()?.dock(descriptor));
      expect(state.view?.shownPanel).toBe('attachments');
      await showRoom(room.roomId, '$other');
      expect(attachments()).toBeNull();
      await act(async () => {
        if (reason === 'leave') mx.emit(RoomEvent.MyMembership, room, 'leave');
        else
          mx.emit(
            ClientEvent.Event,
            new MatrixEvent({
              room_id: room.roomId,
              type: 'm.room.redaction',
              redacts: reason === 'revision' ? revisionId : eventId,
            })
          );
      });
      await showRoom(room.roomId, '$thread');
      expect(attachments()).toBeNull();
    }
  );

  it('arbitrates with a remembered plugin and rejects foreign or stale docks before changing panels', async () => {
    signIn();
    withCards();
    const getDock = attachmentControls();
    await renderRoom();
    await act(async () => controls.board?.open('remembered'));
    reload();
    const showRoom = await renderRoom();
    expect(board()).not.toBeNull();
    const stale = getDock();
    await act(async () => stale?.dock(attachment('!foreign:example.org')));
    expect(board()).not.toBeNull();
    expect(attachments()).toBeNull();

    await act(async () => stale?.dock(attachment(room.roomId)));
    expect(attachments()).not.toBeNull();
    expect(board()).toBeNull();
    const other = '!other:example.org';
    await showRoom(other);
    expect(attachments()).toBeNull();
    await act(async () => controls.board?.open('next room'));
    await act(async () => stale?.dock(attachment(room.roomId)));
    expect(board()).not.toBeNull();
    await showRoom(room.roomId);
    expect(board()).toBeNull();
    expect(attachments()).not.toBeNull();
  });

  it('removes the docking affordance and clears the panel when the room becomes mobile', async () => {
    const getDock = attachmentControls();
    const showRoom = await renderRoom();
    const desktopDock = getDock();
    await act(async () => desktopDock?.dock(attachment(room.roomId)));
    expect(attachments()).not.toBeNull();
    await showRoom(room.roomId, state.threadId, ScreenSize.Mobile);
    expect(getDock()).toBeUndefined();
    expect(attachments()).toBeNull();
    await act(async () => desktopDock?.dock(attachment(room.roomId)));
    await showRoom(room.roomId, state.threadId, ScreenSize.Desktop);
    expect(attachments()).toBeNull();
  });

  it("opens a plugin's panel from the plugin's code with a request, which each open replaces", async () => {
    withCards();
    await renderRoom();
    await open('computer');
    expect(controls.panel?.isOpen).toBe(false);
    await act(async () => controls.panel?.open({ note: 1 }));
    expect(isOpen('computer')).toBe(false);
    expect(screen.getByText('Notes request {"note":1}')).toBeTruthy();
    expect(controls.panel?.isOpen).toBe(true);
    expect(controls.board?.isOpen).toBe(false);

    await act(async () => controls.panel?.open({ note: 2 }));
    expect(screen.getByText('Notes request {"note":2}')).toBeTruthy();
    // Another plugin panel's close, or the open of a panel the build lacks, leaves it.
    await act(async () => controls.board?.close());
    await act(async () => controls.missing?.open('nothing'));
    expect(controls.panel?.isOpen).toBe(true);

    await act(async () => controls.panel?.close());
    expect(notes()).toBeNull();
    expect(controls.panel?.isOpen).toBe(false);
    // Its toggle opens it with no request.
    await act(async () => state.view?.onPanelToggle?.('notes/panel'));
    expect(screen.getByText(`Notes of ${room.roomId}`)).toBeTruthy();
    expect(screen.queryByText(/^Notes request/)).toBeNull();
  });

  function RoomControls() {
    roomControls = useContext(PluginPanelControlsContext);
    return null;
  }
  const withRoomControls = () => {
    state.inView = [<Card key="panel" panel="panel" />, <RoomControls key="room" />];
  };

  function SketchRootCard() {
    const thread = useContext(PluginPanelControlsContext)?.thread;
    const openBeside = useRoomSidePanel('notes', 'sketch')?.openBesideThread;
    useLayoutEffect(() => {
      if (thread) openBeside?.(thread, 'root request');
    }, [openBeside, thread]);
    return null;
  }

  it('restores an opensOverMembers plugin on a destination visit without saving a Members close', async () => {
    signIn();
    const saved = savedPanel('notes/sketch', 'kept');
    localStorage.setItem(rememberedPanelKey, saved);
    store.set(membersOpenAtom, true);
    state.inView = <RoomControls />;
    state.routeState = destinationVisitState('room', 'in-place');

    await renderRoom();
    expect(roomControls?.showsRequest('notes/sketch', 'kept')).toBe(true);
    expect(store.get(membersOpenAtom)).toBe(true);
    expect(localStorage.getItem(rememberedPanelKey)).toBe(saved);
  });

  it('lets an ordinary root card open over Members and save its request', async () => {
    signIn();
    store.set(membersOpenAtom, true);
    state.inView = [<SketchRootCard key="root" />, <RoomControls key="room" />];

    await renderRoom();
    expect(roomControls?.showsRequest('notes/sketch', 'root request')).toBe(true);
    expect(store.get(membersOpenAtom)).toBe(false);
    expect(localStorage.getItem(rememberedPanelKey)).toBe(
      savedPanel('notes/sketch', 'root request')
    );
  });

  it('keeps a saved root request when a shared visit opens its plugin target', async () => {
    signIn();
    const saved = savedPanel('notes/sketch', 'kept');
    localStorage.setItem(rememberedPanelKey, saved);
    store.set(membersOpenAtom, true);
    state.roomId = '!source:example.org';
    state.threadId = null;
    state.inView = [<SketchRootCard key="root" />, <Card key="sketch" panel="sketch" />];
    const showRoom = await renderRoom();
    const request = {
      destination: 'room/panel/plugin/notes/board',
      params: { room: room.roomId, thread: '$thread' },
    };
    const destination = resolveDestination(request.destination, request.params);
    if (!destination.ok) throw new Error(destination.code);
    store.set(pendingRoomDestinationAtom, {
      visitId: 'plugin-visit',
      roomId: room.roomId,
      threadId: '$thread',
      request,
      destination,
    });
    state.routeState = destinationVisitState('room', 'in-place', 'plugin-visit');
    await showRoom(room.roomId, '$thread');

    expect(state.view?.shownPanel).toBe('notes/board');
    expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
    expect(localStorage.getItem(rememberedPanelKey)).toBe(saved);
    expect(store.get(membersOpenAtom)).toBe(true);

    await act(async () => controls.sketch?.open('explicit SDK'));
    expect(state.view?.shownPanel).toBe('notes/sketch');
    expect(localStorage.getItem(rememberedPanelKey)).toBe(
      savedPanel('notes/sketch', 'explicit SDK')
    );
    expect(store.get(membersOpenAtom)).toBe(false);
  });

  it("tells whether a plugin's panel shows a request", async () => {
    withRoomControls();
    await renderRoom();
    expect(roomControls?.showsRequest('notes/panel', { n: 1 })).toBe(false);
    await act(async () => controls.panel?.open({ n: 1 }));
    expect(roomControls?.showsRequest('notes/panel', { n: 1 })).toBe(true);
    expect(roomControls?.showsRequest('notes/panel', { n: 2 })).toBe(false);
    expect(roomControls?.showsRequest('other/panel', { n: 1 })).toBe(false);
    // A request JSON cannot hold matches nothing.
    expect(roomControls?.showsRequest('notes/panel', { n: 1n })).toBe(false);
    // It reads the room as it is when called, so it keeps its identity.
    const held = roomControls?.showsRequest;
    await act(async () => controls.panel?.open({ n: 2 }));
    expect(roomControls?.showsRequest).toBe(held);
    expect(held?.('notes/panel', { n: 2 })).toBe(true);
    await act(async () => controls.panel?.close());
    expect(held?.('notes/panel', { n: 2 })).toBe(false);
  });

  it('a folded panel does not count as showing its request', async () => {
    withRoomControls();
    await renderRoom();
    await act(async () => controls.panel?.open({ n: 1 }));
    await act(async () => screen.getByRole('button', { name: 'Fill the room with Notes' }).click());
    expect(roomControls?.showsRequest('notes/panel', { n: 1 })).toBe(true);
    await act(async () => screen.getByRole('button', { name: 'Fold Notes to the edge' }).click());
    expect(roomControls?.showsRequest('notes/panel', { n: 1 })).toBe(false);
    await act(async () => screen.getByRole('button', { name: 'Unfold Notes' }).click());
    expect(roomControls?.showsRequest('notes/panel', { n: 1 })).toBe(true);
  });

  it("a room switch reads the new room's panel", async () => {
    withRoomControls();
    const showRoom = await renderRoom();
    await act(async () => controls.panel?.open({ n: 1 }));
    const held = roomControls?.showsRequest;
    await showRoom('!other:example.org');
    expect(roomControls?.showsRequest('notes/panel', { n: 1 })).toBe(false);
    // Nor does the room left still tell of its panel.
    expect(held?.('notes/panel', { n: 1 })).toBe(false);
  });

  it('counts each room it shows as visited, for the palette, once as it opens', async () => {
    bumpRecentRoom.mockClear();
    const showRoom = await renderRoom();
    expect(bumpRecentRoom.mock.calls).toEqual([['!room:example.org']]);
    await showRoom('!other:example.org');
    await showRoom('!other:example.org');
    expect(bumpRecentRoom.mock.calls).toEqual([['!room:example.org'], ['!other:example.org']]);
  });

  it("tells of no panel once the room's page has gone", async () => {
    withRoomControls();
    await renderRoom();
    await act(async () => controls.panel?.open({ n: 1 }));
    const held = roomControls?.showsRequest;
    expect(held?.('notes/panel', { n: 1 })).toBe(true);
    cleanup();
    expect(held?.('notes/panel', { n: 1 })).toBe(false);
  });

  it("acts on the room's panels as they are when a plugin's code calls, not when it got them", async () => {
    withCards();
    const showRoom = await renderRoom();
    await act(async () => controls.panel?.open());
    const notesThen = controls.panel;
    await act(async () => controls.board?.open());
    // A late close of the panel that showed before closes nothing now.
    await act(async () => notesThen?.close());
    expect(board()).not.toBeNull();

    // Nor does a late open from a room no longer shown take the panel of the one that is.
    const boardThen = controls.board;
    await showRoom('!other:example.org');
    await act(async () => controls.panel?.open());
    await act(async () => boardThen?.open());
    expect(notes()).not.toBeNull();
    expect(controls.panel?.isOpen).toBe(true);
    // Nor a late close from there the same panel shown here.
    await act(async () => controls.board?.open());
    await act(async () => boardThen?.close());
    expect(board()).not.toBeNull();
  });

  /** A plugin's code that opens its panel from a layout effect, before the room's effects run. */
  function OpensAtOnce() {
    const open = useRoomSidePanel('notes', 'panel')?.open;
    useLayoutEffect(() => open?.('at once'), [open]);
    return null;
  }

  it("lets the room's other panels open over a panel a plugin opened as it showed", async () => {
    state.inView = <OpensAtOnce />;
    await renderRoom();
    expect(notes()).not.toBeNull();
    await act(async () => state.view?.onPanelToggle?.('members'));
    expect(shown()).toEqual(['members']);
    expect(notes()).toBeNull();
  });

  it("acts on the room shown for a plugin's call made before the room's own effects run", async () => {
    state.inView = <OpensAtOnce />;
    const showRoom = await renderRoom();
    expect(screen.getByText('Notes request "at once"')).toBeTruthy();
    await showRoom('!other:example.org');
    expect(screen.getByText('Notes request "at once"')).toBeTruthy();
  });

  it("keeps what a room remembers when a plugin's layout effect opens a panel in the next room", async () => {
    signIn();
    withCards();
    const showRoom = await renderRoom();
    await act(async () => controls.board?.open('kept'));
    state.inView = <OpensAtOnce />;
    await showRoom('!other:example.org');
    expect(screen.getByText('Notes request "at once"')).toBeTruthy();
    withCards();
    await showRoom(room.roomId);
    expect(screen.getByText('Board request "kept"')).toBeTruthy();
  });

  it("leaves the call of the room left when a plugin's layout effect opens a panel in the next room", async () => {
    const showRoom = await renderRoom();
    await open('call');
    state.inView = <OpensAtOnce />;
    await showRoom('!other:example.org');
    expect(screen.getByText('Notes request "at once"')).toBeTruthy();
    expect(store.get(callPanelRoomAtom)).toBe(room.roomId);
  });

  it("does nothing for a plugin's late call after the room's page has gone", async () => {
    signIn();
    withCards();
    await renderRoom();
    const boardThen = controls.board;
    cleanup();
    await act(async () => boardThen?.open('late'));
    expect(Object.keys(localStorage).filter((key) => key.includes(':side-panel/'))).toEqual([]);
    await renderRoom();
    expect(board()).toBeNull();

    // Nor does a late close forget what the room remembers.
    await act(async () => controls.board?.open('kept'));
    const keptThen = controls.board;
    cleanup();
    await act(async () => keptThen?.close());
    await renderRoom();
    expect(screen.getByText('Board request "kept"')).toBeTruthy();
  });

  it("gives a plugin's code no panels outside a room's page", async () => {
    render(<Card panel="panel" />);
    expect(controls.panel).toBeUndefined();
  });

  it('keeps a panel that remembers open in its room for the account, across reloads and rooms', async () => {
    signIn();
    withCards();
    await renderRoom();
    await act(async () => controls.board?.open({ item: 'a' }));
    reload();

    const showRoom = await renderRoom();
    expect(board()).not.toBeNull();
    expect(screen.getByText('Board request {"item":"a"}')).toBeTruthy();
    // Not in another room, whose own plugin panel then takes the page's place for one.
    await showRoom('!other:example.org');
    expect(board()).toBeNull();
    await act(async () => controls.panel?.open());
    await showRoom(room.roomId);
    expect(screen.getByText('Board request {"item":"a"}')).toBeTruthy();
    reload();

    // Another account never sees it.
    state.userId = '@bob:example.org';
    await renderRoom();
    expect(board()).toBeNull();
    reload();

    // A panel that does not remember is gone after a reload, and keeps nothing.
    state.userId = '@alice:example.org';
    await renderRoom();
    await act(async () => controls.panel?.open());
    expect(Object.keys(localStorage).filter((key) => key.includes(':side-panel/'))).toEqual([]);
    reload();
    await renderRoom();
    expect(notes()).toBeNull();
  });

  it.each([
    ['open', 'local'],
    ['folded', 'local'],
    ['open', 'remembered'],
    ['folded', 'remembered'],
  ])(
    'preserves the request and local ownership for an already %s %s panel when its destination link opens it',
    async (layout, from) => {
      signIn();
      state.inView = [
        <Card key="board" panel="board" />,
        <PanelDestinationLink key="link" path="plugin/notes/board" label="Open Board" />,
      ];
      await renderRoom();
      await act(async () => controls.board?.open({ item: 'a' }));
      if (from === 'remembered') {
        reload();
        await renderRoom();
      }
      const request = 'Board request {"item":"a"}';
      expect(screen.getByText(request)).toBeTruthy();
      if (layout === 'folded') {
        fireEvent.click(screen.getByRole('button', { name: 'Fold Board to the edge' }));
        expect(screen.getByRole('button', { name: 'Unfold Board' })).toBeTruthy();
      }

      fireEvent.click(screen.getByRole('link', { name: 'Open Board' }));
      expect(screen.queryByRole('button', { name: 'Unfold Board' })).toBeNull();
      expect(screen.getByText(request)).toBeTruthy();
      expect(localStorage.getItem(rememberedPanelKey)).toBe(
        savedPanel('notes/board', { item: 'a' })
      );

      fireEvent.click(screen.getByRole('button', { name: 'Close Board' }));
      reload();
      await renderRoom();
      expect(board()).toBeNull();
    }
  );

  it('opens a rememberable plugin panel from a link without saving it', async () => {
    signIn();
    state.inView = <PanelDestinationLink path="plugin/notes/board" label="Open Board" />;
    await renderRoom();

    fireEvent.click(screen.getByRole('link', { name: 'Open Board' }));
    expect(board()).not.toBeNull();
    expect(localStorage.getItem(rememberedPanelKey)).toBeNull();

    reload();
    await renderRoom();
    expect(board()).toBeNull();
  });

  it('ignores a second close from a linked plugin panel still animating out', async () => {
    signIn();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    state.inView = [
      <Card key="sketch" panel="sketch" />,
      <PanelDestinationLink key="link" path="plugin/notes/board" label="Open Board" />,
    ];
    await renderRoom();
    await act(async () => controls.sketch?.open('kept'));
    const saved = savedPanel('notes/sketch', 'kept');
    expect(localStorage.getItem(rememberedPanelKey)).toBe(saved);
    fireEvent.click(screen.getByRole('link', { name: 'Open Board' }));

    const shell = screen.getByTestId('resizable-plugin-panel');
    const close = screen.getByRole('button', { name: 'Close Board' });
    const computed = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const style = computed(element, pseudo);
      if (element === shell && shell.dataset.panelMotion === 'exit') {
        Object.defineProperty(style, 'animationName', { value: panelExit });
      }
      return style;
    });

    fireEvent.click(close);
    expect(shell.dataset.panelMotion).toBe('exit');
    shell.dispatchEvent(Object.assign(new Event('animationstart'), { animationName: panelExit }));
    expect(close.isConnected).toBe(true);
    expect(localStorage.getItem(rememberedPanelKey)).toBe(saved);

    fireEvent.click(close);
    expect(localStorage.getItem(rememberedPanelKey)).toBe(saved);
  });

  it.each(['agent request', 'link'] as const)(
    'displaces a remembered plugin panel without forgetting it for an incoming %s',
    async (source) => {
      signIn();
      state.inView = [
        <Card key="board" panel="board" />,
        <PanelDestinationLink key="link" path="plugin/notes/sketch" label="Open Sketch" />,
      ];
      await renderRoom();
      await act(async () => controls.board?.open({ item: 'kept' }));
      const saved = localStorage.getItem(rememberedPanelKey);
      expect(saved).toBe(savedPanel('notes/board', { item: 'kept' }));

      if (source === 'link') {
        fireEvent.click(screen.getByRole('link', { name: 'Open Sketch' }));
        expect(state.view?.shownPanel).toBe('notes/sketch');
      } else {
        await agentRequest('open_panel', { panel: 'members' });
        expect(state.view?.shownPanel).toBe('members');
      }
      expect(board()).toBeNull();
      expect(localStorage.getItem(rememberedPanelKey)).toBe(saved);

      if (source === 'link') {
        await act(async () => state.view?.onPanelToggle?.('notes/sketch'));
        expect(state.view?.shownPanel).toBeUndefined();
        expect(localStorage.getItem(rememberedPanelKey)).toBe(saved);
      }

      reload();
      await renderRoom();
      expect(screen.getByText('Board request {"item":"kept"}')).toBeTruthy();
    }
  );

  it('reads what the room remembers at its documented key, and opens no panel for what it cannot read or a panel that does not remember', async () => {
    for (const stored of [
      '{not json',
      'null',
      '"notes/board"',
      '{"id":"notes/board"}',
      savedPanel('notes/panel'),
    ]) {
      localStorage.setItem(rememberedPanelKey, stored);
      // eslint-disable-next-line no-await-in-loop
      await renderRoom();
      expect(state.view?.shownPanel).toBeUndefined();
      expect(screen.getByTestId('room-view')).toBeTruthy();
      reload();
    }
    localStorage.setItem(rememberedPanelKey, savedPanel('notes/board', 'kept'));
    await renderRoom();
    expect(screen.getByText('Board request "kept"')).toBeTruthy();
  });

  it('keeps a restored panel closed after another reload when its root was still loading', async () => {
    signIn();
    localStorage.setItem(rememberedPanelKey, savedPanel('notes/board', 'kept'));
    const find = room.findEventById;
    room.findEventById = () => undefined;
    try {
      await renderRoom();
      expect(screen.getByText('Board request "kept"')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Close Board' }));
      expect(board()).toBeNull();
      reload();
      await renderRoom();
      expect(board()).toBeNull();
    } finally {
      room.findEventById = find;
    }
  });

  it('forgets the saved plugin when a local workflow replaces a Members presentation', async () => {
    signIn();
    withCards();
    await renderRoom();
    await act(async () => controls.board?.open('kept'));
    await agentRequest('open_panel', { panel: 'members' });
    expect(state.view?.shownPanel).toBe('members');
    expect(localStorage.getItem(rememberedPanelKey)).toBe(savedPanel('notes/board', 'kept'));
    await act(async () => openJobPanel(store, 'workflow', room.roomId, '$thread', 'wf-local'));
    expect(state.view?.shownPanel).toBe('workflow');
    reload();
    await renderRoom();
    expect(board()).toBeNull();
  });

  it('keeps a reply’s local panel choice instead of the root’s saved choice after reload', async () => {
    signIn();
    withCards();
    localStorage.setItem(rememberedPanelKey, savedPanel('notes/board', 'root choice'));
    state.threadId = '$reply';
    const showRoom = await renderRoom();
    await act(async () => controls.board?.open('reply choice'));

    resolveReply();
    await showRoom(room.roomId, '$reply');
    expect(screen.getByText('Board request "reply choice"')).toBeTruthy();

    reload();
    state.threadId = '$thread';
    await renderRoom();
    expect(screen.getByText('Board request "reply choice"')).toBeTruthy();
    expect(localStorage.getItem(rememberedPanelKey)).toBe(
      savedPanel('notes/board', 'reply choice')
    );
  });

  it('saves the panel at the root even when its layout effect fills it on resolution', async () => {
    signIn();
    state.inView = <Card panel="sketch" />;
    sketchSeen.fillOnThread = '$thread';
    state.threadId = '$reply';
    const showRoom = await renderRoom();
    await act(async () => controls.sketch?.open('reply choice'));
    expect(screen.getByTestId('sketch').textContent).toContain('beside');

    resolveReply();
    await showRoom(room.roomId, '$reply');
    expect(screen.getByTestId('sketch').textContent).toContain('filled');
    expect(localStorage.getItem(rememberedPanelKey)).toBe(
      savedPanel('notes/sketch', 'reply choice')
    );

    reload();
    state.threadId = '$thread';
    await renderRoom();
    expect(screen.getByTestId('sketch')).toBeTruthy();
  });

  it('keeps the filled panel on the first commit when an unresolved reply resolves to its root', async () => {
    const commits: (string | undefined)[] = [];
    function AfterResolution() {
      const thread = useContext(PluginPanelControlsContext)?.thread;
      useLayoutEffect(() => {
        if (thread === '$thread') commits.push(state.view?.shownPanel);
      }, [thread]);
      return <RootCard />;
    }
    signIn();
    withCards();
    state.inView = (
      <>
        {state.inView}
        <AfterResolution />
      </>
    );
    state.threadId = '$reply';
    const showRoom = await renderRoom();
    await act(async () => controls.board?.open('reply choice'));
    fireEvent.click(screen.getByRole('button', { name: 'Fill the room with Board' }));

    resolveReply();
    await showRoom(room.roomId, '$reply');
    expect(commits).toEqual(['notes/board']);
    expect(screen.getByText('Board request "reply choice"')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Fill the room with Board' }).getAttribute('aria-pressed')
    ).toBe('true');
    expect(localStorage.getItem(rememberedPanelKey)).toBe(
      savedPanel('notes/board', 'reply choice')
    );
  });

  it('throws an unserializable remembered request to the caller before changing the panel', async () => {
    signIn();
    state.inView = [<Card key="board" panel="board" />, <Card key="sketch" panel="sketch" />];
    await renderRoom();
    await act(async () => controls.board?.open('kept'));
    let caught: unknown;
    await act(async () => {
      try {
        controls.sketch?.open({ n: 1n });
      } catch (error) {
        caught = error;
      }
    });
    expect(caught).toBeInstanceOf(TypeError);
    expect(screen.getByText('Board request "kept"')).toBeTruthy();
    expect(localStorage.getItem(rememberedPanelKey)).toBe(savedPanel('notes/board', 'kept'));
  });

  it('forgets a panel that remembers when it closes, or another panel opens, in its room', async () => {
    signIn();
    withCards();
    await renderRoom();
    await act(async () => controls.board?.open());
    await act(async () => screen.getByRole('button', { name: 'Close Board' }).click());
    reload();
    await renderRoom();
    expect(board()).toBeNull();

    await act(async () => controls.board?.open());
    await act(async () => state.view?.onPanelToggle?.('members'));
    await act(async () => state.view?.onPanelToggle?.('members'));
    reload();
    await renderRoom();
    expect(board()).toBeNull();
  });

  it.each(['call', 'transcript', 'members'] as const)(
    'puts a remembered panel behind %s only if it has priority',
    async (core) => {
      signIn();
      withCards();
      await renderRoom();
      await act(async () => controls.board?.open());
      const saved = localStorage.getItem(rememberedPanelKey);
      expect(saved).not.toBeNull();
      reload();
      if (core === 'call') store.set(callPanelRoomAtom, room.roomId);
      else if (core === 'transcript') openTranscriptPanel(store, room.roomId);
      else store.set(membersOpenAtom, true);
      await renderRoom();
      expect(state.view?.shownPanel).toBe(core === 'members' ? 'notes/board' : core);
      expect(core === 'members' ? store.get(membersOpenAtom) : isOpen(core)).toBe(true);
      expect(localStorage.getItem(rememberedPanelKey)).toBe(saved);
      await act(async () => {
        if (core === 'call') store.set(callPanelRoomAtom, undefined);
        else if (core === 'transcript') closeTranscriptPanel(store, room.roomId);
        else store.set(membersOpenAtom, false);
      });
      expect(board()).not.toBeNull();
    }
  );

  it('opens a panel that remembers again while the call floats in its window', async () => {
    signIn();
    withCards();
    await renderRoom();
    await act(async () => controls.board?.open('kept'));
    reload();
    await setCallMode('floating');
    store.set(callPanelRoomAtom, room.roomId);
    await renderRoom();
    expect(screen.getByText('Board request "kept"')).toBeTruthy();
    expect(isOpen('call')).toBe(true);
  });

  it("opens a panel that remembers again over a phone's members, which the navigation puts away", async () => {
    signIn();
    withCards();
    const showRoom = await renderRoom(ScreenSize.Mobile);
    await act(async () => controls.board?.open('kept'));
    await showRoom('!other:example.org');
    await act(async () => controls.panel?.open());
    // The members the other room showed are still open as the room shows again; the navigation puts
    // them away after.
    state.roomId = room.roomId;
    await act(async () => store.set(membersOpenAtom, true));
    expect(screen.getByText('Board request "kept"')).toBeTruthy();
  });

  it('remembers nothing for an account whose login this browser no longer has', async () => {
    withCards();
    await renderRoom();
    await act(async () => controls.board?.open());
    expect(board()).not.toBeNull();
    reload();
    await renderRoom();
    expect(board()).toBeNull();
  });

  it("closes a plugin's panel on phones with a swipe from the left edge, back to the conversation", async () => {
    await renderRoom(ScreenSize.Mobile);
    expect(edgeSwipe.enabled).toBe(false);
    await act(async () => state.view?.onPanelToggle?.('notes/panel'));
    expect(hidden()).toBe(true);
    expect(edgeSwipe.enabled).toBe(true);
    await act(async () => edgeSwipe.onBack());
    expect(notes()).toBeNull();
    expect(hidden()).toBe(false);
    expect(edgeSwipe.enabled).toBe(false);

    // Covering panels of the room's own share the same Room-level left-edge swipe on phones.
    await open('subagents');
    expect(hidden()).toBe(true);
    expect(edgeSwipe.enabled).toBe(true);
    await act(async () => edgeSwipe.onBack());
    expect(hidden()).toBe(false);
    expect(edgeSwipe.enabled).toBe(false);
  });

  it("leaves the left-edge swipe alone for a plugin's panel off phones, even filling the room", async () => {
    await renderRoom(ScreenSize.Desktop);
    await act(async () => state.view?.onPanelToggle?.('notes/panel'));
    expect(notes()).not.toBeNull();
    expect(edgeSwipe.enabled).toBe(false);
    await act(async () => frameButton('Fill the room with Notes')?.click());
    expect(hidden()).toBe(true);
    expect(edgeSwipe.enabled).toBe(false);
  });

  it("leaves the left-edge swipe to the thread under a plugin's own frame folded on phones", async () => {
    await renderRoom(ScreenSize.Mobile);
    await act(async () => state.view?.onPanelToggle?.('notes/sketch'));
    expect(edgeSwipe.enabled).toBe(true);
    // Folded to its tab it covers nothing, so the thread keeps the swipe.
    await act(async () => screen.getByRole('button', { name: 'Hide the sketch' }).click());
    expect(hidden()).toBe(false);
    expect(edgeSwipe.enabled).toBe(false);
  });

  it("covers the conversation with a plugin's panel on phones, which has no frame", async () => {
    await renderRoom(ScreenSize.Mobile);
    await act(async () => state.view?.onPanelToggle?.('notes/panel'));
    expect(notes()?.textContent).toContain('Notes frame none');
    expect(hidden()).toBe(true);
    expectParkedConversation();
    expect(conversationStyle()?.inset).toBe('0px');
    expect(screen.queryByRole('button', { name: 'Fill the room with Notes' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Fold Notes to the edge' })).toBeNull();
    await act(async () => screen.getByRole('button', { name: 'Close Notes' }).click());
    expect(hidden()).toBe(false);
  });

  /**
   * Whether the conversation is hidden behind the panel shown: out of reach (inert) and out of
   * sight, so no read receipt goes out for it. Hidden or not, it is the one that first mounted, with
   * its draft and a recording in progress.
   */
  const hidden = () => {
    const view = screen.getByTestId('room-view');
    const outOfSight = store.get(conversationOutOfSightAtom);
    expect(view.dataset.mount).toBe('1');
    expect(view.parentElement?.inert).toBe(outOfSight);
    return outOfSight;
  };
  const frameButton = (name: string) => screen.queryByRole('button', { name });

  /** Opens a panel with a frame as its users do: the call from the call store. */
  const openFramed = (id: string) =>
    act(async () => {
      if (id !== 'call') state.view?.onPanelToggle?.(id);
      else store.set(callPanelRoomAtom, room.roomId);
    });

  const conversationStyle = () => screen.getByTestId('room-view').parentElement?.style;
  const expectParkedConversation = () => {
    const style = conversationStyle();
    expect(style?.position).toBe('absolute');
    expect(style?.visibility).toBe('hidden');
    expect(style?.contentVisibility).toBe('hidden');
    expect(style?.pointerEvents).toBe('none');
    expect(style?.flex).toBe('');
  };

  it('parks a desktop conversation at its last visible width while filled', async () => {
    const bounds = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 713.25, 600));
    await renderRoom();
    await openFramed('notes/panel');
    // Laying out the panel changes the row, but must not change the width saved for Fill.
    bounds.mockReturnValue(new DOMRect(0, 0, 1120, 600));
    const fill = 'Fill the room with Notes';
    await act(async () => frameButton(fill)?.click());
    expectParkedConversation();
    expect(conversationStyle()?.insetBlock).toBe('0px');
    expect(conversationStyle()?.insetInlineStart).toBe('0px');
    expect(conversationStyle()?.inlineSize).toBe('min(713.25px, 100%)');
    await act(async () => frameButton(fill)?.click());
    expect(conversationStyle()?.position).toBe('');
  });

  it.each([
    ['the call', 'call', 'Call'],
    ['the Sub-agents panel', 'subagents', 'Sub-agents'],
    ["a plugin's panel", 'notes/panel', 'Notes'],
  ])(
    '%s fills the room and folds to a tab, per room, and the conversation follows',
    async (_panel, id, label) => {
      const fill = `Fill the room with ${label}`;
      const fold = `Fold ${label} to the edge`;
      const unfold = `Unfold ${label}`;
      const showRoom = await renderRoom();
      await openFramed(id);
      expect(frameButton(fill)?.getAttribute('aria-pressed')).toBe('false');

      // Filling the room, the panel takes the conversation's place until Fill is pressed again;
      // the conversation stays under it as it was.
      await act(async () => frameButton(fill)?.click());
      expect(hidden()).toBe(true);
      expect(frameButton(fill)?.getAttribute('aria-pressed')).toBe('true');
      await act(async () => frameButton(fill)?.click());
      expect(hidden()).toBe(false);

      // Folded, it stays open as a tab at the room's edge beside the whole conversation; the
      // header's toggles mark it as not showing.
      await act(async () => frameButton(fold)?.click());
      expect(hidden()).toBe(false);
      expect(frameButton(unfold)).not.toBeNull();
      expect(frameButton(fill)).toBeNull();
      expect(state.view?.shownPanel).toBeUndefined();

      // Another room has its own layout; back here the panel is still folded.
      await showRoom('!other:example.org');
      expect(frameButton(unfold)).toBeNull();
      await showRoom(room.roomId);
      expect(frameButton(unfold)).not.toBeNull();
      await act(async () => frameButton(unfold)?.click());
      expect(frameButton(fill)?.getAttribute('aria-pressed')).toBe('false');
      expect(hidden()).toBe(false);

      // Closed while folded, here as the members take its place, and opened again, a panel shows
      // beside the conversation.
      await act(async () => frameButton(fold)?.click());
      await act(async () => state.view?.onPanelToggle?.('members'));
      await openFramed(id);
      expect(frameButton(fill)).not.toBeNull();
    }
  );

  it("gives a framed panel's component its frame beside the conversation", async () => {
    await renderRoom();
    await act(async () => state.view?.onPanelToggle?.('notes/panel'));
    expect(notes()?.textContent).toContain('Notes frame beside');
    expect(screen.queryByRole('separator', { name: 'Resize Notes' })).not.toBeNull();
    await act(async () => frameButton('Fill the room with Notes')?.click());
    expect(notes()?.textContent).toContain('Notes frame filled');
  });

  it('protects transient composer work from a covering Computer link, but not a beside panel', async () => {
    function ComposerWithLinks() {
      const [editing, setEditing] = useState(true);
      useReportUnsavedAnswer(editing);
      const { openHref } = useDestinationNavigator();
      return (
        <OpenDestinationLinkContext value={{ open: openHref }}>
          <CheckedMessageLink href="mindroom://ui/room/panel/computer">
            Open Computer
          </CheckedMessageLink>
          <button type="button" onClick={() => setEditing(false)}>
            Cancel edit
          </button>
        </OpenDestinationLinkContext>
      );
    }
    state.inView = <ComposerWithLinks />;
    const showRoom = await renderRoom(ScreenSize.Mobile);
    const openComputer = () => fireEvent.click(screen.getByRole('link', { name: 'Open Computer' }));

    openComputer();
    expect(store.get(destinationNoticeAtom)).toBe('unfinishedWork');
    expect(shown()).not.toContain('computer');
    expect(hidden()).toBe(false);

    await showRoom(room.roomId, state.threadId, ScreenSize.Desktop);
    openComputer();
    expect(store.get(destinationNoticeAtom)).toBeUndefined();
    expect(shown()).toContain('computer');
    expect(hidden()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Close computer' }));

    await showRoom(room.roomId, state.threadId, ScreenSize.Mobile);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }));
    openComputer();
    expect(store.get(destinationNoticeAtom)).toBeUndefined();
    expect(shown()).toContain('computer');
    expect(hidden()).toBe(true);
  });

  it('covers the conversation on a phone with a framed panel that was folded on a wide screen', async () => {
    const showRoom = await renderRoom();
    await act(async () => state.view?.onPanelToggle?.('notes/panel'));
    await act(async () => frameButton('Fold Notes to the edge')?.click());
    expect(hidden()).toBe(false);

    await showRoom(room.roomId, state.threadId, ScreenSize.Mobile);
    expect(notes()).not.toBeNull();
    expect(hidden()).toBe(true);
  });

  const sketch = () => screen.queryByTestId('sketch');
  const sketchButton = (name: string) => screen.getByRole('button', { name });

  it.each([ScreenSize.Desktop, ScreenSize.Mobile])(
    'draws no frame, title, Close or splitter around a panel that draws its own (%s)',
    async (size) => {
      await renderRoom(size);
      await act(async () => state.view?.onPanelToggle?.('notes/sketch'));
      expect(sketch()?.textContent).toContain(`Sketch of ${room.roomId}, beside`);
      expect(state.view?.shownPanel).toBe('notes/sketch');
      expect(screen.queryByRole('region', { name: 'Sketch' })).toBeNull();
      expect(screen.queryByRole('heading', { name: 'Sketch' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Close Sketch' })).toBeNull();
      expect(screen.queryByRole('separator')).toBeNull();
      expect(frameButton('Fill the room with Sketch')).toBeNull();
      expect(frameButton('Fold Sketch to the edge')).toBeNull();
      expect(screen.queryByTestId('resizable-plugin-panel')).toBeNull();
    }
  );

  it.each([ScreenSize.Desktop, ScreenSize.Mobile])(
    'gives a panel that draws its own frame its layout (%s): it fills the room, and folded it covers nothing',
    async (size) => {
      const phone = size === ScreenSize.Mobile;
      const showRoom = await renderRoom(size);
      await act(async () => state.view?.onPanelToggle?.('notes/sketch'));
      // Beside the conversation, or over it on phones.
      expect(hidden()).toBe(phone);

      await act(async () => sketchButton('Fill the room with the sketch').click());
      expect(sketch()?.textContent).toContain('filled');
      expect(hidden()).toBe(true);
      expect(state.view?.shownPanel).toBe('notes/sketch');
      await act(async () => sketchButton('Fill the room with the sketch').click());
      expect(sketch()?.textContent).toContain('beside');
      expect(hidden()).toBe(phone);

      // Folded to the tab it draws, the conversation lays out as with no panel; the header's toggle
      // marks it as not showing, and unfolds it.
      await act(async () => sketchButton('Hide the sketch').click());
      expect(sketch()?.textContent).toContain('folded');
      expect(hidden()).toBe(false);
      expect(state.view?.shownPanel).toBeUndefined();
      // Each room keeps its own layout.
      await showRoom('!other:example.org');
      expect(sketch()).toBeNull();
      await showRoom(room.roomId);
      expect(sketch()?.textContent).toContain('folded');
      expect(hidden()).toBe(false);
      await act(async () => state.view?.onPanelToggle?.('notes/sketch'));
      expect(sketch()?.textContent).toContain('beside');
      expect(hidden()).toBe(phone);
    }
  );

  it.each([
    ['applies both layout changes', ['filled', 'beside'], 'plugin', 'beside'],
    ['closes after a layout change', ['filled', 'close'], undefined, undefined],
    ['stays closed after a layout change', ['close', 'filled'], undefined, undefined],
    ['leaves the next panel beside', ['dock', 'filled'], 'attachments', 'beside'],
  ] as const)('%s in the same tick', async (_, actions, kind, layout) => {
    signIn();
    const getDock = attachmentControls();
    state.inView = (
      <>
        {state.inView}
        <Card panel="sketch" />
      </>
    );
    await renderRoom();
    await act(async () => controls.sketch?.open('kept'));
    expect(sketch()).not.toBeNull();
    const frame = sketchSeen.frame;
    await act(async () => {
      for (const action of actions) {
        if (action === 'close') controls.sketch?.close();
        else if (action === 'dock') getDock()?.dock(attachment(room.roomId));
        else frame?.setLayout(action);
      }
    });
    expect(threadPanel()?.kind).toBe(kind);
    expect(threadPanel()?.layout).toBe(layout);
    if (kind === 'plugin') expect(sketch()?.textContent).toContain(layout);
    else {
      expect(sketch()).toBeNull();
      expect(localStorage.getItem(rememberedPanelKey)).toBeNull();
    }
  });

  it('keeps the frame a panel gets while its layout stays, so an effect that sets it settles', async () => {
    sketchSeen.fillFromEffect = true;
    const showRoom = await renderRoom();
    await act(async () => state.view?.onPanelToggle?.('notes/sketch'));
    expect(sketch()?.textContent).toContain('filled');
    expect(hidden()).toBe(true);
    // As it mounted, and once more for the frame that filled the room.
    expect(sketchSeen.fills).toBe(2);
    const filled = sketchSeen.frame;
    await showRoom(room.roomId);
    expect(sketchSeen.frame).toBe(filled);
    expect(sketchSeen.fills).toBe(2);
  });

  it("acts on the room a panel's frame came from, not on the room shown when it is called", async () => {
    const showRoom = await renderRoom();
    await act(async () => state.view?.onPanelToggle?.('notes/sketch'));
    const there = sketchSeen.frame;
    await showRoom('!other:example.org');
    await act(async () => state.view?.onPanelToggle?.('notes/sketch'));
    expect(sketchSeen.frame).not.toBe(there);
    // A late call of the frame the panel had in the first room changes nothing here.
    await act(async () => there?.setLayout('filled'));
    expect(sketch()?.textContent).toContain('beside');
    expect(hidden()).toBe(false);
    await act(async () => there?.setLayout('folded'));
    expect(sketch()?.textContent).toContain('beside');
  });

  it.each([ScreenSize.Desktop, ScreenSize.Mobile])(
    'frames a panel that draws its own while its code loads, so it can be closed (%s)',
    async (size) => {
      await renderRoom(size);
      await act(async () => state.view?.onPanelToggle?.('broken/later'));
      const panel = screen.getByRole('region', { name: 'Later sketch' });
      expect(panel.textContent).not.toContain('This panel stopped working.');
      await act(async () => screen.getByRole('button', { name: 'Close Later sketch' }).click());
      expect(screen.queryByRole('region', { name: 'Later sketch' })).toBeNull();
      expect(hidden()).toBe(false);
    }
  );

  it.each([ScreenSize.Desktop, ScreenSize.Mobile])(
    'frames a failed panel that draws its own, which says so and can still be closed (%s)',
    async (size) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await renderRoom(size);
      await act(async () => state.view?.onPanelToggle?.('broken/own'));
      const panel = screen.getByRole('region', { name: 'Broken sketch' });
      expect(panel.textContent).toContain('This panel stopped working.');
      await act(async () => screen.getByRole('button', { name: 'Close Broken sketch' }).click());
      expect(screen.queryByRole('region', { name: 'Broken sketch' })).toBeNull();
      expect(hidden()).toBe(false);
    }
  );

  it('unfolds the live transcript when Transcript is pressed again, which still brings back the call on close', async () => {
    await renderRoom();
    await open('call');
    await open('transcript');
    await act(async () => frameButton('Fold Transcript to the edge')?.click());
    expect(frameButton('Unfold Transcript')).not.toBeNull();

    await open('transcript');
    expect(frameButton('Unfold Transcript')).toBeNull();
    const fill = frameButton('Fill the room with Transcript');
    expect(fill?.getAttribute('aria-pressed')).toBe('false');
    expect(shown()).toEqual(['transcript']);

    await act(async () => closeTranscriptPanel(store, room.roomId));
    expect(shown()).toEqual(['call']);
  });

  it('unfolds the folded sub-agents when a sub-agent job opens them again, beside the conversation', async () => {
    await renderRoom();
    await open('subagents');
    await act(async () => frameButton('Fold Sub-agents to the edge')?.click());
    expect(frameButton('Unfold Sub-agents')).not.toBeNull();
    expect(state.view?.shownPanel).toBeUndefined();

    await open('subagents');
    expect(frameButton('Unfold Sub-agents')).toBeNull();
    expect(frameButton('Fill the room with Sub-agents')?.getAttribute('aria-pressed')).toBe(
      'false'
    );
    expect(state.view?.shownPanel).toBe('subagents');
  });

  it('opens the sub-agents of the room the jobs bar names, not of the room shown', async () => {
    await renderRoom();
    await act(async () => openJobPanel(store, 'subagents', '!other:example.org'));
    expect(shown()).toEqual([]);
  });

  it('covers the conversation with the sub-agents on phones, with no frame, until they close', async () => {
    await renderRoom(ScreenSize.Mobile);
    await open('subagents');
    expect(shown()).toEqual(['subagents']);
    expect(hidden()).toBe(true);
    expect(frameButton('Fold Sub-agents to the edge')).toBeNull();
    await act(async () => screen.getByRole('button', { name: 'Close the sub-agents' }).click());
    expect(hidden()).toBe(false);
  });

  it("unfolds a plugin's folded panel from its toggle in the header, with its request, and closes it then", async () => {
    withCards();
    await renderRoom();
    await act(async () => controls.panel?.open({ note: 1 }));
    expect(state.view?.shownPanel).toBe('notes/panel');
    await act(async () => frameButton('Fold Notes to the edge')?.click());
    // Folded, the plugin's code still sees it open.
    expect(controls.panel?.isOpen).toBe(true);

    await act(async () => state.view?.onPanelToggle?.('notes/panel'));
    expect(frameButton('Unfold Notes')).toBeNull();
    expect(frameButton('Fill the room with Notes')?.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText('Notes request {"note":1}')).toBeTruthy();
    expect(state.view?.shownPanel).toBe('notes/panel');

    await act(async () => state.view?.onPanelToggle?.('notes/panel'));
    expect(notes()).toBeNull();
  });

  it.each([
    ['computer', 'Computer', 'Resize computer panel', 672],
    ['canvas', 'Canvas', 'Resize canvas', 560],
  ] as const)(
    '%s fills, folds and crosses breakpoints without remounting',
    async (id, label, resize, defaultWidth) => {
      // jsdom does not measure the room's row. Leave room to resize both panels.
      vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1200);
      const showRoom = await renderRoom();
      await open(id);
      const panel = screen.getByTestId(panelTestId(id));
      const content = () =>
        id === 'canvas'
          ? within(panel).getByTitle('Choose')
          : within(panel).getByLabelText('Computer panel');
      if (id === 'canvas') await within(panel).findByTitle('Choose');
      const mounted = content();
      const fillName = `Fill the room with ${label}`;
      const foldName = `Fold ${label} to the edge`;
      const fill = () => screen.getByRole('button', { name: fillName });
      const splitter = () => screen.queryByRole('separator', { name: resize });
      expect(fill().getAttribute('aria-pressed')).toBe('false');
      expect(panel.style.width).toBe(`${defaultWidth}px`);
      fireEvent.keyDown(screen.getByRole('separator', { name: resize }), { key: 'ArrowLeft' });
      const width = `${defaultWidth + 20}px`;
      expect(panel.style.width).toBe(width);

      // Safari leaves focus in the composer when a button is clicked. Fill must move it out.
      const composer = screen.getByRole('textbox', { name: 'Message' });
      composer.focus();
      expect(document.activeElement).toBe(composer);
      await act(async () => fill().click());
      expect(document.activeElement).toBe(document.body);
      expect(hidden()).toBe(true);
      expectParkedConversation();
      expect(fill().getAttribute('aria-pressed')).toBe('true');
      expect(panel.dataset.filled).toBe('true');
      expect(panel.style.width).toBe('100%');
      expect(splitter()).toBeNull();
      await act(async () => fill().click());
      expect(hidden()).toBe(false);
      expect(panel.style.width).toBe(width);
      expect(splitter()).not.toBeNull();

      await act(async () => screen.getByRole('button', { name: foldName }).click());
      expect(panel.dataset.folded).toBe('true');
      expect(frameButton(fillName)).toBeNull();
      await act(async () => screen.getByRole('button', { name: `Unfold ${label}` }).click());
      expect(fill().getAttribute('aria-pressed')).toBe('false');
      expect(panel.style.width).toBe(width);
      expect(content()).toBe(mounted);

      await showRoom(room.roomId, state.threadId, ScreenSize.Mobile);
      expect(hidden()).toBe(true);
      expect(panel.style.display).toBe('contents');
      expect(splitter()).toBeNull();
      expect(frameButton(fillName)).toBeNull();
      expect(frameButton(foldName)).toBeNull();
      if (id === 'canvas') {
        const canvas = within(panel);
        expect(canvas.getAllByRole('button')).toEqual([
          canvas.getByRole('button', { name: 'Close canvas' }),
        ]);
      }
      expect(content()).toBe(mounted);

      await showRoom(room.roomId, state.threadId, ScreenSize.Desktop);
      expect(content()).toBe(mounted);
      expect(panel.style.width).toBe(width);
      await act(async () => fill().click());
      await act(async () => screen.getByRole('button', { name: `Close ${id}` }).click());
      expect(hidden()).toBe(false);
      await open(id);
      expect(fill().getAttribute('aria-pressed')).toBe('false');
      expect(hidden()).toBe(false);
    }
  );

  it("keeps the computer filling the room when an agent shows it again, but shows an agent's new canvas beside", async () => {
    await renderRoom();
    await open('computer');
    const computer = screen.getByLabelText('Computer panel');
    expect(computer.dataset.requestedAgent).toBeUndefined();
    const pressFill = (label: string) =>
      act(async () => screen.getByRole('button', { name: `Fill the room with ${label}` }).click());
    await pressFill('Computer');
    await agentRequest('show_computer');
    expect(computer.dataset.requestedAgent).toBe('@mindroom_helper:example.org');
    expect(frameButton('Fill the room with Computer')?.getAttribute('aria-pressed')).toBe('true');
    expect(hidden()).toBe(true);

    await open('canvas');
    await pressFill('Canvas');
    expect(hidden()).toBe(true);
    await agentRequest('show_canvas', { canvas: { title: 'Another canvas', html: '<p></p>' } });
    expect(await screen.findByTitle('Another canvas')).toBeTruthy();
    expect(frameButton('Fill the room with Canvas')?.getAttribute('aria-pressed')).toBe('false');
    expect(hidden()).toBe(false);
  });

  it('keeps a canvas opened from the Canvases page filled across breakpoints', async () => {
    const listed = makeUiEvent({
      action: 'show_canvas',
      canvas: { title: 'Listed', html: '<p></p>' },
    });
    state.loadedEvents.set('$request', listed);
    const request = {
      destination: 'room/panel/canvas',
      params: { eventId: '$request' },
      fillCanvas: true,
    };
    const destination = resolveDestination(request.destination, request.params);
    if (!destination.ok) throw new Error(destination.code);
    store.set(pendingRoomDestinationAtom, {
      visitId: 'visit',
      roomId: room.roomId,
      threadId: state.threadId ?? undefined,
      request,
      destination,
    });
    state.routeState = destinationVisitState('room', 'in-place', 'visit');
    const showRoom = await renderRoom(ScreenSize.Mobile);
    const page = await screen.findByTitle('Listed');
    expect(screen.getByTestId(panelTestId('canvas')).dataset.filled).toBe('true');
    expect(hidden()).toBe(true);
    expect(frameButton('Fill the room with Canvas')).toBeNull();

    await showRoom(room.roomId, state.threadId, ScreenSize.Tablet);
    expect(frameButton('Fill the room with Canvas')?.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTitle('Listed')).toBe(page);
  });

  it('gives the members no frame: their header button shows and hides them', async () => {
    await renderRoom();
    await act(async () => state.view?.onPanelToggle?.('members'));
    expect(shown()).toEqual(['members']);
    expect(screen.queryByRole('button', { name: /^Fill the room with/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Fold .* to the edge$/ })).toBeNull();
  });

  it("lists the plugins' panels and actions for the header, but none of a plugin config.json turns off", async () => {
    await renderRoom();
    expect(state.view?.pluginPanels?.map(({ id, label }) => [id, label])).toEqual([
      ['notes/panel', 'Notes'],
      ['notes/board', 'Board'],
      ['notes/sketch', 'Sketch'],
      ['broken/panel', 'Broken'],
      ['broken/opaque', 'Opaque'],
      ['broken/waiting', 'Waiting'],
      ['broken/own', 'Broken sketch'],
      ['broken/later', 'Later sketch'],
    ]);
    expect(state.view?.pluginActions?.map(({ id, label }) => [id, label])).toEqual([
      ['notes/add', 'Add a note'],
    ]);
    cleanup();

    state.config = { ...state.config, plugins: { notes: { enabled: false } } } as ClientConfig;
    await renderRoom();
    expect(state.view?.pluginPanels?.map(({ id }) => id)).toEqual([
      'broken/panel',
      'broken/opaque',
      'broken/waiting',
      'broken/own',
      'broken/later',
    ]);
    expect(state.view?.pluginActions).toEqual([]);
  });

  it("keeps the room when a plugin's panel throws a value that cannot become text", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await renderRoom();
    await act(async () => state.view?.onPanelToggle?.('broken/opaque'));
    const panel = screen.getByRole('region', { name: 'Opaque' });
    expect(panel.textContent).toContain('This panel stopped working.');
    expect(screen.queryByTestId('room-view')).not.toBeNull();
    expect(reportBoundaryError).toHaveBeenCalledWith(
      expect.objectContaining({
        message: '[plugin broken@2.0.0] a value that cannot be shown as text',
      }),
      expect.any(String)
    );
  });

  it("keeps the room on screen while a plugin's panel waits for its code", async () => {
    await renderRoom();
    await act(async () => state.view?.onPanelToggle?.('broken/waiting'));
    const panel = screen.getByRole('region', { name: 'Waiting' });
    expect(panel.textContent).not.toContain('This panel stopped working.');
    expect(screen.queryByTestId('room-view')).not.toBeNull();
  });

  it("keeps the room when a plugin's panel fails, and says so in the panel", async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await renderRoom();
    await act(async () => state.view?.onPanelToggle?.('broken/panel'));
    const panel = screen.getByRole('region', { name: 'Broken' });
    expect(panel.textContent).toContain('This panel stopped working.');
    expect(state.view?.shownPanel).toBe('broken/panel');
    expect(logged).toHaveBeenCalledWith(
      '[plugin broken@2.0.0] its side panel failed',
      expect.objectContaining({ message: 'no notes today' })
    );
    expect(reportBoundaryError).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Error', message: '[plugin broken@2.0.0] no notes today' }),
      expect.any(String)
    );
  });

  it("tries a plugin's failed panel again with its next request", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    withCards();
    await renderRoom();
    await act(async () => controls.panel?.open('missing note'));
    expect(notes()?.textContent).toContain('This panel stopped working.');
    await act(async () => controls.panel?.open({ note: 3 }));
    expect(notes()?.textContent).toContain('Notes request {"note":3}');
  });
});
