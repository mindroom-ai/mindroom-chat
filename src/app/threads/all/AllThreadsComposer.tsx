import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import classNames from 'classnames';
import { Text } from 'folds';
import { useAtom, useAtomValue, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { MatrixEvent } from 'matrix-js-sdk';
import { ReactEditor } from 'slate-react';
import { useDetachedDictationCapsule } from '../../composer/dictation/DictationCapsule';
import { forgetPastesOutsideDraft } from '../../composer/keptPastes';
import { PendingSubmissionPane, usePendingThread } from '../../composer/PendingSubmissionPane';
import { pendingUploadSendsAtom } from '../../composer/pendingUploadSend';
import { RoomInput } from '../../composer/RoomInput';
import { ConversationTools } from '../../composer/RoomInput.css';
import {
  detachedDictationSendsAtom,
  keepStagedFileNames,
  roomIdToMsgDraftAtomFamily,
  roomIdToUploadItemsAtomFamily,
  spaceThreadsDestinationAtomFamily,
  spaceThreadsHasContentDraftAtom,
  spaceThreadsHasDraftAtom,
} from '../../composer/roomInputDrafts';
import { useTypeToCompose } from '../../composer/typeToCompose';
import { useEditor } from '../../editor/Editor';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { isRestrictedTriState } from '../../event-store/threads/threadCrossRoomFilters';
import {
  isConfirmedMatrixEventId,
  isLocalEchoEventId,
} from '../../event-store/threads/threadRouteUtils';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { usePanePaused, usePassivePeek } from '../../lib/hooks/usePaneCollapsed';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { matchesEnum } from '../../lib/matchesEnum';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomThreadMode } from '../../matrix/hooks/useRoomThreadMode';
import { useStateEventCallback } from '../../matrix/hooks/useStateEventCallback';
import { canSendMessageInRoom } from '../../matrix/room';
import { StateEvent } from '../../matrix/types/room';
import { getRecentRoomsAtom } from '../../navigation/recentRooms';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { KitButton } from '../../ui/kit/Button';
import { FooterOnPhone } from '../../ui/styles/RoomOverlay.css';
import { ComposerDestinationBar } from './ComposerDestinationBar';
import { getAllThreadsScopeKey, type AllThreadsScope, type ThreadRoomItem } from './roomCatalog';
import { getAllThreadsLastDestinationAtom } from './allThreadsLastDestination';
import { getComposerResponderRoomIds, rankComposerDestinations } from './composerDestinationOrder';
import * as css from './SpaceThreads.css';

type AllThreadsComposerProps = {
  scope: AllThreadsScope;
  draftKey: string;
  hasDraft: boolean;
  roomsById: ReadonlyMap<string, ThreadRoomItem>;
  activeRoomIds: readonly string[];
  agentFilter?: ThreadFilterState['agent'];
  matchedRoomIds?: ReadonlySet<string>;
  roomLatestActivityTs?: ReadonlyMap<string, number>;
  metaVersion?: number;
  fileDropContainerRef: RefObject<HTMLElement | null>;
  onThreadCreated: (roomId: string, eventId: string) => void;
};

export function AllThreadsComposer({
  scope,
  draftKey,
  hasDraft,
  roomsById,
  activeRoomIds,
  agentFilter = 'any',
  matchedRoomIds,
  roomLatestActivityTs,
  metaVersion = 0,
  fileDropContainerRef,
  onThreadCreated,
}: AllThreadsComposerProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const myUserId = mx.getSafeUserId();
  const store = useStore();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const passive = usePassivePeek();
  const paused = usePanePaused();
  const pending = useAtomValue(pendingUploadSendsAtom).get(draftKey);
  const editor = useEditor();
  const [previousRoomId, setPreviousRoomId] = useState<string>();
  const [permissionsVersion, refreshPermissions] = useForceUpdate();
  const [chosenTargetRoomId, setChosenTargetRoomId] = useAtom(
    spaceThreadsDestinationAtomFamily(draftKey)
  );
  const contentDraftAtom = useMemo(() => spaceThreadsHasContentDraftAtom(draftKey), [draftKey]);
  const hasContentDraft = useAtomValue(contentDraftAtom);
  const detachedEntry = useAtomValue(detachedDictationSendsAtom).get(draftKey);
  const detachedRoomId = detachedEntry?.roomId;
  const recentRooms = useAtomValue(getRecentRoomsAtom(myUserId));
  const [lastDestinations, setLastDestination] = useAtom(
    getAllThreadsLastDestinationAtom(myUserId)
  );
  const scopeKey = getAllThreadsScopeKey(scope);
  const lastPostedRoomId = lastDestinations[scopeKey];

  useStateEventCallback(
    mx,
    useCallback(
      (event: MatrixEvent) => {
        const id = event.getRoomId();
        if (!id || !roomsById.has(id)) return;
        const type = event.getType();
        if (
          matchesEnum(type, StateEvent.RoomPowerLevels) ||
          matchesEnum(type, StateEvent.RoomTombstone) ||
          matchesEnum(type, StateEvent.RoomCreate)
        ) {
          refreshPermissions();
        }
      },
      [refreshPermissions, roomsById]
    )
  );

  const sendableRooms = useMemo(() => {
    void permissionsVersion;
    void metaVersion;
    return activeRoomIds.flatMap((id) => {
      const item = roomsById.get(id);
      return item && canSendMessageInRoom(item.room, myUserId) ? [item] : [];
    });
  }, [activeRoomIds, metaVersion, myUserId, permissionsVersion, roomsById]);
  const responderRoomIds = useMemo(
    () =>
      isRestrictedTriState(agentFilter)
        ? getComposerResponderRoomIds(sendableRooms, myUserId)
        : undefined,
    [agentFilter, myUserId, sendableRooms]
  );
  const eligibleRooms = useMemo(
    () =>
      rankComposerDestinations({
        rooms: sendableRooms,
        agentFilter,
        responderRoomIds,
        matchedRoomIds,
        roomLatestActivityTs,
        lastPostedRoomId,
        recentRooms,
      }),
    [
      agentFilter,
      lastPostedRoomId,
      matchedRoomIds,
      recentRooms,
      responderRoomIds,
      roomLatestActivityTs,
      sendableRooms,
    ]
  );
  // A persisted draft for an unavailable destination stays parked until moved or cleared.
  // A detached send is pinned to its original room, independently of the draft destination.
  const pinnedRoomId = detachedRoomId ?? chosenTargetRoomId;
  const chosenTarget = eligibleRooms.find(({ room }) => room.roomId === pinnedRoomId);
  const targetRoom = pending
    ? (roomsById.get(pending.room.roomId) ?? {
        room: pending.room,
        badgeLabel: pending.room.name,
        name: pending.room.name,
        kind: 'room' as const,
      })
    : (chosenTarget ??
      ((hasDraft || detachedEntry) && pinnedRoomId ? undefined : eligibleRooms[0]));
  const targetRoomId = targetRoom?.room.roomId;
  const detachedRoom = detachedRoomId && roomsById.get(detachedRoomId)?.room;
  const parkedDictation = useDetachedDictationCapsule(targetRoom ? undefined : detachedEntry, {
    canSend: !!detachedRoom && canSendMessageInRoom(detachedRoom, myUserId),
  });
  const previousAgentFilter = useRef(agentFilter);
  useEffect(() => {
    const audienceChanged = previousAgentFilter.current !== agentFilter;
    previousAgentFilter.current = agentFilter;
    if (pending) return;
    if (detachedRoomId) {
      // The editable composer can accumulate a new text/file draft while the send runs.
      setChosenTargetRoomId(hasContentDraft ? detachedRoomId : undefined);
    } else if (hasDraft) {
      if (targetRoomId && chosenTargetRoomId === undefined) {
        setChosenTargetRoomId(targetRoomId);
      }
    } else if (
      chosenTargetRoomId !== undefined &&
      (targetRoomId !== chosenTargetRoomId || audienceChanged)
    ) {
      setChosenTargetRoomId(undefined);
    }
  }, [
    agentFilter,
    chosenTargetRoomId,
    detachedRoomId,
    hasContentDraft,
    hasDraft,
    pending,
    setChosenTargetRoomId,
    targetRoomId,
  ]);

  const roomThreadMode = useRoomThreadMode(targetRoomId ?? '', Boolean(targetRoom));
  const onRoomMessageSent = useCallback(
    (eventId: string): boolean => {
      if (!targetRoomId || (!isConfirmedMatrixEventId(eventId) && !isLocalEchoEventId(eventId))) {
        return false;
      }
      setLastDestination({ scopeKey, roomId: targetRoomId });
      if (!store.get(spaceThreadsHasDraftAtom(draftKey))) setChosenTargetRoomId(undefined);
      onThreadCreated(targetRoomId, eventId);
      return true;
    },
    [
      draftKey,
      onThreadCreated,
      scopeKey,
      setChosenTargetRoomId,
      setLastDestination,
      store,
      targetRoomId,
    ]
  );

  const pane = usePendingThread(
    !paused && !passive && roomThreadMode !== 'room' && targetRoomId
      ? `${draftKey}:${targetRoomId}`
      : undefined,
    onRoomMessageSent
  );
  const focusComposer = useCallback(() => {
    ReactEditor.focus(editor);
    return true;
  }, [editor]);
  useTypeToCompose(focusComposer, Boolean(targetRoom) && !pane.selected && !paused);

  const chooseTarget = (id: string) => {
    if (store.get(pendingUploadSendsAtom).has(draftKey)) return;
    if (id !== targetRoomId) setPreviousRoomId(targetRoomId);
    setChosenTargetRoomId(id);
  };

  const renderDock = (content: ReactNode) => (
    <div
      className={classNames(css.ComposerDock, ConversationTools, phone && FooterOnPhone)}
      data-space-composer="true"
      data-space-composer-active-target={targetRoomId}
    >
      {content}
      {parkedDictation}
    </div>
  );

  if (!targetRoom) {
    const draftDestination = hasDraft ? pinnedRoomId : undefined;
    const notice = draftDestination
      ? t(
          activeRoomIds.includes(draftDestination)
            ? 'allThreads.composer.draftPinned'
            : 'allThreads.scope.draftOutside',
          {
            room:
              roomsById.get(draftDestination)?.badgeLabel ??
              revealDirectionControls(draftDestination),
          }
        )
      : activeRoomIds.length === 0
        ? t('allThreads.scope.noDestinations')
        : t(
            scope.kind === 'all' ? 'allThreads.composer.readOnly' : 'spaceThreads.composer.readOnly'
          );
    const clearDraft = () => {
      const uploads = roomIdToUploadItemsAtomFamily(draftKey);
      store.get(uploads).forEach(({ compression }) => {
        if (compression?.status === 'compressing') compression.cancel();
      });
      store.set(uploads, { type: 'RESET' });
      keepStagedFileNames(draftKey, [], store);
      store.set(roomIdToMsgDraftAtomFamily(draftKey), []);
      setChosenTargetRoomId(undefined);
      void forgetPastesOutsideDraft(myUserId, draftKey, new Set());
    };
    return renderDock(
      <div className={css.ComposerStatusCard}>
        <Text size="T200" className={css.ReadOnlyNotice} role="status" {...ownDirectionLine}>
          {notice}
        </Text>
        {hasDraft && !detachedEntry && (
          <div className={css.ComposerTargetBar}>
            <ComposerDestinationBar rooms={eligibleRooms} onSelect={chooseTarget} />
            <KitButton size="sm" onClick={clearDraft}>
              {t('allThreads.scope.clearDraft')}
            </KitButton>
          </div>
        )}
      </div>
    );
  }

  const destinationBar = (
    <ComposerDestinationBar
      target={targetRoom}
      rooms={eligibleRooms}
      previousRoomId={previousRoomId}
      onSelect={detachedEntry || pending ? undefined : chooseTarget}
    />
  );
  return renderDock(
    <>
      {pane.selected && (
        <div className={css.ComposerStatusCard}>
          <div className={css.ComposerTargetBar}>{destinationBar}</div>
          <PendingSubmissionPane pending={pane.selected} back={pane.back} docked />
        </div>
      )}
      <div className={css.ComposerEditorSlot} hidden={!!pane.selected}>
        <RoomInput
          pendingThread={pane}
          editor={editor}
          fileDropContainerRef={fileDropContainerRef}
          roomId={targetRoom.room.roomId}
          room={targetRoom.room}
          stagedDraftKey={draftKey}
          top={pane.selected ? undefined : destinationBar}
          threadingEnabled={roomThreadMode !== 'room'}
          passive={passive}
          onRestoreDestination={setChosenTargetRoomId}
          onRoomMessageSent={onRoomMessageSent}
        />
      </div>
    </>
  );
}
