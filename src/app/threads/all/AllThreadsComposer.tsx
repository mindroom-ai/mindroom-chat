import { useCallback, useEffect, useMemo, useState, type RefObject } from 'react';
import { Icons, Text } from 'folds';
import { useAtom, useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { MatrixEvent } from 'matrix-js-sdk';
import classNames from 'classnames';
import {
  ComposerMenuButton,
  ComposerRadioMenuEntry,
  type ComposerMenuControls,
} from '../../composer/ComposerMenuButton';
import { RoomInput } from '../../composer/RoomInput';
import {
  getSpaceThreadsDraftKey,
  spaceThreadsDestinationAtomFamily,
  spaceThreadsHasDraftAtom,
} from '../../composer/roomInputDrafts';
import { useEditor } from '../../editor/Editor';
import {
  isConfirmedMatrixEventId,
  isLocalEchoEventId,
} from '../../event-store/threads/threadRouteUtils';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { usePassivePeek } from '../../lib/hooks/usePaneCollapsed';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { matchesEnum } from '../../lib/matchesEnum';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useStateEventCallback } from '../../matrix/hooks/useStateEventCallback';
import { canSendMessageInRoom } from '../../matrix/room';
import { StateEvent } from '../../matrix/types/room';
import * as overviewCss from '../../threads/overview/RoomThreadOverview.css';
import { ownDirectionLine } from '../../ui/directional';
import { RoomDot } from './RoomDot';
import { resolveComposerTargetRoom } from './allThreadsModel';
import { getAllThreadsScopeKey, type AllThreadsScope, type ThreadRoomItem } from './roomCatalog';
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
  targetId: string;
  choose: ComposerMenuControls['choose'];
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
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
        <input
          className={css.ComposerRoomSearch}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('allThreads.composer.searchRooms')}
          aria-label={t('allThreads.composer.searchRooms')}
        />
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
        <Text size="T200" role="status">
          {t('allThreads.composer.noMatches')}
        </Text>
      )}
    </>
  );
}

type AllThreadsComposerProps = {
  scope: AllThreadsScope;
  rooms: readonly ThreadRoomItem[];
  roomsById: ReadonlyMap<string, ThreadRoomItem>;
  activeRoomIds: readonly string[];
  fileDropContainerRef: RefObject<HTMLElement | null>;
  onThreadCreated: (roomId: string, eventId: string) => void;
};

export function AllThreadsComposer({
  scope,
  rooms,
  roomsById,
  activeRoomIds,
  fileDropContainerRef,
  onThreadCreated,
}: AllThreadsComposerProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const myUserId = mx.getSafeUserId();
  const screenSize = useScreenSizeContext();
  const passive = usePassivePeek();
  const editor = useEditor();
  const [permissionsVersion, refreshPermissions] = useForceUpdate();
  const draftKey = getSpaceThreadsDraftKey(myUserId, getAllThreadsScopeKey(scope));
  const [chosenTargetRoomId, setChosenTargetRoomId] = useAtom(
    spaceThreadsDestinationAtomFamily(draftKey)
  );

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

  const sendableRoomIds = useMemo(() => {
    void permissionsVersion;
    return rooms
      .filter((item) => canSendMessageInRoom(item.room, myUserId))
      .map((item) => item.room.roomId);
  }, [myUserId, permissionsVersion, rooms]);

  // Returns a boolean so subsequent keystrokes do not re-render this dock.
  const allowUnfilteredFallback = scope.kind === 'space';
  const hasDraft = useAtomValue(useMemo(() => spaceThreadsHasDraftAtom(draftKey), [draftKey]));

  const { targetRoomId, destinationRoomIds } = useMemo(
    () =>
      resolveComposerTargetRoom({
        activeRoomIds,
        sendableRoomIds,
        currentTargetRoomId: chosenTargetRoomId,
        hasDraft,
        allowUnfilteredFallback,
      }),
    [activeRoomIds, allowUnfilteredFallback, chosenTargetRoomId, hasDraft, sendableRoomIds]
  );
  // Freeze destination once the composer holds a draft when none is stored yet, so a temporarily
  // non-sendable stored target stays intact while displaying the resolver fallback.
  useEffect(() => {
    if (hasDraft) {
      if (targetRoomId && chosenTargetRoomId === undefined) {
        setChosenTargetRoomId(targetRoomId);
      }
    } else if (chosenTargetRoomId !== undefined && targetRoomId !== chosenTargetRoomId) {
      setChosenTargetRoomId(undefined);
    }
  }, [chosenTargetRoomId, hasDraft, setChosenTargetRoomId, targetRoomId]);

  const targetRoom = targetRoomId ? roomsById.get(targetRoomId) : undefined;
  const onRoomMessageSent = useCallback(
    (eventId: string): boolean => {
      if (!targetRoomId || (!isConfirmedMatrixEventId(eventId) && !isLocalEchoEventId(eventId))) {
        return false;
      }
      onThreadCreated(targetRoomId, eventId);
      return true;
    },
    [onThreadCreated, targetRoomId]
  );

  if (!targetRoom) {
    return (
      <div className={css.ComposerDock} data-space-composer="true">
        <Text size="T200" className={css.ReadOnlyNotice}>
          {t(
            scope.kind === 'all' ? 'allThreads.composer.readOnly' : 'spaceThreads.composer.readOnly'
          )}
        </Text>
      </div>
    );
  }

  const eligibleRooms = destinationRoomIds
    .map((id) => roomsById.get(id))
    .filter((item): item is ThreadRoomItem => Boolean(item));
  const draftPinnedOutsideFilter = hasDraft && !activeRoomIds.includes(targetRoom.room.roomId);
  const useDropdown = screenSize === ScreenSize.Mobile || eligibleRooms.length > MAX_INLINE_PILLS;
  const postToRoomLabel = t(
    scope.kind === 'all' ? 'allThreads.composer.postToRoom' : 'spaceThreads.composer.postToRoom',
    { room: targetRoom.badgeLabel }
  );

  return (
    <div
      className={css.ComposerDock}
      data-space-composer="true"
      data-space-composer-active-target={targetRoom.room.roomId}
    >
      <div className={css.ComposerTargetBar}>
        {useDropdown ? (
          <span data-space-composer-picker="true">
            <ComposerMenuButton
              label={t('spaceThreads.composer.chooseRoomAria')}
              icon={Icons.ChevronBottom}
              face={{
                content: (
                  <>
                    <RoomDot color={targetRoom.accentColor} />
                    <Text as="span" size="T200" truncate {...ownDirectionLine}>
                      {postToRoomLabel}
                    </Text>
                  </>
                ),
                label: postToRoomLabel,
              }}
            >
              {(controls) => (
                <DestinationOptions
                  rooms={eligibleRooms}
                  targetId={targetRoom.room.roomId}
                  choose={controls.choose}
                  onSelect={setChosenTargetRoomId}
                />
              )}
            </ComposerMenuButton>
          </span>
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
                  onClick={() => setChosenTargetRoomId(item.room.roomId)}
                  data-space-composer-target={item.room.roomId}
                >
                  <RoomDot color={item.accentColor} />
                  <Text as="span" size="T200" className={css.RoomChipName} {...ownDirectionLine}>
                    {item.badgeLabel}
                  </Text>
                </button>
              );
            })}
          </>
        )}
        {draftPinnedOutsideFilter && (
          <Text
            as="span"
            size="T200"
            className={css.ComposerDraftNote}
            data-space-composer-draft-pinned={targetRoom.room.roomId}
          >
            {t(
              scope.kind === 'all'
                ? 'allThreads.composer.draftPinned'
                : 'spaceThreads.composer.draftPinned',
              { room: targetRoom.badgeLabel }
            )}
          </Text>
        )}
      </div>
      <RoomInput
        editor={editor}
        fileDropContainerRef={fileDropContainerRef}
        roomId={targetRoom.room.roomId}
        room={targetRoom.room}
        stagedDraftKey={draftKey}
        pauseModelDiscovery={passive}
        onRestoreDestination={setChosenTargetRoomId}
        onRoomMessageSent={onRoomMessageSent}
      />
    </div>
  );
}
