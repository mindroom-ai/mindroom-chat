import {
  type MutableRefObject,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useId,
  useInsertionEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useStore } from 'jotai';
import { UNSAFE_LocationContext } from 'react-router-dom';
import type { Room } from 'matrix-js-sdk';
import { ReactEditor } from 'slate-react';
import { RoomInput, type RoomInputProps } from '../composer/RoomInput';
import { useEditor } from '../editor/Editor';
import {
  isLocalEchoEventId,
  resolveCanonicalThreadRootId,
} from '../event-store/threads/threadRouteUtils';
import { threadForkDraftId, type ThreadForkRef } from '../event-store/threads/threadFork';
import { isEventId } from '../lib/matrixIds';
import { DIRECT_ROOM_TIMELINE_FILTER_STATE } from '../event-store/timeline/roomTimelineViewState';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { PowerLevelsContextProvider, usePowerLevels } from '../matrix/hooks/usePowerLevels';
import { useRoomCreators } from '../matrix/hooks/useRoomCreators';
import { useRoomMembers } from '../matrix/hooks/useRoomMembers';
import { useRoomPermissions } from '../matrix/hooks/useRoomPermissions';
import { useStateEvent } from '../matrix/hooks/useStateEvent';
import { hasActiveRoomMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { isFailedLocalEchoEvent } from '../matrix/protocol/pendingLocalEcho';
import type { ThreadSummaryInfo } from '../matrix/protocol/threadSummary';
import { StateEvent } from '../matrix/types/room';
import {
  ConversationViewContext,
  ConversationDraftViewContext,
  createComposerWorkSignal,
  useShownConversationView,
  type PluginThreadDraftView,
} from '../navigation/conversationView';
import {
  forgetConversationComposerDraft,
  forgetConversationReply,
} from '../composer/roomInputDrafts';
import { RoomTimeline, type RoomTimelineProps } from '../timeline/RoomTimeline';
import { ThreadBannerAskOnTheSide } from '../threads/ThreadBannerChrome';
import { usePanelFrame } from '../ui/panels/panelFrameContext';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import {
  getLocationRoomThreadExitTarget,
  withRoomThreadExitTargetState,
} from '../routes/roomNavigateState';
import { MessageLinkCards } from './MessageLinkCards';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { PaneCollapsedContext, usePaneCollapsed } from '../lib/hooks/usePaneCollapsed';
import { ComposerNotice, ConversationLayout } from './ConversationLayout';
import { useLocalEchoRoot } from './useLocalEchoRoot';

import { useAppThreadDraft } from './threadHandoff';

const NO_DROPS = { current: null };
const NO_SUMMARIES: ReadonlyMap<string, ThreadSummaryInfo> = new Map();
const ignore = () => undefined;
const BACKGROUND_JOB_CANCEL_EVENT = 'io.mindroom.background_job_cancel';

/**
 * The app side of `ThreadView` in `@mindroom/client-sdk/room`, whose contract lives there and in
 * docs/client-plugins.md "ThreadView". It is a conversation view of its own
 * (`ConversationViewContext`), shown
 * (`shownConversationViewsAtom`) while its side panel is not folded, and draws the thread as the
 * room page draws a conversation (`ConversationLayout`): the timeline, with the typing notice, the
 * composer (or why there is none, and the Retry of a root that did not send) and read receipts
 * floating under it, and the thread's background jobs and approvals above the composer. Timeline
 * and composer share one editor, as in the room view; it has no filter bar, the whole view takes
 * dropped files, and it adds no key handling of its own. The room page's thread column gives it
 * the thread's banner as its `header`, the room's header as `roomHeader` while it fills the page,
 * the page's thread summaries (`summaryMap`, `onStoreThreadSummary`), the column as its
 * `fileDropContainerRef` (the column's header takes dropped files too), the event its address
 * names, the focus as it opens (`autoFocus`, read as a thread opens or changes), `hidden` while a
 * side panel takes the page's place, the page's handler of a thread that does not load,
 * `onUnmount`, which gets the thread it showed last as it goes, and `focusRef`. With `forkAt` it is
 * a fork draft: the thread up to that message and a composer whose first message starts the fork,
 * then opens it here.
 */
export function ThreadView({
  room,
  sourceRoom,
  threadId,
  eventId,
  forkAt,
  forkKind,
  header,
  autoFocus = false,
  hidden = false,
  passive = false,
  bottomNotice = false,
  hasMindroomAgents: roomHasMindroomAgents,
  onThreadLoadError,
  onThreadHistoryUnavailable,
  loadingRoot = false,
  onUnmount,
  focusRef,
  onPollOpenerChange,
  draftAppendRef,
  fileDropContainerRef,
  appOwned = false,
  restoreReadingPlace = false,
  pluginView = false,
  findEnabled = true,
  findPanePriority,
  roomHeader,
  summaryMap = NO_SUMMARIES,
  onStoreThreadSummary = ignore,
  onAskOnTheSide,
}: {
  room: Room;
  /** In a cross-room fork draft, the room whose thread is previewed (read scope); sends go to `room`. */
  sourceRoom?: Room;
  threadId: string;
  eventId?: string;
  /** A fork draft's fork point, a message of the thread (`?forkAt=`). */
  forkAt?: string;
  forkKind?: ThreadForkRef['kind'];
  header?: ReactNode;
  autoFocus?: boolean;
  hidden?: boolean;
  /** True while mounted passively during an uncommitted swipe preview. */
  passive?: boolean;
  /** Hosts bottom notices when the routed thread fills the room. */
  bottomNotice?: boolean;
  hasMindroomAgents?: boolean;
  onThreadLoadError?: (threadId: string) => void;
  onThreadHistoryUnavailable?: () => void;
  /** A restored side pick has not loaded its root yet. Do not compose or read as that thread. */
  loadingRoot?: boolean;
  onUnmount?: (threadId: string) => void;
  /** Holds, while it is mounted, the function that takes the focus to its composer. */
  focusRef?: MutableRefObject<(() => void) | undefined>;
  onPollOpenerChange?: RoomInputProps['onPollOpenerChange'];
  draftAppendRef?: RoomInputProps['draftAppendRef'];
  /** The element whose dropped files its composer takes, in place of the view. */
  fileDropContainerRef?: RefObject<HTMLElement | null>;
  /** Only the app's main and kept slots share handoff state. Plugin views keep their own drafts. */
  appOwned?: boolean;
  restoreReadingPlace?: boolean;
  /** The SDK keeps its own Reply for each thread it shows without changing panes. */
  pluginView?: boolean;
  findEnabled?: boolean;
  findPanePriority?: number;
  /** The room's header, over the thread as over the room's messages, given its element. */
  roomHeader?: (headerRef: RefObject<HTMLDivElement | null>) => ReactNode;
  /** The room page's thread summaries, which the thread's own events bring up to date. */
  summaryMap?: ReadonlyMap<string, ThreadSummaryInfo>;
  onStoreThreadSummary?: RoomTimelineProps['onStoreThreadSummary'];
  onAskOnTheSide?: RoomTimelineProps['onAskOnTheSide'];
}) {
  const client = useMatrixClient();
  const editor = useEditor();
  const view = useId();
  const viewRef = useRef<HTMLDivElement>(null);
  const readRoom = sourceRoom ?? room;
  const isCrossRoomDraft = Boolean(sourceRoom && sourceRoom.roomId !== room.roomId);
  // A fork reads its parent only up to the point, but composes in the destination room.
  const location = useContext(UNSAFE_LocationContext)?.location;
  const draftForkAt = isEventId(forkAt) ? forkAt : undefined;
  const forkFrom = useMemo(
    () =>
      draftForkAt
        ? {
            ...(isCrossRoomDraft ? { roomId: readRoom.roomId } : {}),
            ...(forkKind && { kind: forkKind }),
            threadId,
            eventId: draftForkAt,
          }
        : undefined,
    [draftForkAt, forkKind, isCrossRoomDraft, readRoom.roomId, threadId]
  );
  const forkDraftId = forkFrom && threadForkDraftId(forkFrom);
  const knownAgents = isCrossRoomDraft ? undefined : roomHasMindroomAgents;
  const readMembers = useRoomMembers(
    client,
    knownAgents === undefined ? readRoom.roomId : undefined
  );
  useAgentTrustVersion(readRoom.roomId);
  const hasMindroomAgents = knownAgents ?? hasActiveRoomMindroomAgent(readRoom, readMembers);
  const targetPowerLevels = usePowerLevels(room);
  const readPowerLevels = usePowerLevels(readRoom);
  const permissions = useRoomPermissions(useRoomCreators(room), targetPowerLevels);
  // As in the room view, an upgraded room takes no more messages.
  const tombstone = useStateEvent(room, StateEvent.RoomTombstone);
  const myUserId = client.getSafeUserId();
  const canMessage = permissions.event('m.room.message', myUserId);
  const composerShown = !tombstone && canMessage && !loadingRoot;
  // Cancelling a background job sends an event, so it takes that event's power level.
  const canCancelJobs = permissions.event(BACKGROUND_JOB_CANCEL_EVENT, myUserId);
  const localRoot = useLocalEchoRoot(room, isCrossRoomDraft ? undefined : threadId);
  const failedRoot =
    localRoot.pending && localRoot.event && isFailedLocalEchoEvent(localRoot.event)
      ? localRoot.event
      : undefined;

  // The view shows, for read receipts and notifications, while it is mounted, but not while the
  // side panel it is in is folded to its tab, which keeps it mounted out of sight, nor while hidden.
  // A cross-room fork draft still registers its view so its composer and menus stay active,
  // without claiming that `threadId` belongs to `roomId`.
  const folded = usePanelFrame()?.layout === 'folded';
  const outOfSight = folded || hidden || loadingRoot;
  const parentCollapsed = usePaneCollapsed();
  const { roomId } = room;
  const roomsShown = useRef(
    new Map<string, { threads: Map<string, PluginThreadDraftView>; forks: Set<string> }>()
  ).current;
  const shownRoom = roomsShown.get(roomId) ?? {
    threads: new Map<string, PluginThreadDraftView>(),
    forks: new Set<string>(),
  };
  roomsShown.set(roomId, shownRoom);
  const { threads: threadsShown } = shownRoom;
  let pluginThread: PluginThreadDraftView | undefined;
  if (pluginView) {
    const rootId = isLocalEchoEventId(threadId)
      ? (resolveCanonicalThreadRootId(room, threadId) ?? threadId)
      : threadId;
    // Keep the same owner across a local echo's promotion, even if it confirmed while offscreen.
    pluginThread = threadsShown.get(threadId) ??
      threadsShown.get(rootId) ??
      [...threadsShown.values()].find(
        (seen) =>
          isLocalEchoEventId(seen.rootId) &&
          resolveCanonicalThreadRootId(room, seen.rootId) === rootId
      ) ?? { pane: view, rootId };
    threadsShown.set(threadId, pluginThread);
    threadsShown.set(rootId, pluginThread);
  }
  const draft = useAppThreadDraft(
    client,
    room,
    threadId,
    appOwned && !passive && (forkDraftId ? !pluginView : !sourceRoom && !forkAt),
    { forkDraftId, restoreReadingPlace }
  );
  const paneRef = fileDropContainerRef ?? viewRef;
  const paneAvailable = !folded && !hidden && !passive && !parentCollapsed;
  const askOnTheSide = composerShown && paneAvailable && !forkFrom ? onAskOnTheSide : undefined;
  const threadHeader = useMemo(
    () =>
      header && <ThreadBannerAskOnTheSide value={askOnTheSide}>{header}</ThreadBannerAskOnTheSide>,
    [askOnTheSide, header]
  );
  const composerInteractive = paneAvailable && !loadingRoot;
  const dropTarget = composerInteractive ? paneRef : NO_DROPS;
  useShownConversationView(
    !outOfSight,
    view,
    isCrossRoomDraft ? undefined : roomId,
    isCrossRoomDraft ? undefined : threadId
  );

  // Pane-local replies and files go with the view; app-owned work has its own lifetime.
  const store = useStore();
  const last = useLatestRef({ threadId, onUnmount });
  const lifetime = useRef<{ store: typeof store; view: string }>(undefined);
  // Insertion effects stay connected across Activity hides. Wait until after the commit so a
  // same-view refresh can reconnect and genuine close can safely update the store.
  useInsertionEffect(() => {
    const lease = { store, view };
    lifetime.current = lease;
    return () =>
      queueMicrotask(() => {
        const current = lifetime.current;
        if (current !== lease && current?.store === store && current.view === view) return;
        last.current.onUnmount?.(last.current.threadId);
        roomsShown.forEach(({ threads, forks }, shownRoomId) => {
          forgetConversationComposerDraft(store, shownRoomId, view);
          forks.forEach((fork) => forgetConversationComposerDraft(store, shownRoomId, fork));
          new Set(threads.values()).forEach((owner) => forgetConversationReply(shownRoomId, owner));
        });
      });
  }, [last, roomsShown, store, view]);

  const forkView = forkDraftId && !draft ? JSON.stringify([view, forkDraftId]) : undefined;
  if (forkView) shownRoom.forks.add(forkView);
  const [composerWork] = useState(createComposerWorkSignal);
  const draftView = useMemo(
    () => ({
      view: draft?.view,
      getDraftKey: draft?.getDraftKey,
      forkView,
      pluginThread,
      composerWork,
    }),
    [draft?.view, draft?.getDraftKey, forkView, pluginThread, composerWork]
  );
  const { navigateRoomThread } = useRoomNavigate();
  const forkExit = location && forkFrom && getLocationRoomThreadExitTarget(location);
  const openFork = useCallback(
    (forkRootId: string) => {
      navigateRoomThread(roomId, forkRootId, undefined, {
        replace: true,
        ...(forkExit?.returnToForkSource && {
          state: withRoomThreadExitTargetState(undefined, { ...forkExit, threadId: forkRootId }),
        }),
      });
      return true;
    },
    [forkExit, navigateRoomThread, roomId]
  );

  const focusConversation = useCallback(() => {
    // Slate can miss a blur while syncing its selection.
    if (
      ReactEditor.isFocused(editor) &&
      ReactEditor.isMounted(editor) &&
      ReactEditor.findDocumentOrShadowRoot(editor).activeElement !==
        ReactEditor.toDOMNode(editor, editor)
    )
      ReactEditor.blur(editor);
    ReactEditor.focus(editor);
  }, [editor]);
  useEffect(() => {
    if (!focusRef) return undefined;
    focusRef.current = composerShown ? focusConversation : undefined;
    return () => {
      focusRef.current = undefined;
    };
  }, [composerShown, focusConversation, focusRef]);
  // Without a composer on screen there is nothing to focus. A root that gets its own ID is the
  // same thread: the focus stays where the person took it meanwhile. `autoFocus` counts as a thread
  // opens or changes: changing it alone (the column changing width) moves no focus.
  const previousThreadId = useRef<string>(undefined);
  const autoFocusRef = useLatestRef(autoFocus);
  useEffect(() => {
    if (loadingRoot) return;
    const previous = previousThreadId.current;
    previousThreadId.current = threadId;
    const rootConfirmed =
      isLocalEchoEventId(previous) && resolveCanonicalThreadRootId(room, previous) === threadId;
    if (autoFocusRef.current && !rootConfirmed) focusConversation();
  }, [autoFocusRef, focusConversation, loadingRoot, room, threadId]);
  // A fork draft opens to its composer.
  useEffect(() => {
    if (forkDraftId) focusConversation();
  }, [focusConversation, forkDraftId]);

  const notice = (
    <ComposerNotice
      room={room}
      failedRoot={failedRoot}
      tombstone={tombstone}
      canMessage={canMessage}
      stacked={composerShown}
    />
  );

  return (
    <PaneCollapsedContext.Provider value={folded || parentCollapsed}>
      <ConversationViewContext value={view}>
        <ConversationDraftViewContext value={draftView}>
          <PowerLevelsContextProvider value={targetPowerLevels}>
            <MessageLinkCards roomId={readRoom.roomId}>
              <ConversationLayout
                room={room}
                threadId={isCrossRoomDraft ? undefined : threadId}
                areaRef={viewRef}
                keyboardActive={composerInteractive}
                header={roomHeader}
                timeline={
                  <PowerLevelsContextProvider value={readPowerLevels}>
                    <RoomTimeline
                      room={readRoom}
                      findEnabled={findEnabled && paneAvailable}
                      findPaneRef={paneRef}
                      findPanePriority={findPanePriority}
                      threadId={threadId}
                      threadReadingMemory={draft?.reading}
                      eventId={isCrossRoomDraft ? draftForkAt : eventId}
                      forkAt={draftForkAt}
                      forkTargetRoom={isCrossRoomDraft ? room : undefined}
                      canCompose={composerShown}
                      onAskOnTheSide={askOnTheSide}
                      threadHeader={threadHeader}
                      threadHeaderGapAbove={!roomHeader}
                      onThreadLoadError={onThreadLoadError}
                      onThreadHistoryUnavailable={onThreadHistoryUnavailable}
                      viewMode="threaded"
                      hasMindroomAgents={hasMindroomAgents}
                      editor={editor}
                      summaryMap={isCrossRoomDraft ? NO_SUMMARIES : summaryMap}
                      onStoreThreadSummary={isCrossRoomDraft ? ignore : onStoreThreadSummary}
                      threadFilterState={DIRECT_ROOM_TIMELINE_FILTER_STATE}
                    />
                  </PowerLevelsContextProvider>
                }
                focusConversation={focusConversation}
                canCancelJobs={canCancelJobs}
                readOnly={!!forkFrom}
                passive={passive}
                bottomNotice={bottomNotice && !outOfSight}
                notice={!composerShown && notice}
                composer={
                  composerShown && (
                    <RoomInput
                      room={room}
                      roomId={roomId}
                      threadId={forkFrom ? undefined : threadId}
                      forkFrom={forkFrom}
                      onRoomMessageSent={forkFrom ? openFork : undefined}
                      passive={passive}
                      draftAppendRef={composerInteractive ? draftAppendRef : undefined}
                      onPollOpenerChange={composerInteractive ? onPollOpenerChange : undefined}
                      editor={editor}
                      stackNotice={failedRoot && notice}
                      fileDropContainerRef={dropTarget}
                    />
                  )
                }
              />
            </MessageLinkCards>
          </PowerLevelsContextProvider>
        </ConversationDraftViewContext>
      </ConversationViewContext>
    </PaneCollapsedContext.Provider>
  );
}
