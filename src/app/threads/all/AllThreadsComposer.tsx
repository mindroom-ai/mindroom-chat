import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { Icon, IconButton, Icons, Text } from 'folds';
import { useAtom, useAtomValue, useStore } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { MatrixEvent } from 'matrix-js-sdk';
import { ReactEditor } from 'slate-react';
import classNames from 'classnames';
import {
  ComposerMenuButton,
  ComposerRadioMenuEntry,
  type ComposerMenuControls,
} from '../../composer/ComposerMenuButton';
import { useDetachedDictationCapsule } from '../../composer/dictation/DictationCapsule';
import { forgetPastesOutsideDraft } from '../../composer/keptPastes';
import { PendingSubmissionPane, usePendingThread } from '../../composer/PendingSubmissionPane';
import { pendingUploadSendsAtom } from '../../composer/pendingUploadSend';
import { RoomInput } from '../../composer/RoomInput';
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
import * as overviewCss from '../../threads/overview/RoomThreadOverview.css';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { TextField } from '../../ui/kit/TextField';
import { RoomDot } from './RoomDot';
import { getAllThreadsScopeKey, type AllThreadsScope, type ThreadRoomItem } from './roomCatalog';
import { getAllThreadsLastDestinationAtom } from './allThreadsLastDestination';
import { getComposerResponderRoomIds, rankComposerDestinations } from './composerDestinationOrder';
import { normalizeThreadSearchText } from '../cross-room/crossRoomThreadIndex';
import * as css from './SpaceThreads.css';

const MAX_INLINE_PILLS = 4;
const SEARCH_THRESHOLD = 10;

function DestinationOptions({
  rooms,
  targetId,
  choose,
  onSelect,
}: {
  rooms: readonly ThreadRoomItem[];
  targetId?: string;
  choose: ComposerMenuControls['choose'];
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const search = rooms.length > SEARCH_THRESHOLD;
  const needle = normalizeThreadSearchText(query);
  const matches =
    search && needle
      ? rooms.filter(({ badgeLabel, room }) =>
          normalizeThreadSearchText(`${badgeLabel} ${room.getCanonicalAlias?.() ?? ''}`).includes(
            needle
          )
        )
      : rooms;
  return (
    <>
      {search && (
        <div className={css.ComposerRoomSearch}>
          <TextField
            ref={searchInputRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('allThreads.composer.searchRooms')}
            ariaLabel={t('allThreads.composer.searchRooms')}
            before={<Icon size="100" src={Icons.Search} aria-hidden />}
            after={
              query ? (
                // The menu's ArrowDown navigation must skip the clear button.
                <IconButton
                  type="button"
                  tabIndex={-1}
                  size="300"
                  variant="Surface"
                  fill="None"
                  radii="Pill"
                  className={css.ComposerSearchClear}
                  aria-label={t('sharedUi.kit.clear')}
                  onClick={() => {
                    setQuery('');
                    searchInputRef.current?.focus();
                  }}
                >
                  <Icon size="50" src={Icons.Cross} aria-hidden />
                </IconButton>
              ) : undefined
            }
          />
        </div>
      )}
      {matches.map((item) => (
        <ComposerRadioMenuEntry
          key={item.room.roomId}
          label={item.badgeLabel}
          checked={item.room.roomId === targetId}
          badge={<RoomDot color={item.accentColor} />}
          onSelect={choose(() => onSelect(item.room.roomId))}
        />
      ))}
      {matches.length === 0 && (
        <Text size="T200" role="status" className={css.ComposerRoomSearch}>
          {t('allThreads.composer.noMatches')}
        </Text>
      )}
    </>
  );
}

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
  const screenSize = useScreenSizeContext();
  const passive = usePassivePeek();
  const paused = usePanePaused();
  const pending = useAtomValue(pendingUploadSendsAtom).get(draftKey);
  const editor = useEditor();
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
        accentColor: undefined,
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
    if (!store.get(pendingUploadSendsAtom).has(draftKey)) setChosenTargetRoomId(id);
  };
  const pickerLabel = t(
    targetRoom ? 'spaceThreads.composer.chooseRoomAria' : 'allThreads.scope.moveDraft'
  );
  const pickerFace = targetRoom
    ? t(
        scope.kind === 'all'
          ? 'allThreads.composer.postToRoom'
          : 'spaceThreads.composer.postToRoom',
        { room: targetRoom.badgeLabel }
      )
    : pickerLabel;
  const picker = eligibleRooms.length > 0 && (
    <span data-space-composer-picker="true">
      <ComposerMenuButton
        label={pickerLabel}
        icon={Icons.ChevronBottom}
        face={{
          content: (
            <>
              {targetRoom?.accentColor && <RoomDot color={targetRoom.accentColor} />}
              <Text as="span" size="T200" truncate {...ownDirectionLine}>
                {pickerFace}
              </Text>
            </>
          ),
          label: pickerFace,
        }}
      >
        {(controls) => (
          <DestinationOptions
            rooms={eligibleRooms}
            targetId={targetRoomId}
            choose={controls.choose}
            onSelect={chooseTarget}
          />
        )}
      </ComposerMenuButton>
    </span>
  );

  const renderDock = (content: ReactNode) => (
    <div
      className={css.ComposerDock}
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
      <>
        <Text size="T200" className={css.ReadOnlyNotice} role="status" {...ownDirectionLine}>
          {notice}
        </Text>
        {hasDraft && !detachedEntry && (
          <div className={css.ComposerTargetBar}>
            {picker}
            <button type="button" className={overviewCss.SortButton} onClick={clearDraft}>
              <span className={overviewCss.ButtonFace}>
                <Text as="span" size="T200">
                  {t('allThreads.scope.clearDraft')}
                </Text>
              </span>
            </button>
          </div>
        )}
      </>
    );
  }

  const useDropdown = screenSize === ScreenSize.Mobile || eligibleRooms.length > MAX_INLINE_PILLS;

  return renderDock(
    <>
      <div className={css.ComposerTargetBar}>
        {detachedEntry || pending ? (
          <Text as="span" size="T200" truncate {...ownDirectionLine}>
            {pickerFace}
          </Text>
        ) : useDropdown ? (
          picker
        ) : (
          <>
            <Text as="span" size="T200" priority="400">
              {t('spaceThreads.composer.postTo')}
            </Text>
            {eligibleRooms.map((item) => {
              const active = item.room.roomId === targetRoom.room.roomId;
              return (
                <button
                  key={item.room.roomId}
                  type="button"
                  className={classNames(
                    overviewCss.SortButton,
                    active && overviewCss.SortButtonActive
                  )}
                  aria-pressed={active}
                  onClick={() => chooseTarget(item.room.roomId)}
                  data-space-composer-target={item.room.roomId}
                >
                  <span className={overviewCss.ButtonFace}>
                    <RoomDot color={item.accentColor} />
                    <Text as="span" size="T200" className={css.RoomChipName} {...ownDirectionLine}>
                      {item.badgeLabel}
                    </Text>
                  </span>
                </button>
              );
            })}
          </>
        )}
      </div>
      {pane.selected && <PendingSubmissionPane pending={pane.selected} back={pane.back} docked />}
      <div hidden={!!pane.selected}>
        <RoomInput
          pendingThread={pane}
          editor={editor}
          fileDropContainerRef={fileDropContainerRef}
          roomId={targetRoom.room.roomId}
          room={targetRoom.room}
          stagedDraftKey={draftKey}
          threadingEnabled={roomThreadMode !== 'room'}
          pauseModelDiscovery={passive}
          onRestoreDestination={setChosenTargetRoomId}
          onRoomMessageSent={onRoomMessageSent}
        />
      </div>
    </>
  );
}
