import {
  blockTransientDeparture,
  openLocalRoomAction,
  useLocalRoomActionHandoff,
  type LocalRoomAction,
  pendingRoomDestinationAtom,
  type PendingRoomDestination,
  useDestinationNavigator,
} from '../navigation/destinationContext';
import { destinationReasonKey, type DestinationBinding } from '../destinations/destinationRegistry';
import { chatUiActionToDestination } from '../matrix/protocol/chatUiProtocol';
import { useRoomDestinations } from './useRoomDestinations';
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
} from 'react';
import { flushSync } from 'react-dom';
import { NavigationType, useLocation, useNavigationType, useSearchParams } from 'react-router-dom';
import { useSetAtom, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { MatrixEvent, Room as MatrixRoom } from 'matrix-js-sdk';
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
import { useStartThreadFork } from '../threads/fork/useStartThreadFork';
import type { ViewedPlace } from '../navigation/viewedPlace';
import { useSetting } from '../preferences/useSetting';
import { settingsAtom } from '../preferences/settings';
import { desktopAccessModalAtom } from '../navigation/desktopAccessModal';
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
import { isPhoneMembersViewport, PanelRow, useMembersOverlay } from '../members/PanelRow';
import {
  CONVERSATION_MIN_WIDTH,
  ResizablePanel,
  SIDE_PANEL_MAX_WIDTH,
} from '../ui/panels/ResizablePanel';
import { layoutParentOf, usePanelSlot } from '../ui/panels/panelPresence';
import { type PanelFrame, PanelFrameProvider } from '../ui/panels/panelFrameContext';
import { type PanelMode, type RoomPanel, useRoomPanels } from '../ui/panels/roomPanels';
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
import {
  UnsavedPanelContext,
  useAllowKeptThreadReplacement,
  useUnsavedAnswers,
} from '../navigation/unsavedMessageAnswers';
import { useComputerShown, useConversationCanvases } from '../canvas/canvasIndex';
import { ChatUiActionContext, useChatUiActions } from '../ui-actions/ChatUiActionProvider';
import type { ChatUiAction } from '../matrix/protocol/chatUiProtocol';
import type { RoomViewHeaderProps } from './RoomViewHeader';
import { AttachmentDockContext } from '../messages/viewers/attachmentDock';
import { AttachmentViewer } from '../messages/viewers/AttachmentViewer';
import { DockAttachmentButton, ViewerOverlay } from '../messages/content/FileContent';
import { AttachmentSidePanel } from './AttachmentSidePanel';
import { useAttachmentTabs } from './useAttachmentTabs';
import { getForkKind } from '../routes/pathUtils';
import { RoomView, type RoomViewProps } from './RoomView';
import { useShownThreadComposer } from './useShownThreadComposer';
import { removeRecentThread } from '../event-store/threads/recentThreads';
import {
  isConfirmedMatrixEventId,
  isThreadRouteReady,
} from '../event-store/threads/threadRouteUtils';
import {
  getSameRoomForkAt,
  parseCrossRoomForkParams,
  threadForkDraftId,
  type ThreadForkRef,
} from '../event-store/threads/threadFork';
import { useRoomEscapeReadReceipts } from './useRoomEscapeReadReceipts';
import { focusedCompactCard } from '../threads/overview/compactCardKeys';
import { useRoomViewMode } from '../navigation/useRoomViewMode';
import {
  isReturnToRoom,
  destinationVisitState,
  readDestinationVisit,
} from '../routes/historyStack';
import { getRoomThreadExitTargetFromHistoryState } from '../routes/roomNavigateState';
import { useThreadRootEvent } from '../threads/useThreadRootEvent';
import { useInitializeOpenThread } from '../threads/useInitializeOpenThread';
import { RoomMessageAnnouncer } from '../timeline/RoomMessageAnnouncer';
import { useViewScopedState } from '../timeline/roomTimelineViewScope';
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
import { subagentsPanelAtom, useSubagentsPanel } from '../navigation/subagentsPanel';
import { SubagentsPanelPart } from '../subagents/SubagentsPanelPart';
import {
  conversationKey,
  moveConversationPanel,
  useConversationPanel,
  type ConversationPanel,
} from '../navigation/conversationPanels';
import { WorkflowPanelPart } from '../subagents/workflow/WorkflowPanelPart';
import { subagentConversation } from '../messages/live/subagentRunStore';
import { useCallViewFloats } from '../calls/window/callWindowState';
import { readRememberedPanel, saveRememberedPanel } from '../navigation/rememberedPanels';
import { lazyPart } from '../lib/lazyPart';
import { PluginSidePanel } from './PluginSidePanel';
import { MessageLinkCards } from './MessageLinkCards';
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
import {
  getRoomInputDraftKey,
  restoreTextToDraft,
  roomIdToMsgDraftAtomFamily,
} from '../composer/roomInputDrafts';
import { composerOfferAtom } from '../composer/uploadDraftOffers';
import { shownConversationViewsAtom } from '../navigation/conversationView';
import { createParagraphElement } from '../editor/utils';
import { BlockType } from '../editor/types';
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
  /** Opens it by the room's panel rule, for the header toggle or a destination. */
  show?: (mode?: PanelMode) => void;
  /** Dismisses the visible panel when that differs from local arbitration. */
  dismiss?: () => void;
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
  const visit = readDestinationVisit(location.state);
  return {
    eventId,
    roomIdOrAlias,
    hasThreadId: search.has('threadId'),
    routedThreadId: search.get('threadId') ?? undefined,
    focusEventInRoom: search.get('focusEvent') === '1',
    search,
    entryKey: location.key,
    navigationType: useNavigationType(),
    entryReturned: isReturnToRoom(location.state),
    entryRoomDestination: visit?.kind === 'room',
    visitId: visit?.visitId,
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
  return (
    <PanelRow>
      <RoomContent />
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
    navigationType,
    entryReturned,
    entryRoomDestination,
    visitId,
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
  const forkKind = getForkKind(search);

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
    // The entry outlives the queued action, including when revisited with Forward.
    if (threadLinkInFullView && !entryRoomDestination) setViewMode('threaded');
  }, [entryRoomDestination, setViewMode, threadLinkInFullView]);
  // The URL may name a reply; panels and agent requests belong to the thread's root.
  const threadId = useThreadRootEvent(room, routedThreadId);
  const roomNavigation = useRoomNavigate({ currentThreadId: threadId });
  const { navigatePath, navigateRoom, navigateRoomThread } = roomNavigation;
  const handoffLocalAction = useLocalRoomActionHandoff(roomNavigation);
  const handleExitCrossRoomFork = useCallback(() => {
    const exitTarget = getRoomThreadExitTargetFromHistoryState(window.history.state);
    if (exitTarget && exitTarget.roomId === roomId && exitTarget.exitPath && navigatePath) {
      navigatePath(exitTarget.exitPath, { replace: true });
      return;
    }
    navigateRoom(roomId, undefined, { replace: true });
  }, [navigatePath, navigateRoom, roomId]);
  const destinations = useDestinationNavigator();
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
  const setDesktopAccessModal = useSetAtom(desktopAccessModalAtom);
  const onOpenMacAccess = useCallback(() => {
    // The room can offer browser pairing or download even without the local desktop bridge.
    if (canGiveMacAccess) setDesktopAccessModal({ roomId });
  }, [canGiveMacAccess, roomId, setDesktopAccessModal]);

  const startFork = useStartThreadFork(room);
  const focusMainThread = useRef<() => void>(undefined);
  const panePaused = usePanePaused();
  const main = threadId && !isForkDraft ? { roomId, rootId: threadId } : undefined;
  const overviewOrigin = useSecondThreadOrigin(client, roomId, threadId);
  const second = useSecondThread({
    mx: client,
    main,
    locationKey: entryKey,
    onMoveArrival: showMovedSecond,
    enabled: !mobile && !panePaused,
  });
  const { thread: kept, room: secondRoom, close: closeSecond } = second;
  const secondFits = useSecondThreadFits();
  const secondHadFocus = useRef(false);
  const noteSecondGone = (hadFocus: boolean) => {
    secondHadFocus.current = hadFocus;
  };
  useInitializeOpenThread(room, threadId);
  const routeReady = isThreadRouteReady(room, routedThreadId);
  const store = useStore();
  const routedConversation = conversationKey(roomId, routedThreadId);
  const conversation = conversationKey(roomId, threadId);
  const [panel, updatePanel] = useConversationPanel(ownUserId, conversation, routedConversation);
  const alive = useAlive();
  const owner = useLatestRef(panePaused ? undefined : conversation);
  const { isHere, beside } = useMemo(
    () => ({ isHere: () => alive() && owner.current === conversation, beside: { asked: false } }),
    [alive, conversation, owner]
  );
  useLayoutEffect(
    () => moveConversationPanel(store, ownUserId, routedConversation, conversation),
    [conversation, ownUserId, routedConversation, store]
  );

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
  const canvas = canvasEnabled && panel?.kind === 'canvas' ? panel : undefined;
  const openCanvasId = canvas?.event.getId() ?? undefined;
  const closeCanvas = () => updatePanel((now) => (now?.kind === 'canvas' ? null : now));

  // A canvas does not open while this device is in a call (PANEL-09).
  const [callOpen, setCallOpen] = useCallPanel(roomId);
  const inCall = useInCall();
  // On desktop the call view floats over every page unless the person docked it here. The mode
  // alone: the room does not render again when the floating window moves.
  const callFloats = useCallViewFloats();
  const callInSidePanel = callOpen && !callFloats;
  const transcript = useTranscriptPanel(roomId);
  const subagents = useSubagentsPanel(roomId);
  const workflowPanel = panel?.kind === 'workflow' ? panel : undefined;
  const closeWorkflow = () => updatePanel((now) => (now?.kind === 'workflow' ? null : now));

  const dockEnabled = !mobile && !crossRoomFork;
  const attachments = useAttachmentTabs(room, panel, updatePanel, !mobile);
  const { activeTab, dock, poppedOut } = attachments;
  const attachmentLabel = t('sharedUi.attachmentViewer.attachments');
  const closeAttachmentsLabel = t('sharedUi.attachmentViewer.closeAll');

  const pluginClientConfig = usePluginClientConfig();
  const pluginPanels = usePluginSidePanels(registeredPlugins, pluginClientConfig);
  const pluginActions = usePluginHeaderActions(registeredPlugins, pluginClientConfig);
  const closeCall = () => setCallOpen(false);
  const membersOverPage = useMembersOverlay() || mobile;
  const [membersOverride, setMembersOverride] = useViewScopedState<PanelMode | false | undefined>(
    `${routedConversation}\n${visitId ?? entryKey}`,
    () => undefined
  );
  // Incoming opens and evictions only affect this visit. An overlay always uses the shared
  // drawer state, so navigation, Skip to Content and dictation can still dismiss it.
  const setMembers = (open: boolean, mode?: PanelMode) => {
    if (!membersOverPage && !isPhoneMembersViewport()) {
      setMembersOverride(open ? (mode ?? 'local') : mode === 'presentation' ? false : undefined);
      if (mode === 'presentation') return;
    } else if (mode !== 'presentation' || membersOverride) setMembersOverride(undefined);
    setMembersOpen(open);
  };
  const dismissMembers = () =>
    setMembers(false, membersOverride === 'presentation' ? 'presentation' : 'local');
  // A saved drawer yields to the pin, but an explicit opening can cover it for this visit.
  const membersShown = membersOverPage
    ? membersOpen
    : membersOverride !== undefined
      ? !!membersOverride
      : membersOpen && !kept;
  const savedPluginPanel = useMemo<ConversationPanel | undefined>(() => {
    const choice = readRememberedPanel(ownUserId, conversation, routedConversation);
    return choice && { ...choice, kind: 'plugin' };
  }, [ownUserId, conversation, routedConversation]);
  const pluginChoice = panel === undefined ? savedPluginPanel : panel;
  const pluginPanel =
    pluginChoice?.kind === 'plugin' &&
    pluginPanels.some(
      ({ id, remember }) => id === pluginChoice.id && (panel !== undefined || remember)
    )
      ? pluginChoice
      : undefined;
  const ownedPanel = panel ?? pluginPanel;
  const ownedLayout = ownedPanel?.layout ?? 'beside';
  const closePluginPanel = () =>
    updatePanel((active) =>
      active === undefined || (active?.kind === 'plugin' && active.id === pluginPanel?.id)
        ? null
        : active
    );
  const dismissPluginPanel = () => {
    if (!isHere() || !pluginPanel || now.current.pluginPanel !== pluginPanel) return;
    if (!pluginPanel.presented) savePanelChoice();
    now.current.pluginPanel = undefined;
    closePluginPanel();
  };
  const ownsPanelVisit = (pending: PendingRoomDestination) =>
    !pending.visitId || (pending.visitId === visitId && navigationType !== NavigationType.Pop);
  const matchPanelRequest = (pending: PendingRoomDestination | undefined) => {
    if (pending?.roomId !== roomId || !('id' in pending)) return undefined;
    if (!ownsPanelVisit(pending)) return undefined;
    const { id, threadId: target } = pending;
    const run = typeof pending.request === 'string' ? pending.request : undefined;
    const job = id === 'subagents' || (id === 'workflow' && !!run);
    const atTarget =
      target === undefined || target === (threadId ?? null) || target === (routedThreadId ?? null);
    return {
      job,
      run,
      atTarget,
      showHere:
        (job || pluginPanels.some((candidate) => candidate.id === id)) &&
        (atTarget || (job && viewMode === 'classic')),
    };
  };
  const openLocalAction = (action: LocalRoomAction) => {
    if (action.roomId !== roomId || !isHere()) return;
    if (
      action.id === 'triggers' ||
      action.id === 'schedules' ||
      matchPanelRequest(action)?.showHere
    )
      openLocalRoomAction(store, action, threadId ?? null);
    else handoffLocalAction(action, 'in-place');
  };
  const panelHandoff = matchPanelRequest(store.get(pendingRoomDestinationAtom))?.showHere;

  // The call side panel, while the call view does not float: a floating window is no side panel,
  // so the others neither close it nor are closed by it.
  const callPanel: PanelEntry = {
    id: 'call',
    destination: { excluded: 'ephemeral' },
    open: callInSidePanel,
    close: closeCall,
    // The call buttons, a ring and a call started elsewhere open it in the call store.
    opensElsewhere: !panePaused,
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
    ...(callFloats ? [] : [callPanel]),
    {
      id: 'transcript',
      destination: { excluded: 'ephemeral' },
      open: transcript.open,
      // Another panel replaces it for good, but dismissing it restores the call panel.
      close: transcript.dismiss,
      dismiss: transcript.close,
      // The call controls and the call row open it in the call store.
      opensElsewhere: !panePaused,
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
      id: 'canvas',
      layout: ownedLayout,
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
    {
      id: 'workflow',
      layout: ownedLayout,
      destination: { id: 'room/panel/workflow' },
      open: !!workflowPanel,
      close: closeWorkflow,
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
          onCollapse={closeWorkflow}
          testId="resizable-workflow-panel"
        >
          <Suspense fallback={null}>
            {workflowPanel && (
              <WorkflowPanelPart
                room={room}
                run={workflowPanel.run}
                threadId={workflowPanel.threadId}
                onClose={closeWorkflow}
                readOnly={isForkDraft}
              />
            )}
          </Suspense>
        </ResizablePanel>
      ),
    },
    {
      id: 'attachments',
      layout: ownedLayout,
      destination: { excluded: 'ephemeral' },
      open: !!activeTab,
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
      layout: ownedLayout,
      destination: getRoomSidePanelBinding(panel),
      open: !panelHandoff && pluginPanel?.id === panel.id,
      close: () => {
        if (pluginPanel?.id === panel.id) closePluginPanel();
      },
      dismiss: dismissPluginPanel,
      show: (mode) =>
        requestPluginPanel(
          panel.id,
          pluginPanel?.id === panel.id ? pluginPanel.request : undefined,
          mode
        ),
      label: panel.label,
      covers: mobile,
      ownFrame: panel.frame === 'own',
      render: () => {
        const content = (
          <PluginSidePanel
            panel={panel}
            roomId={roomId}
            request={pluginPanel?.request}
            onClose={dismissPluginPanel}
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
            onCollapse={dismissPluginPanel}
            testId="resizable-plugin-panel"
          >
            {content}
          </ResizablePanel>
        );
      },
    })),
    {
      id: 'subagents',
      destination: { id: 'room/panel/subagents' },
      open: subagents.open,
      close: subagents.close,
      show: (mode) =>
        request('subagents', () => store.set(subagentsPanelAtom, { roomId, run: undefined }), mode),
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
      id: 'members',
      destination: { id: 'room/panel/members' },
      open: membersShown,
      close: (mode) => setMembers(false, mode),
      show: (mode) => request('members', () => setMembers(true, mode), mode),
      yieldsTo: ['call', 'transcript', 'thread'],
      covers: false,
      render: () => (
        <ResizableMembersPanel onClose={dismissMembers}>
          <MembersDrawer key={roomId} room={room} members={members} onClose={dismissMembers} />
        </ResizableMembersPanel>
      ),
    },
    {
      // A second thread beside the open one (Open in second column), never on phones. It has no
      // frame: it never fills the room nor folds.
      id: 'thread',
      destination: { excluded: 'ephemeral' },
      open: !!kept,
      // Arbitration may hide the pin, but only its own Close can dismiss it.
      close: () => undefined,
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
                  openInHost={kept.roomId === roomId ? openLocalAction : undefined}
                  onExpand={navigateKept}
                  onSwap={swapThreads}
                  // Switching rooms can unmount the main fork and discard its staged files.
                  onAskOnTheSide={
                    panePaused || (isForkDraft && kept.roomId !== roomId)
                      ? undefined
                      : (ref, text) => askOnTheSide(ref, text, secondRoom)
                  }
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
  const savePanelChoice = (choice?: { id: string; request?: unknown }) =>
    saveRememberedPanel(ownUserId, conversation, routedConversation, choice);
  const {
    shown,
    layout,
    setLayout,
    request: requestPanel,
  } = useRoomPanels(roomId, panels, {
    save: (id, payload) => {
      savePanelChoice(
        pluginPanels.some((plugin) => plugin.id === id && plugin.remember)
          ? { id, request: payload }
          : undefined
      );
      updatePanel((active) =>
        active === undefined || (active?.kind === 'plugin' && active.id !== id) ? null : active
      );
    },
    layout: (layout) => {
      if (ownedPanel)
        updatePanel((active) => {
          const current = active === undefined ? pluginPanel : active;
          return current && current.kind === ownedPanel.kind && current.layout !== layout
            ? { ...current, layout }
            : active;
        });
    },
  });
  const unsavedWork = useUnsavedAnswers();
  const allowKeptThreadReplacement = useAllowKeptThreadReplacement();
  const request = useCallback(
    (...asked: Parameters<typeof requestPanel>) => {
      if (!allowKeptThreadReplacement()) return false;
      requestPanel(...asked);
      return true;
    },
    [allowKeptThreadReplacement, requestPanel]
  );
  const requestPluginPanel = (id: string, payload: unknown, mode?: PanelMode) =>
    request(
      id,
      (layout) => {
        const current = mode === 'presentation' && pluginPanel?.id === id ? pluginPanel : undefined;
        if (!current || ownedLayout !== layout)
          updatePanel(
            current
              ? { ...current, layout }
              : { kind: 'plugin', id, request: payload, layout, presented: mode === 'presentation' }
          );
      },
      mode,
      payload
    );
  const clearMembersForSecond = useLatestRef(() => {
    if (membersOverPage && membersOpen) setMembersOpen(false);
    else if (membersOverride) setMembersOverride(undefined);
  });
  const requestSecond = useCallback(
    (id: string, show: () => void) =>
      request(id, () => {
        clearMembersForSecond.current();
        show();
      }),
    [clearMembersForSecond, request]
  );
  function showMovedSecond(to: ViewedPlace) {
    if (
      to.roomId === roomId &&
      (to.threadId === routedThreadId || (threadId !== undefined && to.threadId === threadId))
    )
      requestSecond('thread', () => undefined);
  }
  const secondThread = useSecondThreadControl(second, roomId, requestSecond);
  const liveMain = main && routeReady && second.canMove(main) ? main : undefined;
  const blockThreadMove = () =>
    blockTransientDeparture(store, unsavedWork, { clearStaleNotice: true });
  const promoteKept = (swapFrom?: typeof liveMain) => {
    if (!kept || !second.allows(kept) || blockThreadMove()) return;
    if (swapFrom) {
      if (!second.move(swapFrom, { roomId: kept.roomId, threadId: kept.rootId })) return;
    } else saveThreadReadingPlace(client, store, kept);
    navigateRoomThread(kept.roomId, kept.rootId, undefined, {
      replace: !!threadId || isForkDraft,
      preserveOverviewOrigin: true,
      preserveRoomOrigin: true,
      promoteKeptThread: true,
    });
  };
  const navigateKept = () => promoteKept();
  const swapThreads = liveMain && kept ? () => promoteKept(liveMain) : undefined;
  const keepMain: RoomViewProps['onKeepThread'] =
    liveMain && !second.occupied
      ? (exit, target) => {
          if (blockThreadMove() || !second.move(liveMain, target.roomId ? target : undefined))
            return;
          exit();
        }
      : undefined;
  const askOnTheSide = (target: ThreadForkRef, text?: string, sideRoom?: MatrixRoom) => {
    if (blockThreadMove()) return;
    const source = sideRoom ?? room;
    const destination = source.roomId;
    const ref: ThreadForkRef = { threadId: target.threadId, eventId: target.eventId, kind: 'side' };
    if (text !== undefined) {
      const fromEncryptedMessage = source.hasEncryptionStateEvent()
        ? { fromEncryptedMessage: true as const }
        : undefined;
      const key = getRoomInputDraftKey(ownUserId, destination, threadForkDraftId(ref));
      restoreTextToDraft(store, key, [
        {
          type: BlockType.BlockQuote,
          children: text.split(/\r?\n/).map((line) => ({
            type: BlockType.QuoteLine,
            children: [{ text: line, ...fromEncryptedMessage }],
          })),
        },
        createParagraphElement(),
      ]);
    }
    if (
      destination === roomId &&
      ref.threadId === threadId &&
      ref.eventId === sameRoomForkAt &&
      forkKind === ref.kind
    ) {
      focusMainThread.current?.();
      return;
    }
    startFork({ ...ref, roomId: destination }, destination);
  };
  const secondSurface = shown?.id === 'thread';
  const secondShown = secondFits && secondSurface ? kept?.rootId : undefined;
  // The return shortcut also unfolds a call that is already open.
  useEffect(() => {
    const takeRequest = () => {
      if (!isHere() || store.get(callPanelRequestAtom)?.roomId !== roomId) return;
      store.set(callPanelRequestAtom, undefined);
      if (store.get(callPanelRoomAtom) === roomId) requestPanel('call', () => undefined);
    };
    // Returning from another room sets the request before this room is shown.
    takeRequest();
    return store.sub(callPanelRequestAtom, takeRequest);
  }, [isHere, requestPanel, roomId, store]);
  useEffect(
    () =>
      store.sub(transcriptPanelAtom, () => {
        if (isHere() && store.get(transcriptPanelAtom)?.roomId === roomId)
          requestPanel('transcript', () => undefined);
      }),
    [isHere, requestPanel, roomId, store]
  );
  const folded = layout === 'folded';
  // Plugin callbacks belong to the conversation that supplied them.
  const shownId = shown?.id;
  const frameScope = shown?.layout ? conversation : roomId;
  const now = useLatestRef({
    frameScope,
    shownId,
    layout,
    pluginPanel,
    dismissPluginPanel,
    requestPluginPanel,
    matchPanelRequest,
    entryRoomDestination,
    mobile,
    pluginPanels,
    dock,
    dockEnabled,
    panePaused,
  });
  const handleDock = useCallback<NonNullable<ContextType<typeof AttachmentDockContext>>['dock']>(
    (descriptor, mode) => {
      const owner = descriptor.source.owner;
      if (
        !isHere() ||
        !now.current.dockEnabled ||
        now.current.dock !== dock ||
        owner?.roomId !== roomId ||
        owner.redacted ||
        !isJoinedRoom(room)
      )
        return false;
      return request('attachments', (layout) => dock(descriptor, mode, layout));
    },
    [dock, isHere, now, request, room, roomId]
  );
  const attachmentDock = useMemo(
    () => (dockEnabled ? { dock: handleDock, roomId } : undefined),
    [dockEnabled, handleDock, roomId]
  );
  // Beside the conversation the shown panel has a frame, which fills the room with it or folds it
  // to a tab at the room's edge. Phones show the panel over the conversation, with no frame; the
  // members, a list their header button already shows and hides, have none either. A panel that
  // draws its own frame gets its layout on phones too. The frame keeps its identity while the
  // layout stays, and acts only in its conversation, or in its room for a room-wide panel.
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
              if (
                alive() &&
                !now.current.panePaused &&
                now.current.frameScope === frameScope &&
                now.current.shownId === shownId
              )
                setLayout(shownId, next);
            },
          },
    [alive, frameLabel, frameScope, layout, now, setLayout, shownId, t]
  );
  const openPluginPanel = useCallback<PluginPanelControls['open']>(
    (id, panelRequest) => {
      if (isHere() && now.current.pluginPanels.some((candidate) => candidate.id === id))
        now.current.requestPluginPanel(id, panelRequest);
    },
    [isHere, now]
  );

  const takePanelRequest = useLatestRef((arrival: boolean) => {
    if (!isHere()) return;
    const pending = store.get(pendingRoomDestinationAtom);
    if (!pending || !('id' in pending) || !ownsPanelVisit(pending)) return;
    const match = matchPanelRequest(pending);
    const { id, mode, request: payload, threadId: target } = pending;
    if (pending.visitId && (id === 'triggers' || id === 'schedules') && match?.atTarget) {
      store.set(pendingRoomDestinationAtom, undefined);
      openLocalRoomAction(store, { id, roomId, threadId, request: match.run });
    } else if (match?.showHere) {
      store.set(pendingRoomDestinationAtom, undefined);
      const { run } = match;
      if (id === 'workflow' && run)
        request(
          id,
          (layout) =>
            updatePanel({
              kind: 'workflow',
              layout,
              run,
              threadId: (match.atTarget ? threadId : target) ?? null,
            }),
          mode
        );
      else if (id === 'subagents')
        request(id, () => store.set(subagentsPanelAtom, { roomId, run }), mode);
      else {
        beside.asked = true;
        requestPluginPanel(id, payload, mode);
      }
    } else if (arrival || match?.atTarget) store.set(pendingRoomDestinationAtom, undefined);
    // SDK navigation already moved the route; only job requests need navigation here.
    else if (!pending.visitId && match?.job && target !== undefined) {
      if (target === null) navigateRoom(roomId);
      else navigateRoomThread(roomId, target);
    }
  });
  useEffect(() => {
    takePanelRequest.current(true);
    return store.sub(pendingRoomDestinationAtom, () => takePanelRequest.current(false));
  }, [entryKey, panePaused, roomId, routedThreadId, store, takePanelRequest]);
  // It takes a new identity whenever the room shows another thread, so a renderer's effect that
  // depends on it asks again, also in a card that stays mounted as its thread opens.
  // On a destination visit the root card must not choose a panel or save its request.
  const openPluginPanelBesideThread = useCallback<PluginPanelControls['openBesideThread']>(
    (id, besideThread, panelRequest) => {
      const { shownId: shownNow, mobile: phone, pluginPanels: panels } = now.current;
      const panel = panels.find((candidate) => candidate.id === id);
      if (
        !isHere() ||
        now.current.entryRoomDestination ||
        besideThread !== threadId ||
        beside.asked ||
        !panel
      ) {
        return;
      }
      // A newly mounted thread's root can run before the room consumes the request.
      if (now.current.matchPanelRequest(store.get(pendingRoomDestinationAtom))?.showHere) return;
      beside.asked = true;
      if (phone) return;
      if (shownNow === undefined || (shownNow === 'members' && panel.opensOverMembers)) {
        now.current.requestPluginPanel(id, panelRequest);
      }
    },
    [beside, isHere, now, store, threadId]
  );
  const closeShownPluginPanel = useCallback<PluginPanelControls['close']>(
    (id) => {
      if (isHere() && now.current.shownId === id) {
        now.current.dismissPluginPanel();
      }
    },
    [isHere, now]
  );
  // Folded to a tab, a panel shows nothing of its request, so it does not count. This reads the
  // conversation as it is when called and keeps its identity while that conversation shows.
  const showsPluginRequest = useCallback<PluginPanelControls['showsRequest']>(
    (id, panelRequest) => {
      const { shownId: shownNow, layout: layoutNow, pluginPanel: pluginNow } = now.current;
      if (!isHere() || shownNow !== id || layoutNow === 'folded') return false;
      try {
        return JSON.stringify(pluginNow?.request) === JSON.stringify(panelRequest);
      } catch {
        // A request JSON cannot hold, such as one with a BigInt or a cycle, matches nothing.
        return false;
      }
    },
    [isHere, now]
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
    (event: MatrixEvent, filled = false, mode: PanelMode = 'presentation') =>
      request(
        'canvas',
        () => updatePanel({ kind: 'canvas', event, layout: filled ? 'filled' : 'beside' }),
        mode
      ),
    [request, updatePanel]
  );
  const onComputerToggle = useCallback(() => {
    if (computer.open) toggleComputer();
    else request('computer', toggleComputer);
  }, [computer.open, request, toggleComputer]);
  // The header toggle unfolds a folded panel without changing what it shows.
  const onPanelToggle = (id: string) => {
    const panel = panels.find((candidate) => candidate.id === id);
    if (!panel?.show) return;
    if (shown?.id !== id) panel.show();
    else if (folded) setLayout(id, 'beside');
    else (panel.dismiss ?? panel.close)();
  };

  // While the person controls a computer, agents may not take the view away from it.
  const controlling = computerOpen && computer.interaction.locked;
  const controlledAgent = computer.interaction.agentUserId;
  const powerLevels = usePowerLevels(room);
  const {
    dialog: destinationDialog,
    openCanvas: onCanvasOpen,
    evaluateDestination,
  } = useRoomDestinations({
    room,
    threadId,
    routedThreadId,
    routeReady,
    visitId,
    hasMindroomAgents,
    classic: viewMode === 'classic',
    powerLevels,
    panels,
    workflowRun: workflowPanel?.run,
    visiblePanel: layout === 'folded' ? undefined : shown?.id,
    request,
    computer: {
      agents: computerTarget.agents,
      pending: computerTarget.pending,
      canDiscoverAgents: computerTarget.canDiscoverAgents,
      open: computer.open,
      controlling,
      controlledAgent,
      toggle: toggleComputer,
      show: showComputer,
    },
    canvas: {
      enabled: canvasEnabled,
      inCall,
      pending: conversationCanvases === undefined,
      firstId: conversationCanvases?.[0]?.canvasId,
      openId: openCanvasId,
      // A later panel or conversation choice wins over any late canvas fetch.
      loadContext: [
        routedConversation,
        openCanvasId ?? '',
        secondShown ?? '',
        ...panels.filter((panel) => panel.open).map((panel) => panel.id),
      ].join('\n'),
      show: showCanvas,
    },
  });

  const unavailable = useCallback(
    (action: ChatUiAction): string | undefined => {
      if (action.action === 'show_canvas') {
        if (!canvasEnabled) return t('mindroomUi.uiActions.canvasDisabled');
        if (inCall) return t('mindroomUi.uiActions.canvasDuringCall');
        if (controlling) return t('mindroomUi.uiActions.releaseControl');
      }
      const code = evaluateDestination(chatUiActionToDestination(action, roomId));
      return code && t(destinationReasonKey(code));
    },
    [canvasEnabled, controlling, evaluateDestination, inCall, roomId, t]
  );
  const perform = useCallback(
    (action: ChatUiAction) => {
      destinations.open(chatUiActionToDestination(action, roomId));
    },
    [destinations, roomId]
  );

  const showConversation = useCallback(
    (target: string | undefined) => {
      if (!target) {
        navigateRoom(roomId);
        return;
      }
      // A trusted notice can enter its thread before the dispatcher opens the destination.
      navigateRoomThread(roomId, target, undefined, {
        state: destinationVisitState('room', 'in-place'),
      });
    },
    [navigateRoom, navigateRoomThread, roomId]
  );
  const blockDeparture = useCallback(
    () => blockTransientDeparture(store, unsavedWork),
    [store, unsavedWork]
  );

  // With canvases off, a canvas asks for a text version in its thread's draft, never over work.
  const textRequest = useMemo(() => {
    const offer = (threadId: string | undefined, text: string) =>
      composerOfferAtom([ownUserId, roomId, threadId], [createParagraphElement(text)], confirmed);
    const fill = (action: ChatUiAction, text: string) => {
      if (store.get(offer(action.threadId, text)) !== 'empty') return;
      // Opened unless it shows: the thread in a view on screen, the room alone or beside a thread.
      const shown = store
        .get(shownConversationViewsAtom)
        .some((v) => v.roomId === roomId && v.threadId === action.threadId);
      const departing = !shown && (action.threadId || threadId);
      if (departing && blockDeparture()) return;
      const draftKey = getRoomInputDraftKey(ownUserId, roomId, action.threadId);
      store.set(roomIdToMsgDraftAtomFamily(draftKey), [createParagraphElement(text)]);
      if (departing) showConversation(action.threadId);
    };
    return { offer, fill };
  }, [blockDeparture, ownUserId, roomId, showConversation, store, threadId]);

  const uiActions = useChatUiActions({
    mx: client,
    room,
    threadId,
    autoOpenFromHomeservers: clientConfig.mindroom?.uiActions?.autoOpenFromHomeservers,
    ready: routeReady,
    hasUnsavedWork: () => store.get(unsavedWork).length > 0,
    blockDeparture,
    perform,
    navigate: showConversation,
    unavailable,
    openCanvasId,
    textRequest: canvasEnabled ? undefined : textRequest,
  });

  const {
    activate: activateUiAction,
    read: readUiAction,
    unavailable: uiActionUnavailable,
    textRequest: uiActionTextRequest,
  } = uiActions;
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
  const closeCoveringPanel = useCallback(() => {
    const current = shownRef.current;
    if (current) (current.dismiss ?? current.close)();
  }, [shownRef]);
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
          flushSync(closeCoveringPanel);
          resetDom();
        },
        cleanup() {
          resetDom();
        },
      };
    },
    [callFloatsRef, closeCoveringPanel, shownRef, store]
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
  // taking another's place changes width without closing first. Its plugin controls act only in
  // their own conversation, even while the panel moves out.
  // A retiring attachments panel may animate its chrome away in its own conversation only.
  const slotScope = `\0${ownUserId}\0${conversation}`;
  const sidePanel = usePanelSlot(
    shown && (
      <PanelFrameProvider key={shown.layout ? shown.id + slotScope : shown.id} value={frame}>
        <PluginPanelControlsContext value={pluginPanelControls}>
          <UnsavedPanelContext value={shown.id}>{shown.render()}</UnsavedPanelContext>
        </PluginPanelControlsContext>
      </PanelFrameProvider>
    ),
    false,
    (key) =>
      key === 'thread'
        ? !mobile && !panePaused && secondFits
        : (!key.includes('\0') || key.endsWith(slotScope)) &&
          (!key.startsWith('attachments\0') || (!mobile && isJoinedRoom(room)))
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
      {destinationDialog}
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
                    forkKind={forkKind}
                    mainThreadDraftRef={mainThreadDraftRef}
                    mainThreadFocusRef={focusMainThread}
                    crossRoomFork={crossRoomFork}
                    onExitCrossRoomFork={crossRoomFork ? handleExitCrossRoomFork : undefined}
                    focusEventInRoom={focusEventInRoom}
                    entryKey={entryKey}
                    entryPushed={navigationType === NavigationType.Push}
                    entryReturned={entryReturned}
                    hasMindroomAgents={hasMindroomAgents}
                    isAgentDm={isAgentDm}
                    joinRequestCount={joinRequestCount}
                    onThreadLoadError={onThreadLoadError}
                    onKeepThread={keepMain}
                    onAskOnTheSide={panePaused ? undefined : askOnTheSide}
                    hasKeptThread={!!kept}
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
