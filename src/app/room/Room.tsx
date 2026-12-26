import { useSettingValue } from '../preferences/useSettingValue';
import {
  pendingRoomDestinationAtom,
  destinationNoticeAtom,
  useDestinationNavigator,
  type RoomDestinationHost,
} from '../navigation/destinationContext';
import { roomSettingsAtom } from '../navigation/roomSettingsState';
import { RoomSettingsPage } from '../preferences/roomSettingDefinitions';
import { roomTriggersDialogAtom } from '../navigation/roomTriggersDialog';
import {
  roomSchedulesDialogAtom,
  roomDestinationDialogAtom,
} from '../navigation/roomDestinationDialogs';
import { RoomDestinationDialogs } from './RoomDestinationDialogs';
import {
  destinationReasonKey,
  type DestinationBinding,
  type DestinationRequest,
  type ResolvedDestination,
} from '../destinations/destinationRegistry';
import { chatUiActionToDestination } from '../matrix/protocol/chatUiProtocol';
import { useRoomCreators } from '../matrix/hooks/useRoomCreators';
import { useRoomPermissions } from '../matrix/hooks/useRoomPermissions';
import { useListRoomsRefusal } from '../rooms/create/useListRoomsRefusal';
import { useOffersSubRooms } from '../matrix/state/subRooms';
import { usePinnedEventIds } from '../event-store/threads/useThreadPinning';
import {
  type CSSProperties,
  type ReactNode,
  type ContextType,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { NavigationType, useLocation, useNavigationType, useSearchParams } from 'react-router-dom';
import { useSetAtom, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { MatrixEvent } from 'matrix-js-sdk';
import { Box } from 'folds';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { useJoinedRoom } from '../matrix/hooks/useJoinedRoom';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useRoom } from '../matrix/hooks/useRoom';
import { useRoomMembers } from '../matrix/hooks/useRoomMembers';
import { usePowerLevels, PowerLevelsContextProvider } from '../matrix/hooks/usePowerLevels';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { useInert } from '../lib/hooks/useInert';
import { canvasesEnabled } from '../config/canvases';
import { useClientConfig } from '../config/useClientConfig';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { useSetting } from '../preferences/useSetting';
import { settingsAtom } from '../preferences/settings';
import { isDesktopAccessAvailable } from '../lib/nativeShell';
import { useOffersMacApp } from '../native/macApp';
import { isMobileTouchPlatform } from '../native/nativeSso';
import { accessibleAgents, useAgentOwnership } from '../desktop-access/agentOwnership';
import { useRegisteredMacDevices } from '../desktop-access/browserPairRelay';
import {
  activeDesktopAccountKey,
  useDesktopAccessSnapshot,
} from '../desktop-access/desktopAccessController';
import {
  findPairedController,
  resolveRoomAgents,
  roomDesktopAgentCandidates,
} from '../desktop-access/desktopAccessHelpers';
import { bumpRecentRoom } from '../navigation/recentRooms';
import {
  conversationBehindPanelAtom,
  conversationCoveredAtom,
  conversationHiddenAtom,
  conversationUnderThreadAtom,
} from '../navigation/conversationCover';
import {
  animateSwipeElements,
  type InteractiveSwipeScene,
  SWIPE_PRIORITY,
} from '../navigation/interactiveSwipe';
import { RoomPanelEdgeSwipeContext } from '../navigation/roomPanelEdgeSwipeContext';
import { useEdgeSwipeBack } from '../navigation/useEdgeSwipeBack';
import { useRoomRouteParams } from '../navigation/useRoomRouteParams';
import { focusedRoomViewMode, isRoomTimelineFocus } from '../navigation/roomViewMode';
import { MembersDrawer } from '../members/MembersDrawer';
import { ensureActiveRunsPowerLevel } from '../matrix/createRoom';
import { hasActiveRoomMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { useIsAgentDirectRoom } from '../matrix/hooks/useIsAgentDirectRoom';
import { useMembersDrawer } from '../members/useMembersDrawer';
import { ResizableMembersPanel } from '../members/ResizableMembersPanel';
import { PanelRow, useMembersOverlay } from '../members/PanelRow';
import {
  CONVERSATION_MIN_WIDTH,
  ResizablePanel,
  SIDE_PANEL_MAX_WIDTH,
} from '../ui/panels/ResizablePanel';
import { layoutParentOf, usePanelSlot } from '../ui/panels/panelPresence';
import { type PanelFrame, PanelFrameProvider } from '../ui/panels/panelFrameContext';
import { type RoomPanel, useRoomPanels } from '../ui/panels/roomPanels';
import { usePluginClientConfig } from '../plugins/pluginConfig';
import { registeredPlugins } from '../plugins/registry';
import {
  type PluginPanelControls,
  PluginPanelControlsContext,
  getRoomSidePanelBinding,
  usePluginSidePanels,
} from '../plugins/sidePanels';
import { usePluginHeaderActions } from '../plugins/headerActions';
import { ComputerPanel } from '../computer/ComputerPanel';
import { useRoomComputerState } from '../computer/useRoomComputerState';
import { useRoomAgentServers } from '../computer/useAgentServers';
import { useRoomComputer } from '../computer/useRoomComputer';
import { RoomCanvasPanel } from '../canvas/RoomCanvasPanel';
import { UnsavedAnswersContext, createUnsavedAnswers } from '../navigation/unsavedMessageAnswers';
import {
  useComputerShown,
  useConversationCanvases,
  useOpenCanvasById,
} from '../canvas/canvasIndex';
import { useCanvasOpenRequest } from '../canvas/useCanvasOpenRequest';
import { ChatUiActionContext, useChatUiActions } from '../ui-actions/ChatUiActionProvider';
import type { ChatUiAction } from '../matrix/protocol/chatUiProtocol';
import type { RoomViewHeaderProps } from './RoomViewHeader';
import { AttachmentDockContext } from '../messages/viewers/attachmentDock';
import { AttachmentViewer } from '../messages/viewers/AttachmentViewer';
import { DockAttachmentButton, ViewerOverlay } from '../messages/content/FileContent';
import { AttachmentSidePanel } from './AttachmentSidePanel';
import { useAttachmentTabs } from './useAttachmentTabs';
import { RoomView } from './RoomView';
import { useShownThreadComposer } from './useShownThreadComposer';
import { removeRecentThread } from '../event-store/threads/recentThreads';
import {
  isConfirmedMatrixEventId,
  isThreadRouteReady,
} from '../event-store/threads/threadRouteUtils';
import { getSameRoomForkAt, parseCrossRoomForkParams } from '../event-store/threads/threadFork';
import { useRoomEscapeReadReceipts } from './useRoomEscapeReadReceipts';
import { focusedCompactCard } from '../threads/overview/compactCardKeys';
import { useRoomViewMode } from '../navigation/useRoomViewMode';
import { isReturnToRoom } from '../routes/historyStack';
import { getRoomThreadExitTargetFromHistoryState } from '../routes/roomNavigateState';
import { useThreadRootEvent } from '../threads/useThreadRootEvent';
import { useInitializeOpenThread } from '../threads/useInitializeOpenThread';
import { RoomMessageAnnouncer } from '../timeline/RoomMessageAnnouncer';
import {
  callPanelRequestAtom,
  callPanelRoomAtom,
  useCallPanel,
  useInCall,
} from '../calls/callStore';
import { CallPanelPart, CallPanelUnavailable } from '../calls/CallPanelPart';
import {
  restoresCallPanel,
  transcriptPanelAtom,
  useTranscriptPanel,
} from '../calls/transcription/transcriptPanel';
import {
  conversationToShow,
  subagentsPanelAtom,
  useSubagentsPanel,
} from '../navigation/subagentsPanel';
import { SubagentsPanelPart } from '../subagents/SubagentsPanelPart';
import { useWorkflowRunPanel, workflowRunPanelAtom } from '../navigation/workflowPanel';
import { WorkflowPanelPart } from '../subagents/workflow/WorkflowPanelPart';
import { subagentConversation } from '../messages/live/subagentRunStore';
import { useCallViewFloats } from '../calls/window/callWindowState';
import { lazyPart } from '../lib/lazyPart';
import { PluginSidePanel } from './PluginSidePanel';
import { MessageLinkCards } from './MessageLinkCards';
import { usePluginPanel } from './usePluginPanel';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { useAlive } from '../lib/hooks/useAlive';
import {
  attachmentsWidthStorageKey,
  callTranscriptWidthStorageKey,
  callWidthStorageKey,
  computerWidthStorageKey,
  pluginPanelWidthStorageKey,
  secondThreadWidthStorageKey,
  subagentsWidthStorageKey,
  workflowRunWidthStorageKey,
} from '../preferences/accountStorageKeys';
import { SecondThreadContext } from '../navigation/secondThread';
import { canReturnSecondThreadFocus, SecondThreadPanel } from './SecondThreadPanel';
import { SecondThreadDropZone } from './SecondThreadDropZone';
import { SecondThreadRecovery } from './SecondThreadRecovery';
import { useSecondThreadFits } from './threadLayout';
import { saveThreadReadingPlace } from './threadHandoff';
import {
  useOpenThreadBesideShortcut,
  useSecondThread,
  useSecondThreadControl,
  useSecondThreadOrigin,
} from './useSecondThread';
import { usePanePaused } from '../lib/hooks/usePaneCollapsed';
import { ROOM_COMPOSER, THREAD_COLUMN_COMPOSER } from './composerSelectors';
import { getRoomInputDraftKey, roomIdToMsgDraftAtomFamily } from '../composer/roomInputDrafts';
import { composerOfferAtom } from '../composer/uploadDraftOffers';
import { shownConversationViewsAtom } from '../navigation/conversationView';
import { createParagraphElement } from '../editor/utils';
import { confirmedVoiceThreadId as confirmed } from '../composer/RoomInputExtensions';
import * as swipeCss from './RoomSidePanelSwipe.css';

// Prefer the addressed composer, or the room header's menu when the conversation is read-only.
const MAIN_FOCUS_TARGETS = [THREAD_COLUMN_COMPOSER, ROOM_COMPOSER, '[data-room-more-options]'];

/** The computer opens wide enough for a desktop screen beside the conversation. */
const COMPUTER_DEFAULT_WIDTH = 672;
// The live transcript loads on first use too, and says so as the call panel does when its chunk
// does not load.
const LiveTranscriptPanel = lazyPart(
  () =>
    import('../calls/transcription/LiveTranscriptPanel').then((module) => ({
      default: module.LiveTranscriptPanel,
    })),
  CallPanelUnavailable
);
// The call buttons load on first use, as the call panel does.
const HeaderCallButtons = lazyPart(() =>
  import('../calls/HeaderCallButtons').then((module) => ({ default: module.HeaderCallButtons }))
);

/** The call panel fits two tiles side by side; wider, it fits more. A plugin's panel opens as wide. */
const CALL_DEFAULT_WIDTH = 400;

const PANEL_SWIPE_DIM_MAX_OPACITY = 0.12;

const CONVERSATION_STYLE: CSSProperties = { minWidth: 0 };
// Behind a covering panel, keep the conversation out of the flex row without collapsing its
// width: the mounted virtualizer still uses it to estimate row heights.
const HIDDEN_CONVERSATION_STYLE: CSSProperties = {
  ...CONVERSATION_STYLE,
  position: 'absolute',
  overflow: 'hidden',
  visibility: 'hidden',
  contentVisibility: 'hidden',
  pointerEvents: 'none',
  zIndex: 0,
};

/** A canvas on screen and the conversation it was opened in. */
type ShownCanvas = { event: MatrixEvent; conversation: string };

/**
 * A side panel of the room: its name on its frame (a panel without one has no frame), whether it
 * takes the conversation's place, and what it shows.
 */
type PanelEntry = RoomPanel & {
  destination: DestinationBinding;
  label?: string;
  covers: boolean;
  /** Draws its frame itself (a plugin's `frame: 'own'`): it has its layout on phones too. */
  ownFrame?: boolean;
  render: () => ReactNode;
  /** Opens it in its own state, for the header's toggle; panels opened otherwise have none. */
  show?: () => void;
};

/**
 * What the room's URL asks for: an event, a thread, whether to show the event in place, and the
 * fork point of a fork draft of the thread; and the router's key of the history entry that asks,
 * whether the router pushed that entry, and whether the app's Back put it in a thread's place.
 */
const useRoomRoute = () => {
  const { eventId, roomIdOrAlias } = useRoomRouteParams();
  const [search] = useSearchParams();
  const location = useLocation();
  return {
    eventId,
    roomIdOrAlias,
    hasThreadId: search.has('threadId'),
    routedThreadId: search.get('threadId') ?? undefined,
    focusEventInRoom: search.get('focusEvent') === '1',
    search,
    entryKey: location.key,
    entryPushed: useNavigationType() === NavigationType.Push,
    entryReturned: isReturnToRoom(location.state),
    sameRoomForkAt: getSameRoomForkAt(search),
    forkRoom: search.get('forkRoom') ?? undefined,
    forkThread: search.get('forkThread') ?? undefined,
    forkAt: search.get('forkAt') ?? undefined,
  };
};

/**
 * A room: its view, and beside it one side panel at a time (an agent's computer, a canvas, the
 * call, its live transcript, the sub-agents, the members, or a plugin's panel). The room also
 * carries out the UI requests agents send (`io.mindroom.ui_action`).
 */
export function Room() {
  const [unsavedAnswers] = useState(createUnsavedAnswers);
  return (
    <PanelRow>
      <UnsavedAnswersContext value={unsavedAnswers}>
        <RoomContent />
      </UnsavedAnswersContext>
    </PanelRow>
  );
}

function RoomContent() {
  const room = useRoom();
  const {
    eventId,
    roomIdOrAlias,
    hasThreadId,
    routedThreadId,
    focusEventInRoom,
    search,
    entryKey,
    entryPushed,
    entryReturned,
    sameRoomForkAt,
    forkRoom,
    forkThread,
    forkAt,
  } = useRoomRoute();
  const { roomId } = room;
  // Every room address, a thread's included, opens here: the palette lists this room among the
  // ones visited last. Messages arriving in it do not count.
  useEffect(() => {
    bumpRecentRoom(roomId);
  }, [roomId]);
  const client = useMatrixClient();
  useEffect(() => {
    void ensureActiveRunsPowerLevel(client, room);
  }, [client, room]);
  const ownUserId = client.getSafeUserId();
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const { t } = useTranslation();
  const members = useRoomMembers(client, roomId);
  const clientConfig = useClientConfig();
  const [membersOpen, setMembersOpen] = useMembersDrawer();
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  const isAgentDm = useIsAgentDirectRoom(room);
  useAgentTrustVersion(roomId);
  const hasMindroomAgents = isAgentDm || hasActiveRoomMindroomAgent(room, members);
  const {
    viewMode: chosenViewMode,
    setViewMode,
    availableViewModes,
    storedViewMode,
  } = useRoomViewMode(roomId, { active: true });
  const rawCrossRoomFork = useMemo(
    () =>
      parseCrossRoomForkParams(
        { hasThreadId, threadId: routedThreadId, forkRoom, forkThread, forkAt },
        roomId
      ),
    [forkAt, forkRoom, forkThread, hasThreadId, roomId, routedThreadId]
  );
  const forkSourceRoom = useJoinedRoom(client, rawCrossRoomFork?.sourceRoomId);
  const crossRoomFork = useMemo(() => {
    if (!rawCrossRoomFork || !forkSourceRoom || forkSourceRoom.isSpaceRoom?.()) return undefined;
    if (forkSourceRoom.hasEncryptionStateEvent?.() && !room.hasEncryptionStateEvent?.()) {
      return undefined;
    }
    return {
      sourceRoom: forkSourceRoom,
      threadId: rawCrossRoomFork.threadId,
      forkAt: rawCrossRoomFork.forkAt,
    };
  }, [forkSourceRoom, rawCrossRoomFork, room]);
  const isForkDraft = !!sameRoomForkAt || !!crossRoomFork;

  // The Full view shows no thread routes, so a link to a thread brings the threads back, as an
  // action from a thread does. A direct chat between people always shows Threads.
  const threadLinkInFullView =
    (!!routedThreadId || !!crossRoomFork) && chosenViewMode === 'classic';
  const roomTimelineFocus =
    availableViewModes?.includes('compact') &&
    !!eventId &&
    isRoomTimelineFocus(client, roomId, roomIdOrAlias, search);
  const viewMode = threadLinkInFullView
    ? 'threaded'
    : focusedRoomViewMode(chosenViewMode, roomTimelineFocus);
  useEffect(() => {
    if (threadLinkInFullView) setViewMode('threaded');
  }, [setViewMode, threadLinkInFullView]);
  // The URL may name a reply; panels and agent requests belong to the thread's root.
  const threadId = useThreadRootEvent(room, routedThreadId);
  const { navigatePath, navigateRoom, navigateRoomThread } = useRoomNavigate({
    currentThreadId: threadId,
  });
  const handleExitCrossRoomFork = useCallback(() => {
    const exitTarget = getRoomThreadExitTargetFromHistoryState(window.history.state);
    if (exitTarget && exitTarget.roomId === roomId && exitTarget.exitPath && navigatePath) {
      navigatePath(exitTarget.exitPath, { replace: true });
      return;
    }
    navigateRoom(roomId, undefined, { replace: true });
  }, [navigatePath, navigateRoom, roomId]);
  const destinations = useDestinationNavigator();
  const { registerRoom } = destinations;
  const desktopAccessAvailable = isDesktopAccessAvailable();
  const offersMacApp = useOffersMacApp();
  const candidateMembers = useMemo(
    () => roomDesktopAgentCandidates(members, ownUserId),
    [members, ownUserId]
  );
  const registeredMacDevices = useRegisteredMacDevices(
    client,
    candidateMembers.length > 0 && !desktopAccessAvailable && !offersMacApp
  );
  const { snapshot: desktopAccessSnapshot } = useDesktopAccessSnapshot({
    accountKey: desktopAccessAvailable ? activeDesktopAccountKey(client) : null,
    enabled: desktopAccessAvailable && candidateMembers.length > 0,
  });
  const macAccessSupported =
    desktopAccessAvailable || registeredMacDevices.length > 0 || offersMacApp;
  const { owned, kind: ownershipKind } = useAgentOwnership(client, candidateMembers, {
    enabled: candidateMembers.length > 0 && macAccessSupported,
  });
  const candidateRoomAgents = useMemo(
    () =>
      resolveRoomAgents(candidateMembers, ownUserId, { owned, snapshot: desktopAccessSnapshot }),
    [candidateMembers, desktopAccessSnapshot, ownUserId, owned]
  );
  const roomAgents = useMemo(
    () => accessibleAgents(candidateRoomAgents, owned, desktopAccessSnapshot, ownUserId),
    [candidateRoomAgents, desktopAccessSnapshot, ownUserId, owned]
  );
  // Keep Retry reachable for known agents, not for every same-server member we tried to verify.
  const canGiveMacAccess =
    macAccessSupported &&
    (roomAgents.length > 0 || (candidateRoomAgents.length > 0 && ownershipKind === 'error'));
  const macAccessActive = useMemo(() => {
    if (!desktopAccessAvailable || !desktopAccessSnapshot) return false;
    const bridgeState = desktopAccessSnapshot.status?.bridge.state;
    const active =
      bridgeState === 'observe_only' ||
      bridgeState === 'control' ||
      Boolean(desktopAccessSnapshot.status?.shell.ready);
    if (!active) return false;
    const requesterId = client.getUserId() ?? undefined;
    return roomAgents.some(
      (agent) =>
        findPairedController(desktopAccessSnapshot, agent.userId, requesterId) !== undefined
    );
  }, [client, desktopAccessAvailable, desktopAccessSnapshot, roomAgents]);
  const onOpenMacAccess = useCallback(() => {
    destinations.open({ destination: 'dialog/desktop-access', source: { roomId } });
  }, [roomId, destinations]);

  const overviewOrigin = useSecondThreadOrigin(client, roomId, threadId);
  const panePaused = usePanePaused();
  const main = threadId && !isForkDraft ? { roomId, rootId: threadId } : undefined;
  const second = useSecondThread({
    mx: client,
    scope: overviewOrigin ?? { kind: 'room', roomId },
    main,
    locationKey: entryKey,
    enabled: !mobile && !panePaused,
    retainDrafts: !panePaused,
  });
  const { thread: kept, room: secondRoom, close: closeSecond } = second;
  const secondFits = useSecondThreadFits();
  const secondHadFocus = useRef(false);
  const noteSecondGone = (hadFocus: boolean) => {
    secondHadFocus.current = hadFocus;
  };
  useInitializeOpenThread(room, threadId);
  const routeReady = isThreadRouteReady(room, routedThreadId);
  const conversation = `${roomId}\n${routedThreadId ?? ''}`;

  const joinRequestCount = useMemo(
    () => members.filter((member) => member.membership === 'knock').length,
    [members]
  );

  const roomServers = useRoomAgentServers(room);
  const computerTarget = useRoomComputer(members, roomServers, ownUserId, room);
  const computer = useRoomComputerState({
    mx: client,
    roomId,
    threadId: routedThreadId,
    available: !!computerTarget.apiUrl,
    apiUrl: computerTarget.apiUrl,
  });
  const {
    close: closeComputer,
    toggle: toggleComputer,
    show: showComputer,
    reportInteraction,
  } = computer;
  const computerOpen = computer.open && !!computerTarget.apiUrl;
  const computerShown = useComputerShown(client, roomId, threadId);

  const canvasEnabled = canvasesEnabled(clientConfig);
  const conversationCanvases = useConversationCanvases(client, roomId, threadId);
  const [shownCanvas, setShownCanvas] = useState<ShownCanvas>();
  // A canvas belongs to the conversation it opened in; another route shows none.
  const canvas =
    canvasEnabled && shownCanvas?.conversation === conversation ? shownCanvas : undefined;
  const openCanvasId = canvas?.event.getId() ?? undefined;
  const closeCanvas = useCallback(() => setShownCanvas(undefined), []);

  // A canvas does not open while this device is in a call (PANEL-09).
  const [callOpen, setCallOpen] = useCallPanel(roomId);
  const inCall = useInCall();
  // On desktop the call view floats over every page unless the person docked it here. The mode
  // alone: the room does not render again when the floating window moves.
  const callFloats = useCallViewFloats();
  const callInSidePanel = callOpen && !callFloats;
  const transcript = useTranscriptPanel(roomId);
  const subagents = useSubagentsPanel(roomId);
  const workflowPanel = useWorkflowRunPanel(roomId);

  const dockEnabled = !mobile && !crossRoomFork;
  const attachments = useAttachmentTabs(client, ownUserId, room, !mobile);
  const { activeTab, dock, poppedOut } = attachments;
  const attachmentsOpen = !!activeTab;
  const attachmentLabel = t('sharedUi.attachmentViewer.attachments');
  const closeAttachmentsLabel = t('sharedUi.attachmentViewer.closeAll');

  const pluginClientConfig = usePluginClientConfig();
  const pluginPanels = usePluginSidePanels(registeredPlugins, pluginClientConfig);
  const pluginActions = usePluginHeaderActions(registeredPlugins, pluginClientConfig);
  const closeCall = () => setCallOpen(false);
  const closeMembers = () => setMembersOpen(false);
  // Inherited picks take precedence over saved Members without changing the destination's layout.
  // An explicit Members request still closes the thread through useRoomPanels.
  const membersShown = membersOpen && !(overviewOrigin && kept);
  // A plugin's panel belongs to the room it opened in. Over the page the members go away with the
  // navigation that shows a room, so they keep no remembered panel from opening again there.
  const membersOverPage = useMembersOverlay() || mobile;
  const {
    here: pluginPanel,
    show: showPluginPanel,
    close: closePluginPanel,
  } = usePluginPanel(
    roomId,
    pluginPanels,
    computerOpen ||
      !!canvas ||
      callInSidePanel ||
      transcript.open ||
      subagents.open ||
      workflowPanel.open ||
      attachmentsOpen,
    { beside: membersShown && !membersOverPage, close: closeMembers }
  );

  // The call side panel, while the call view does not float: a floating window is no side panel,
  // so the others neither close it nor are closed by it.
  const callPanel: PanelEntry = {
    id: 'call',
    destination: { excluded: 'ephemeral' },
    open: callInSidePanel,
    close: closeCall,
    // The call buttons, a ring and a call started elsewhere open it in the call store.
    opensElsewhere: true,
    label: t('featureUi.calls.panel.title'),
    covers: mobile,
    render: () => (
      <ResizablePanel
        side="end"
        storageKey={callWidthStorageKey(ownUserId)}
        defaultWidth={CALL_DEFAULT_WIDTH}
        minContentWidth={CONVERSATION_MIN_WIDTH}
        maxPanelWidth={SIDE_PANEL_MAX_WIDTH}
        passthrough={mobile}
        resizeLabel={t('featureUi.calls.panel.resize')}
        collapseLabel={t('featureUi.calls.panel.close')}
        onCollapse={closeCall}
        testId="resizable-call-panel"
      >
        <Suspense fallback={null}>
          <CallPanelPart room={room} onClose={closeCall} />
        </Suspense>
      </ResizablePanel>
    ),
  };

  // One side panel at a time (useRoomPanels), the first open one of these. Opening one closes the
  // others, except for panels that yield without closing.
  const panels: PanelEntry[] = [
    {
      id: 'computer',
      destination: { id: 'room/panel/computer' },
      open: computerOpen,
      close: closeComputer,
      label: t('mindroomUi.computer.title'),
      covers: mobile,
      render: () =>
        computerTarget.apiUrl && (
          <ResizablePanel
            side="end"
            storageKey={computerWidthStorageKey(ownUserId)}
            defaultWidth={COMPUTER_DEFAULT_WIDTH}
            minContentWidth={CONVERSATION_MIN_WIDTH}
            maxPanelWidth={SIDE_PANEL_MAX_WIDTH}
            passthrough={mobile}
            resizeLabel={t('mindroomUi.computer.resize')}
            collapseLabel={t('mindroomUi.computer.close')}
            onCollapse={closeComputer}
            testId="resizable-computer-panel"
          >
            <ComputerPanel
              agents={computerTarget.agents}
              apiUrl={computerTarget.apiUrl}
              mx={client}
              roomId={roomId}
              threadId={threadId}
              continuationReady={routeReady}
              requestedAgent={computer.requestedAgent}
              onInteractionChange={reportInteraction}
              onClose={closeComputer}
            />
          </ResizablePanel>
        ),
    },
    {
      id: 'canvas',
      destination: { id: 'room/panel/canvas' },
      open: !!canvas,
      close: closeCanvas,
      label: t('mindroomUi.canvases.canvas'),
      covers: mobile,
      // On a direct switch, the old panel must flush its state before its inline page reads it.
      render: () =>
        canvas && (
          <RoomCanvasPanel
            key={canvas.event.getId()}
            mx={client}
            room={room}
            event={canvas.event}
            onClose={closeCanvas}
            fullWidth={layout === 'filled'}
            libraries={clientConfig.mindroom?.canvas?.libraries === true}
            remote={clientConfig.mindroom?.canvas?.remoteAssets === true}
          />
        ),
    },
    ...(callFloats ? [] : [callPanel]),
    {
      id: 'transcript',
      destination: { excluded: 'ephemeral' },
      open: transcript.open,
      // Another panel takes its place for good; its own close brings back the call panel it
      // replaced (transcriptPanel.ts).
      close: transcript.dismiss,
      // The call controls and the call row open it in the call store.
      opensElsewhere: true,
      label: t('featureUi.calls.transcript.transcript'),
      covers: mobile,
      render: () => (
        <ResizablePanel
          side="end"
          storageKey={callTranscriptWidthStorageKey(ownUserId)}
          defaultWidth={CALL_DEFAULT_WIDTH}
          minContentWidth={CONVERSATION_MIN_WIDTH}
          maxPanelWidth={SIDE_PANEL_MAX_WIDTH}
          passthrough={mobile}
          resizeLabel={t('featureUi.calls.window.resizeTranscript')}
          collapseLabel={t('featureUi.calls.panel.dismiss')}
          onCollapse={transcript.close}
          testId="resizable-transcript-panel"
        >
          <Suspense fallback={null}>
            <LiveTranscriptPanel room={room} onClose={transcript.close} />
          </Suspense>
        </ResizablePanel>
      ),
    },
    {
      id: 'subagents',
      destination: { id: 'room/panel/subagents' },
      open: subagents.open,
      close: subagents.close,
      // Open in the store (navigation/subagentsPanel.ts), which a sub-agent job in the jobs bar
      // sets too; the room then makes room for it (below).
      show: subagents.show,
      label: t('mindroomUi.subagents.title'),
      covers: mobile,
      // Its runs' transcripts read like the live transcript, so it grows no wider.
      render: () => (
        <ResizablePanel
          side="end"
          storageKey={subagentsWidthStorageKey(ownUserId)}
          defaultWidth={CALL_DEFAULT_WIDTH}
          minContentWidth={CONVERSATION_MIN_WIDTH}
          maxPanelWidth={SIDE_PANEL_MAX_WIDTH}
          passthrough={mobile}
          resizeLabel={t('mindroomUi.subagents.resize')}
          collapseLabel={t('mindroomUi.subagents.hide')}
          onCollapse={subagents.close}
          testId="resizable-subagents-panel"
        >
          <Suspense fallback={null}>
            <SubagentsPanelPart
              room={room}
              threadId={subagentConversation(threadId, viewMode === 'classic')}
              onClose={subagents.close}
              // A fork draft's thread is read-only, so its jobs bar stops nothing, nor does the panel.
              readOnly={isForkDraft}
            />
          </Suspense>
        </ResizablePanel>
      ),
    },
    {
      id: 'workflow',
      destination: { id: 'room/panel/workflow' },
      open: workflowPanel.open,
      close: workflowPanel.close,
      label: t('mindroomUi.workflowRun.title'),
      covers: mobile,
      render: () => (
        <ResizablePanel
          side="end"
          storageKey={workflowRunWidthStorageKey(ownUserId)}
          defaultWidth={CALL_DEFAULT_WIDTH}
          minContentWidth={CONVERSATION_MIN_WIDTH}
          maxPanelWidth={SIDE_PANEL_MAX_WIDTH}
          passthrough={mobile}
          resizeLabel={t('mindroomUi.workflowRun.panel.resize')}
          collapseLabel={t('mindroomUi.workflowRun.panel.hide')}
          onCollapse={workflowPanel.close}
          testId="resizable-workflow-panel"
        >
          <Suspense fallback={null}>
            {workflowPanel.run && (
              <WorkflowPanelPart
                room={room}
                run={workflowPanel.run}
                threadId={
                  workflowPanel.threadId !== undefined ? workflowPanel.threadId : (threadId ?? null)
                }
                onClose={workflowPanel.close}
                readOnly={isForkDraft}
              />
            )}
          </Suspense>
        </ResizablePanel>
      ),
    },
    {
      id: 'attachments',
      destination: { excluded: 'ephemeral' },
      open: attachmentsOpen,
      close: attachments.clearAll,
      label: attachmentLabel,
      yieldsTo: ['call', 'transcript'],
      covers: mobile,
      render: () =>
        activeTab && (
          <ResizablePanel
            side="end"
            storageKey={attachmentsWidthStorageKey(ownUserId)}
            defaultWidth={560}
            minContentWidth={CONVERSATION_MIN_WIDTH}
            maxPanelWidth={SIDE_PANEL_MAX_WIDTH}
            passthrough={mobile}
            resizeLabel={t('sharedUi.attachmentViewer.resize')}
            collapseLabel={closeAttachmentsLabel}
            onCollapse={attachments.clearAll}
            testId="resizable-attachments-panel"
          >
            <AttachmentSidePanel
              tabs={attachments.tabs}
              activeTab={activeTab}
              folded={folded}
              onSelect={attachments.select}
              onCloseTab={attachments.closeTab}
              onModeChange={attachments.setMode}
              onPopOut={attachments.popOutActive}
              onCloseAll={attachments.clearAll}
            />
          </ResizablePanel>
        ),
    },
    ...pluginPanels.map((panel): PanelEntry => ({
      id: panel.id,
      destination: getRoomSidePanelBinding(panel),
      open: pluginPanel?.id === panel.id,
      close: closePluginPanel,
      show: () => showPluginPanel(panel),
      label: panel.label,
      covers: mobile,
      ownFrame: panel.frame === 'own',
      render: () => {
        const content = (
          <PluginSidePanel
            panel={panel}
            roomId={roomId}
            request={pluginPanel?.request}
            onClose={closePluginPanel}
          />
        );
        // One that draws its own frame has no box of the room's either: it sizes itself.
        if (panel.frame === 'own') return content;
        return (
          <ResizablePanel
            side="end"
            storageKey={pluginPanelWidthStorageKey(ownUserId, panel.id)}
            defaultWidth={CALL_DEFAULT_WIDTH}
            minContentWidth={CONVERSATION_MIN_WIDTH}
            maxPanelWidth={SIDE_PANEL_MAX_WIDTH}
            passthrough={mobile}
            openStrip={panel.title === 'own' && panel.frameControls !== 'own'}
            resizeLabel={t('mindroomUi.plugins.sidePanel.resize', { label: panel.label })}
            collapseLabel={t('mindroomUi.plugins.sidePanel.close', { label: panel.label })}
            onCollapse={closePluginPanel}
            testId="resizable-plugin-panel"
          >
            {content}
          </ResizablePanel>
        );
      },
    })),
    {
      id: 'members',
      destination: { id: 'room/panel/members' },
      open: membersShown,
      close: closeMembers,
      show: () => setMembersOpen(true),
      yieldsTo: overviewOrigin ? ['call', 'transcript', 'thread'] : ['call', 'transcript'],
      covers: false,
      render: () => (
        <ResizableMembersPanel onClose={closeMembers}>
          <MembersDrawer key={roomId} room={room} members={members} />
        </ResizableMembersPanel>
      ),
    },
    {
      // A second thread beside the open one (Open in second column), never on phones. It has no
      // frame: it never fills the room nor folds.
      id: 'thread',
      destination: { excluded: 'ephemeral' },
      open: !!kept,
      close: closeSecond,
      covers: false,
      render: () =>
        kept &&
        secondRoom &&
        (secondFits ? (
          <AttachmentDockContext value={kept.roomId === roomId ? attachmentDock : undefined}>
            <ChatUiActionContext value={kept.roomId === roomId ? uiActions : undefined}>
              <PluginPanelControlsContext
                value={kept.roomId === roomId ? pluginPanelControls : undefined}
              >
                <SecondThreadPanel
                  room={secondRoom}
                  threadId={kept.rootId}
                  showRoomName={!!overviewOrigin || kept.roomId !== roomId}
                  onExpand={navigateKept}
                  onSwap={swapThreads}
                  autoFocus={second.focus}
                  verified={second.verified}
                  onClose={closeSecond}
                  onGone={noteSecondGone}
                  widthKey={secondThreadWidthStorageKey(ownUserId)}
                />
              </PluginPanelControlsContext>
            </ChatUiActionContext>
          </AttachmentDockContext>
        ) : (
          <SecondThreadRecovery
            room={secondRoom}
            threadId={kept.rootId}
            onOpen={swapThreads ?? navigateKept}
            onClose={closeSecond}
            onGone={noteSecondGone}
          />
        )),
    },
  ];
  const { shown, layout, setLayout, request } = useRoomPanels(roomId, panels);
  const secondThread = useSecondThreadControl(second, roomId, request);
  const liveMain = main && routeReady && second.canMove(main) ? main : undefined;
  const store = useStore();
  const promoteKept = (swapFrom?: typeof liveMain) => {
    if (!kept || !second.allows(kept)) return;
    if (swapFrom) {
      if (!second.move(swapFrom)) return;
    } else saveThreadReadingPlace(client, store, kept);
    navigateRoomThread(kept.roomId, kept.rootId, undefined, {
      replace: !!threadId || isForkDraft,
      preserveOverviewOrigin: true,
      preserveRoomOrigin: true,
    });
  };
  const navigateKept = () => promoteKept();
  const swapThreads = liveMain && kept ? () => promoteKept(liveMain) : undefined;
  const keepMain =
    liveMain && !kept
      ? (exit: () => void) => {
          if (!second.canMove(liveMain)) return;
          request('thread', () => {
            if (second.move(liveMain)) exit();
          });
        }
      : undefined;
  const secondSurface = shown?.id === 'thread';
  const secondShown = secondFits && secondSurface ? kept?.rootId : undefined;
  // The return shortcut, transcript and sub-agent jobs ask for their panels as the room's own
  // buttons do, even if the panel is already open but folded.
  useEffect(() => {
    const takeRequest = () => {
      if (store.get(callPanelRequestAtom)?.roomId !== roomId) return;
      store.set(callPanelRequestAtom, undefined);
      if (store.get(callPanelRoomAtom) === roomId) request('call', () => undefined);
    };
    // Returning from another room sets the request before this room is shown.
    takeRequest();
    return store.sub(callPanelRequestAtom, takeRequest);
  }, [request, roomId, store]);
  useEffect(
    () =>
      store.sub(transcriptPanelAtom, () => {
        if (store.get(transcriptPanelAtom)?.roomId === roomId)
          request('transcript', () => undefined);
      }),
    [request, roomId, store]
  );
  // A sub-agent job of another conversation (the room's jobs bar lists every thread's) shows that
  // conversation, so the panel lists its run.
  const subagentsShown = useLatestRef({ threadId, classic: viewMode === 'classic' });
  useEffect(() => {
    const bind = (
      panelAtom: typeof subagentsPanelAtom | typeof workflowRunPanelAtom,
      panelId: 'subagents' | 'workflow'
    ) =>
      store.sub(panelAtom, () => {
        const opened = store.get(panelAtom);
        if (opened?.roomId !== roomId) return;
        request(panelId, () => undefined);
        const shown = subagentsShown.current;
        const target = conversationToShow(opened.threadId, shown.threadId, shown.classic);
        if (target === null) navigateRoom(roomId);
        else if (target !== undefined) navigateRoomThread(roomId, target);
      });
    const unsubSub = bind(subagentsPanelAtom, 'subagents');
    const unsubWf = bind(workflowRunPanelAtom, 'workflow');
    return () => {
      unsubSub();
      unsubWf();
    };
  }, [navigateRoom, navigateRoomThread, request, roomId, store, subagentsShown]);
  const folded = layout === 'folded';
  // What a plugin's code may do with its panels here (useRoomSidePanel). It may call long after it
  // got these, once a save ends, say: they act on the room and the panel shown then, and not at all
  // once this page has gone.
  const shownId = shown?.id;
  const now = useLatestRef({
    roomId,
    shownId,
    layout,
    pluginRequest: pluginPanel?.request,
    threadId,
    mobile,
    pluginPanels,
    dock,
    dockEnabled,
  });
  const alive = useAlive();
  const handleDock = useCallback<NonNullable<ContextType<typeof AttachmentDockContext>>['dock']>(
    (descriptor, mode) => {
      const owner = descriptor.source.owner;
      if (
        !alive() ||
        !now.current.dockEnabled ||
        now.current.dock !== dock ||
        owner?.roomId !== roomId ||
        owner.redacted ||
        !isJoinedRoom(room)
      )
        return;
      request('attachments', () => dock(descriptor, mode));
    },
    [alive, dock, now, request, room, roomId]
  );
  const attachmentDock = useMemo(
    () => (dockEnabled ? { dock: handleDock, roomId } : undefined),
    [dockEnabled, handleDock, roomId]
  );
  // Beside the conversation the shown panel has a frame, which fills the room with it or folds it
  // to a tab at the room's edge. Phones show the panel over the conversation, with no frame; the
  // members, a list their header button already shows and hides, have none either. A panel that
  // draws its own frame gets its layout on phones too. The frame keeps its identity while the
  // layout stays, and acts only in the room it came from.
  const frameLabel = !mobile || shown?.ownFrame ? shown?.label : undefined;
  const frame = useMemo<PanelFrame | undefined>(
    () =>
      shownId === undefined || frameLabel === undefined
        ? undefined
        : {
            label: frameLabel,
            layout,
            fillLabel: t('mindroomUi.sidePanel.fill', { label: frameLabel }),
            foldLabel: t('mindroomUi.sidePanel.fold', { label: frameLabel }),
            setLayout: (next) => {
              if (now.current.roomId === roomId) setLayout(shownId, next);
            },
          },
    [frameLabel, layout, now, roomId, setLayout, shownId, t]
  );
  // One open beside a visit to a thread counts. An explicit request may claim the next
  // thread before a same-room navigation commits, so clear the claim only on a route change.
  const calledBeside = useRef<{ roomId: string; threadId: string }>(undefined);
  useEffect(() => {
    const called = calledBeside.current;
    if (called?.roomId !== roomId || called.threadId !== threadId) calledBeside.current = undefined;
  }, [roomId, threadId]);
  // `open` and `close` keep their identity while the room shows, so plugin code that depends on them
  // does not run again when another panel shows or the panels' labels change with the language.
  const openPluginPanel = useCallback(
    (id: string, panelRequest: unknown, targetThread?: string) => {
      const panel = now.current.pluginPanels.find((candidate) => candidate.id === id);
      if (!alive() || now.current.roomId !== roomId || !panel) return;
      if (targetThread) calledBeside.current = { roomId, threadId: targetThread };
      request(id, () => showPluginPanel(panel, panelRequest));
    },
    [alive, now, request, roomId, showPluginPanel]
  );
  useEffect(() => {
    const takeRequest = () => {
      const pending = store.get(pendingRoomDestinationAtom);
      // The source room still listens while navigation hands off to a different room.
      if (pending?.roomId !== roomId || !('id' in pending)) return;
      store.set(pendingRoomDestinationAtom, undefined);
      openPluginPanel(pending.id, pending.request, pending.threadId);
    };
    const pending = store.get(pendingRoomDestinationAtom);
    if (pending && 'id' in pending && pending.roomId !== roomId)
      store.set(pendingRoomDestinationAtom, undefined);
    else takeRequest();
    return store.sub(pendingRoomDestinationAtom, takeRequest);
  }, [openPluginPanel, roomId, store]);
  // It takes a new identity whenever the room shows another thread, so a renderer's effect that
  // depends on it asks again, also in a card that stays mounted as its thread opens.
  const openPluginPanelBesideThread = useCallback<PluginPanelControls['openBesideThread']>(
    (id, besideThread, panelRequest) => {
      const {
        shownId: shownNow,
        threadId: threadNow,
        mobile: phone,
        pluginPanels: panels,
      } = now.current;
      const panel = panels.find((candidate) => candidate.id === id);
      const called = calledBeside.current;
      if (
        !alive() ||
        now.current.roomId !== roomId ||
        threadNow !== threadId ||
        besideThread !== threadId ||
        (called?.roomId === roomId && called.threadId === besideThread) ||
        !panel
      ) {
        return;
      }
      // A newly mounted thread's root can run before the room consumes the request.
      const pending = store.get(pendingRoomDestinationAtom);
      if (
        pending?.roomId === roomId &&
        'id' in pending &&
        pending.threadId === besideThread &&
        panels.some(({ id: panelId }) => panelId === pending.id)
      )
        return;
      calledBeside.current = { roomId, threadId: besideThread };
      if (phone) return;
      // Shown already, folded or filling the room, it stays so.
      if (shownNow === id) showPluginPanel(panel, panelRequest);
      else if (shownNow === undefined || (shownNow === 'members' && panel.opensOverMembers)) {
        request(id, () => showPluginPanel(panel, panelRequest));
      }
    },
    [alive, now, request, roomId, showPluginPanel, store, threadId]
  );
  const closeShownPluginPanel = useCallback<PluginPanelControls['close']>(
    (id) => {
      if (alive() && now.current.roomId === roomId && now.current.shownId === id) {
        closePluginPanel();
      }
    },
    [alive, closePluginPanel, now, roomId]
  );
  // Folded to a tab, a panel shows nothing of its request, so it does not count. It reads the room
  // as it is when called, so it keeps its identity while the room shows.
  const showsPluginRequest = useCallback<PluginPanelControls['showsRequest']>(
    (id, panelRequest) => {
      const { roomId: roomNow, shownId: shownNow, layout: layoutNow, pluginRequest } = now.current;
      if (!alive() || roomNow !== roomId || shownNow !== id || layoutNow === 'folded') return false;
      try {
        return JSON.stringify(pluginRequest) === JSON.stringify(panelRequest);
      } catch {
        // A request JSON cannot hold, such as one with a BigInt or a cycle, matches nothing.
        return false;
      }
    },
    [alive, now, roomId]
  );
  // Known once the room has the event the address names, which may be a reply, and the server has
  // confirmed the root, which a new thread's first message waits for.
  const shownThread = routeReady && isConfirmedMatrixEventId(threadId) ? threadId : undefined;
  const { appendToShownThread, mainThreadDraftRef } = useShownThreadComposer(
    room,
    isForkDraft ? undefined : shownThread
  );
  const pluginPanelControls = useMemo<PluginPanelControls>(
    () => ({
      shown: shownId,
      thread: shownThread,
      appendToShownThread,
      open: openPluginPanel,
      openBesideThread: openPluginPanelBesideThread,
      close: closeShownPluginPanel,
      showsRequest: showsPluginRequest,
    }),
    [
      appendToShownThread,
      closeShownPluginPanel,
      openPluginPanel,
      openPluginPanelBesideThread,
      showsPluginRequest,
      shownId,
      shownThread,
    ]
  );

  const showCanvas = useCallback(
    (event: MatrixEvent, filled = false) =>
      request('canvas', () => {
        setShownCanvas({ event, conversation });
        setLayout('canvas', filled ? 'filled' : 'beside');
      }),
    [conversation, request, setLayout]
  );
  const onComputerToggle = useCallback(() => {
    if (computer.open) toggleComputer();
    else destinations.open({ destination: 'room/panel/computer', source: { roomId, threadId } });
  }, [computer.open, destinations, roomId, threadId, toggleComputer]);
  /**
   * The header's toggle of a panel it opens by itself, the members or a plugin's: folded, the
   * panel unfolds as its tab unfolds it, with what it shows.
   */
  const onPanelToggle = (id: string) => {
    const panel = panels.find((candidate) => candidate.id === id);
    if (!panel?.show) return;
    if (shown?.id !== id) {
      if ('id' in panel.destination)
        destinations.open({ destination: panel.destination.id, source: { roomId, threadId } });
      else request(id, panel.show);
    } else if (folded) setLayout(id, 'beside');
    else panel.close();
  };

  // While the person controls a computer, agents may not take the view away from it.
  const controlling = computerOpen && computer.interaction.locked;
  const controlledAgent = computer.interaction.agentUserId;
  const powerLevels = usePowerLevels(room);
  const permissions = useRoomPermissions(useRoomCreators(room), powerLevels);
  const subRoomRefusal = useListRoomsRefusal(room);
  const offersSubRooms = useOffersSubRooms(room);
  const developerTools = useSettingValue(settingsAtom, 'developerTools');
  const pinCount = usePinnedEventIds(room).length;
  const findComputer = (target: ResolvedDestination, intent: DestinationRequest) => {
    const name = intent.initiator === 'agent' ? intent.senderAgentUserId : target.params.agent;
    if (!name) return computerTarget.agents[0];
    return computerTarget.agents.find(
      (agent) =>
        agent.userId === name ||
        agent.userId.split(':')[0] === `@${name}` ||
        agent.userId.split(':')[0] === `@mindroom_${name}`
    );
  };
  const findCanvas = (target: ResolvedDestination) => {
    const id = target.params.eventId ?? conversationCanvases[0]?.canvasId;
    const event = id ? room.findEventById(id) : undefined;
    return event && readChatUiAction(event, ownUserId, room)?.action === 'show_canvas'
      ? event
      : undefined;
  };
  const findPlugin = (target: ResolvedDestination) =>
    target.plugin &&
    pluginPanels.find((panel) => {
      const binding = getRoomSidePanelBinding(panel);
      return 'id' in binding && binding.id === target.id;
    });
  const evaluate: RoomDestinationHost['evaluate'] = (target, intent) => {
    if (target.id === 'room/panel/computer' && !findComputer(target, intent)) return 'unavailable';
    if (target.id === 'room/panel/canvas' && (!canvasEnabled || inCall || !findCanvas(target)))
      return 'unavailable';
    if (target.id === 'room/panel/workflow' && !workflowPanel.run) return 'unavailable';
    if (target.id === 'room/panel/subagents' && !hasMindroomAgents) return 'unavailable';
    if (target.definition.kind === 'plugin_panel' && !findPlugin(target))
      return 'pluginUnavailable';
    if (
      (target.id === 'room/settings/mindroom' ||
        target.id === 'room/dialog/triggers' ||
        target.id === 'room/dialog/schedules') &&
      !hasMindroomAgents
    )
      return 'unavailable';
    if (target.id === 'room/settings/developer-tools' && !developerTools) return 'unavailable';
    if (target.id === 'room/dialog/pins' && !pinCount) return 'unavailable';
    if (target.id === 'room/dialog/invite' && !permissions.action('invite', ownUserId))
      return 'permission';
    if (target.id === 'room/dialog/new-sub-room' && (!offersSubRooms || subRoomRefusal))
      return 'permission';
    return undefined;
  };
  const open: RoomDestinationHost['open'] = (target, intent) => {
    if (
      target.definition.kind === 'room_settings_root' ||
      target.definition.kind === 'room_settings_page'
    ) {
      const page = Object.values(RoomSettingsPage).find(
        (value) => target.id === `room/settings/${value}`
      );
      store.set(roomSettingsAtom, (open) => ({
        roomId,
        page,
        request: (open?.request ?? 0) + 1,
        initialSetting: target.params.setting,
      }));
      return;
    }
    if (target.definition.kind === 'plugin_panel') {
      const panel = findPlugin(target);
      if (panel) openPluginPanel(panel.id, undefined);
      return;
    }
    switch (target.id) {
      case 'room/panel/members':
        request('members', () => setMembersOpen(true));
        break;
      case 'room/panel/computer': {
        const agent = findComputer(target, intent);
        if (agent) request('computer', () => showComputer(agent.userId));
        break;
      }
      case 'room/panel/subagents':
        request('subagents', subagents.show);
        break;
      case 'room/panel/canvas': {
        const event = findCanvas(target);
        if (event) showCanvas(event);
        break;
      }
      case 'room/panel/workflow':
        setLayout('workflow', 'beside');
        break;
      case 'room/dialog/triggers':
        store.set(roomTriggersDialogAtom, {
          roomId,
          triggerId: target.params.triggerId,
          opener: intent.opener,
        });
        break;
      case 'room/dialog/schedules':
        store.set(roomSchedulesDialogAtom, { roomId, opener: intent.opener });
        break;
      case 'room/dialog/invite':
      case 'room/dialog/jump-to-time':
      case 'room/dialog/new-sub-room':
      case 'room/dialog/pins':
        store.set(roomDestinationDialogAtom, { roomId, id: target.id, opener: intent.opener });
        break;
      default:
        store.set(destinationNoticeAtom, 'unavailable');
    }
  };
  const handlers = useLatestRef({ evaluate, open });
  useLayoutEffect(
    () =>
      registerRoom({
        roomId,
        threadId,
        controlling,
        controlledAgent,
        evaluate: (target, intent) => handlers.current.evaluate(target, intent),
        open: (target, intent) => handlers.current.open(target, intent),
      }),
    [registerRoom, roomId, threadId, controlling, controlledAgent, handlers]
  );
  useEffect(() => {
    if (!routeReady) return;
    const pending = store.get(pendingRoomDestinationAtom);
    if (!pending || !('destination' in pending) || pending.roomId !== roomId) return;
    store.set(pendingRoomDestinationAtom, undefined);
    const denial =
      pending.threadId !== threadId ? 'roomUnavailable' : destinations.evaluate(pending.request);
    if (denial) store.set(destinationNoticeAtom, denial);
    else handlers.current.open(pending.destination, pending.request);
  }, [destinations, handlers, roomId, routeReady, store, threadId]);
  useEffect(
    () => () => {
      if (store.get(roomDestinationDialogAtom)?.roomId === roomId)
        store.set(roomDestinationDialogAtom, undefined);
    },
    [store, roomId]
  );

  const unavailable = useCallback(
    (action: ChatUiAction): string | undefined => {
      if (action.action === 'show_canvas') {
        if (!canvasEnabled) return t('mindroomUi.uiActions.canvasDisabled');
        if (inCall) return t('mindroomUi.uiActions.canvasDuringCall');
        return controlling ? t('mindroomUi.uiActions.releaseControl') : undefined;
      }
      const code = destinations.evaluate(chatUiActionToDestination(action, roomId));
      return code && t(destinationReasonKey(code));
    },
    [canvasEnabled, controlling, destinations, inCall, roomId, t]
  );
  const perform = useCallback(
    (action: ChatUiAction) => {
      if (action.action === 'show_canvas') showCanvas(action.event);
      else destinations.open(chatUiActionToDestination(action, roomId));
    },
    [destinations, roomId, showCanvas]
  );

  // The Full view shows no thread routes, so an action from a thread brings the threads back.
  const showConversation = useCallback(
    (target: string | undefined) => {
      if (!target) {
        navigateRoom(roomId);
        return;
      }
      if (viewMode === 'classic') setViewMode('threaded');
      navigateRoomThread(roomId, target);
    },
    [navigateRoom, navigateRoomThread, roomId, setViewMode, viewMode]
  );

  // With canvases off, a canvas asks for a text version in its thread's draft, never over work.
  const textRequest = useMemo(() => {
    const offer = (threadId: string | undefined, text: string) =>
      composerOfferAtom([ownUserId, roomId, threadId], [createParagraphElement(text)], confirmed);
    const fill = (action: ChatUiAction, text: string) => {
      if (store.get(offer(action.threadId, text)) !== 'empty') return;
      const draftKey = getRoomInputDraftKey(ownUserId, roomId, action.threadId);
      store.set(roomIdToMsgDraftAtomFamily(draftKey), [createParagraphElement(text)]);
      // Opened unless it shows: the thread in a view on screen, the room alone or beside a thread.
      const shown = store
        .get(shownConversationViewsAtom)
        .some((v) => v.roomId === roomId && v.threadId === action.threadId);
      if (!shown && (action.threadId || threadId)) showConversation(action.threadId);
    };
    return { offer, fill };
  }, [ownUserId, roomId, showConversation, store, threadId]);

  const uiActions = useChatUiActions({
    mx: client,
    room,
    threadId,
    autoOpenFromHomeservers: clientConfig.mindroom?.uiActions?.autoOpenFromHomeservers,
    ready: routeReady,
    perform,
    navigate: showConversation,
    unavailable,
    openCanvasId,
    textRequest: canvasEnabled ? undefined : textRequest,
  });

  // A canvas chosen in the header may still load; any change of what the side panel shows
  // (or of the conversation, or which thread the second thread panel shows) since then wins over
  // its late answer.
  const panelContext = [
    conversation,
    openCanvasId ?? '',
    secondShown ?? '',
    ...panels.filter((panel) => panel.open).map((panel) => panel.id),
  ].join('\n');
  const {
    activate: activateUiAction,
    read: readUiAction,
    unavailable: uiActionUnavailable,
    textRequest: uiActionTextRequest,
  } = uiActions;
  const onCanvasOpen = useOpenCanvasById(client, room, panelContext, activateUiAction);

  // The Canvases page opens its canvas across the whole room; during a call, the conversation shows
  // its request with the reason instead.
  const openRequestedCanvas = useCallback(
    (event: MatrixEvent) => {
      if (!inCall && readUiAction(event)?.action === 'show_canvas') showCanvas(event, true);
    },
    [inCall, readUiAction, showCanvas]
  );
  useCanvasOpenRequest(client, room, canvasEnabled, openRequestedCanvas);

  // On phones a panel covers the conversation, unless it draws its own frame and is folded; filling
  // the room, it takes the conversation's place. The conversation stays mounted under it, with its
  // draft and a recording in progress, out of reach and out of sight (conversationBehindPanelAtom),
  // as under a plugin's cover.
  const behindPanel = (!!shown?.covers && !(shown.ownFrame && folded)) || layout === 'filled';
  const conversationRef = useRef<HTMLDivElement>(null);
  useInert(conversationRef, behindPanel);
  // Both the live panel and its recovery strip report focus as they go, however they closed.
  useEffect(() => {
    const hadFocus = secondHadFocus.current;
    secondHadFocus.current = false;
    const box = conversationRef.current;
    if (
      !hadFocus ||
      secondShown ||
      mobile ||
      panePaused ||
      behindPanel ||
      !box ||
      !canReturnSecondThreadFocus(box)
    )
      return;
    for (const selector of MAIN_FOCUS_TARGETS) {
      const target = Array.from(box.querySelectorAll<HTMLElement>(selector)).find(
        (element) => !element.closest('[inert], [aria-hidden="true"]')
      );
      target?.focus({ preventScroll: true });
      if (target === box.ownerDocument.activeElement) break;
    }
  }, [behindPanel, mobile, panePaused, secondShown, secondSurface]);
  const setBehindPanel = useSetAtom(conversationBehindPanelAtom);
  useLayoutEffect(() => {
    if (!behindPanel) return undefined;
    setBehindPanel(true);
    // Focus left in it, as in the composer when a click on Fill does not take the focus (Safari),
    // goes: a browser need not move it off an element that turns inert, and keys would reach it.
    const box = conversationRef.current;
    const focused = box?.ownerDocument.activeElement;
    if (focused && box?.contains(focused)) (focused as HTMLElement).blur();
    return () => setBehindPanel(false);
  }, [behindPanel, setBehindPanel]);
  const sidePanelHostRef = useRef<HTMLDivElement>(null);
  const shownRef = useLatestRef(shown);
  useOpenThreadBesideShortcut(secondThread, () => {
    const panelCard = shownRef.current ? focusedCompactCard(sidePanelHostRef.current) : undefined;
    const focused = panelCard ?? focusedCompactCard(conversationRef.current);
    if (!focused) return undefined;
    if (!panelCard && store.get(conversationHiddenAtom)) {
      // A plugin cover hides the conversation, not its own cards.
      const onVisibleCover =
        !store.get(conversationBehindPanelAtom) &&
        !store.get(conversationUnderThreadAtom) &&
        store.get(conversationCoveredAtom) &&
        !!focused.closest('[data-conversation-cover]');
      if (!onVisibleCover) return undefined;
    }
    return focused;
  });
  const callFloatsRef = useLatestRef(callFloats);
  const { close: closeTranscript } = transcript;
  const closeCoveringPanel = useCallback(() => {
    const current = shownRef.current;
    if (!current) return;
    if (current.id === 'transcript') {
      closeTranscript();
    } else {
      current.close();
    }
  }, [closeTranscript, shownRef]);
  const closeCoveringPanelRef = useLatestRef(closeCoveringPanel);
  const beginPanelClose = useCallback(
    ({ dirSign }: { axisSign: 1 | -1; dirSign: 1 | -1 }): InteractiveSwipeScene | null => {
      const currentShown = shownRef.current;
      const host = sidePanelHostRef.current;
      const conversation = conversationRef.current;
      if (!currentShown || !host) return null;
      const extent = host.getBoundingClientRect().width;
      if (extent <= 0) return null;

      const startShownId = currentShown.id;
      const stage = layoutParentOf(host);
      const useBackdrop =
        startShownId === 'transcript' && !callFloatsRef.current && restoresCallPanel(store);
      if (!useBackdrop && !conversation) return null;

      const hostParent = stage ?? host.parentElement;
      if (stage) stage.dataset.swipePanelStage = '';

      let backdrop: HTMLDivElement | null = null;
      let underLayer: HTMLElement;
      if (useBackdrop) {
        backdrop = host.ownerDocument.createElement('div');
        backdrop.className = swipeCss.PanelSwipeBackdrop;
        backdrop.dataset.swipePanelBackdrop = '';
        backdrop.dataset.swiping = '';
        backdrop.setAttribute('aria-hidden', 'true');
        hostParent?.appendChild(backdrop);
        underLayer = backdrop;
      } else {
        conversation!.dataset.swipeUnderPanel = '';
        conversation!.dataset.swiping = '';
        underLayer = conversation!;
      }

      const dim = host.ownerDocument.createElement('div');
      dim.className = swipeCss.PanelSwipeDim;
      dim.dataset.swipePanelDim = '';
      dim.dataset.swiping = '';
      dim.setAttribute('aria-hidden', 'true');
      hostParent?.appendChild(dim);

      host.dataset.swiping = '';
      host.dataset.swipeShadow = '';

      const applyPositions = (offsetPx: number, progress: number) => {
        host.style.translate = `${offsetPx * dirSign}px 0`;
        underLayer.style.translate = `${-0.3 * extent * (1 - progress) * dirSign}px 0`;
        dim.style.opacity = String(PANEL_SWIPE_DIM_MAX_OPACITY * (1 - progress));
      };
      applyPositions(0, 0);

      let cleaned = false;
      const resetDom = () => {
        if (cleaned) return;
        cleaned = true;
        delete host.dataset.swiping;
        delete host.dataset.swipeShadow;
        host.style.translate = '';
        if (backdrop) {
          backdrop.remove();
        } else if (conversation) {
          delete conversation.dataset.swipeUnderPanel;
          delete conversation.dataset.swiping;
          conversation.style.translate = '';
        }
        dim.remove();
        if (stage) {
          delete stage.dataset.swipePanelStage;
        }
      };

      return {
        extent,
        update(offsetPx, progress) {
          applyPositions(offsetPx, progress);
        },
        settle(commit, durationMs, currentOffsetPx) {
          const currentProgress =
            extent > 0 ? Math.min(1, Math.max(0, currentOffsetPx / extent)) : 0;
          const startPanelX = currentOffsetPx * dirSign;
          const targetPanelX = (commit ? extent : 0) * dirSign;
          const startUnderX = -0.3 * extent * (1 - currentProgress) * dirSign;
          const targetUnderX = (commit ? 0 : -0.3 * extent) * dirSign;
          const startDimOpacity = PANEL_SWIPE_DIM_MAX_OPACITY * (1 - currentProgress);
          const targetDimOpacity = commit ? 0 : PANEL_SWIPE_DIM_MAX_OPACITY;
          return animateSwipeElements(
            [
              {
                element: host,
                keyframes: [
                  { translate: `${startPanelX}px 0` },
                  { translate: `${targetPanelX}px 0` },
                ],
              },
              {
                element: underLayer,
                keyframes: [
                  { translate: `${startUnderX}px 0` },
                  { translate: `${targetUnderX}px 0` },
                ],
              },
              {
                element: dim,
                keyframes: [
                  { opacity: String(startDimOpacity) },
                  { opacity: String(targetDimOpacity) },
                ],
              },
            ],
            durationMs
          );
        },
        commit() {
          if (shownRef.current?.id !== startShownId) return;
          flushSync(() => {
            closeCoveringPanelRef.current();
          });
          resetDom();
        },
        cleanup() {
          resetDom();
        },
      };
    },
    [callFloatsRef, closeCoveringPanelRef, shownRef, store]
  );
  // Covered on phones, one Room-level start-edge swipe closes any covering side panel uniformly.
  useEdgeSwipeBack(closeCoveringPanel, mobile && behindPanel && !!shown, {
    allowBodyStart: mobile && isMobileTouchPlatform(),
    bodyWithin: sidePanelHostRef,
    priority: SWIPE_PRIORITY.PANEL,
    begin: beginPanelClose,
  });

  const onThreadLoadError = useCallback(
    (failedThreadId: string) => {
      removeRecentThread(roomId, failedThreadId);
    },
    [roomId]
  );
  useRoomEscapeReadReceipts({ hideActivity, roomId, threadId });

  // The header's side panel controls, whose state the room owns, and the plugins' actions.
  const headerPanels: RoomViewHeaderProps = {
    viewOverride: {
      viewMode,
      availableViewModes,
      storedViewMode,
      setViewMode: roomTimelineFocus
        ? (mode) => {
            if (mode !== chosenViewMode) setViewMode(mode);
            navigateRoom(roomId, undefined, { replace: true });
          }
        : setViewMode,
    },
    computerAvailable: !!computerTarget.apiUrl,
    computerOpen,
    computerShown,
    onComputerToggle,
    canGiveMacAccess,
    macAccessActive,
    onOpenMacAccess,
    canvases: canvasEnabled && !inCall ? conversationCanvases : undefined,
    openCanvasId,
    onCanvasOpen,
    onCanvasClose: closeCanvas,
    shownPanel: folded ? undefined : shown?.id,
    onPanelToggle,
    pluginPanels,
    pluginActions,
    calls: (
      <Suspense fallback={null}>
        <HeaderCallButtons threadId={threadId} />
      </Suspense>
    ),
  };

  // The panel shown, keyed by which it is: opening or closing one moves it in or out, and one
  // taking another's place changes width without closing first. It holds the plugin panel controls
  // of the room it shows in, so one still moving out after a room switch acts on no other room.
  // A retiring attachments panel may animate its chrome away in this room only.
  const attachmentSlotKey = `attachments:${ownUserId}\0${roomId}`;
  const sidePanel = usePanelSlot(
    shown && (
      <PanelFrameProvider
        key={shown.id === 'attachments' ? attachmentSlotKey : shown.id}
        value={frame}
      >
        <PluginPanelControlsContext value={pluginPanelControls}>
          {shown.render()}
        </PluginPanelControlsContext>
      </PanelFrameProvider>
    ),
    false,
    (key) =>
      key === 'thread'
        ? !mobile && !panePaused && secondFits
        : !key.startsWith('attachments:') ||
          (!mobile && key === attachmentSlotKey && isJoinedRoom(room))
  );

  const panelExiting = !shown && !!sidePanel;
  const hostedCanvasId = shownId === 'canvas' ? openCanvasId : undefined;
  const lastHostedCanvas = useRef<{ roomId: string; eventId: string }>(undefined);
  useLayoutEffect(() => {
    if (!panelExiting) {
      lastHostedCanvas.current = hostedCanvasId ? { roomId, eventId: hostedCanvasId } : undefined;
    }
  }, [hostedCanvasId, panelExiting, roomId]);
  // The outgoing canvas still runs until the slot releases it. Keep its inline page parked,
  // without treating it as open for the header or for new navigation requests.
  const timelineCanvasId =
    panelExiting && lastHostedCanvas.current?.roomId === roomId
      ? lastHostedCanvas.current.eventId
      : openCanvasId;
  const timelineUiActions = useMemo(
    () => ({
      activate: activateUiAction,
      read: readUiAction,
      unavailable: uiActionUnavailable,
      textRequest: uiActionTextRequest,
      openCanvasId: timelineCanvasId,
    }),
    [activateUiAction, readUiAction, uiActionUnavailable, uiActionTextRequest, timelineCanvasId]
  );

  const wasBehindPanelRef = useRef(false);
  const visibleWidthRef = useRef(0);
  // The slot still renders the outgoing panel until its exit finishes. Don't let a retiring
  // full-width panel squeeze the conversation beside it, even for one commit.
  const parked = behindPanel || (panelExiting && wasBehindPanelRef.current);
  useLayoutEffect(() => {
    wasBehindPanelRef.current = parked;
    const box = conversationRef.current;
    if (parked || mobile || !box) return undefined;
    const measure = () => {
      const { width } = box.getBoundingClientRect();
      if (width > 0) visibleWidthRef.current = width;
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [parked, mobile]);
  const hiddenGeometry =
    mobile || !visibleWidthRef.current
      ? { inset: 0 }
      : {
          insetBlock: 0,
          insetInlineStart: 0,
          inlineSize: `min(${visibleWidthRef.current}px, 100%)`,
        };

  return (
    <PowerLevelsContextProvider value={powerLevels}>
      <RoomDestinationDialogs room={room} threadId={threadId} />
      <ChatUiActionContext value={timelineUiActions}>
        <PluginPanelControlsContext value={pluginPanelControls}>
          <SecondThreadContext value={secondThread}>
            <Box
              ref={conversationRef}
              data-conversation-behind-panel={String(behindPanel)}
              data-plugin-panel-open={shown && shown.id === pluginPanel?.id ? '' : undefined}
              grow="Yes"
              direction="Column"
              style={
                parked ? { ...HIDDEN_CONVERSATION_STYLE, ...hiddenGeometry } : CONVERSATION_STYLE
              }
            >
              {!parked && (
                <RoomMessageAnnouncer
                  room={room}
                  threadId={routedThreadId}
                  excludeThreadId={kept?.roomId === roomId ? secondShown : undefined}
                  myUserId={ownUserId}
                />
              )}
              <MessageLinkCards roomId={room.roomId}>
                <AttachmentDockContext value={attachmentDock}>
                  <RoomView
                    room={room}
                    eventId={eventId}
                    threadId={routedThreadId}
                    forkAt={sameRoomForkAt}
                    mainThreadDraftRef={mainThreadDraftRef}
                    crossRoomFork={crossRoomFork}
                    onExitCrossRoomFork={crossRoomFork ? handleExitCrossRoomFork : undefined}
                    focusEventInRoom={focusEventInRoom}
                    entryKey={entryKey}
                    entryPushed={entryPushed}
                    entryReturned={entryReturned}
                    hasMindroomAgents={hasMindroomAgents}
                    isAgentDm={isAgentDm}
                    joinRequestCount={joinRequestCount}
                    onThreadLoadError={onThreadLoadError}
                    onKeepThread={keepMain}
                    hasKeptThread={!!kept}
                    hasPluginPanel={!!pluginPanel}
                    keepThreadOverview={overviewOrigin}
                    allowKeepDrag={secondFits}
                    onSwapThreads={secondShown && second.verified ? swapThreads : undefined}
                    {...headerPanels}
                  />
                </AttachmentDockContext>
              </MessageLinkCards>
            </Box>
            {poppedOut && (
              <AttachmentDockContext value={attachmentDock}>
                <ViewerOverlay
                  focusDialog
                  label={poppedOut.descriptor.name}
                  onClose={attachments.closePoppedOut}
                >
                  <AttachmentViewer
                    key={poppedOut.id}
                    descriptor={poppedOut.descriptor}
                    mode={poppedOut.mode}
                    onModeChange={(mode) => attachments.setMode(poppedOut.descriptor.key, mode)}
                    requestClose={attachments.closePoppedOut}
                    headerActions={<DockAttachmentButton descriptor={poppedOut.descriptor} />}
                  />
                </ViewerOverlay>
              </AttachmentDockContext>
            )}
            <RoomPanelEdgeSwipeContext value={mobile && behindPanel}>
              {sidePanel && (
                <div
                  ref={sidePanelHostRef}
                  className={
                    mobile && behindPanel
                      ? swipeCss.PhoneSidePanelHost
                      : swipeCss.PhoneSidePanelPassthrough
                  }
                  data-side-panel-host=""
                  data-phone-side-panel-host={mobile && behindPanel ? '' : undefined}
                >
                  {sidePanel}
                </div>
              )}
            </RoomPanelEdgeSwipeContext>
            {/* A thread card dragged on the page drops at the room's end edge into B. */}
            {secondThread && secondFits && (
              <SecondThreadDropZone
                widthKey={secondThreadWidthStorageKey(ownUserId)}
                onOpen={secondThread.open}
              />
            )}
          </SecondThreadContext>
        </PluginPanelControlsContext>
      </ChatUiActionContext>
    </PowerLevelsContextProvider>
  );
}
