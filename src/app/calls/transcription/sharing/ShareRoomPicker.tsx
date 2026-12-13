import { useTranslation } from 'react-i18next';
import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Avatar, Icon, Icons, Input, Text } from 'folds';
import {
  ClientEvent,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
  type SyncState,
} from 'matrix-js-sdk';
import { RoomAvatar, RoomIcon } from '../../../avatars/RoomAvatar';
import { parseDirectRoomIds } from '../../../matrix/directRooms';
import { useMediaAuthentication } from '../../../matrix/hooks/useMediaAuthentication';
import { getAccountData, getDirectRoomAvatarUrl, getRoomAvatarUrl } from '../../../matrix/room';
import { navigationRoomsAtom } from '../../../matrix/state/archivedRooms';
import { mDirectAtom } from '../../../matrix/state/mDirectList';
import { allRoomsAtom } from '../../../matrix/state/roomList';
import { getRecentRoomsAtom } from '../../../navigation/recentRooms';
import { SheetScrollArea } from '../../../ui/DialogChrome';
import { InsetField, SheetRow } from '../../../ui/DialogChrome.css';
import { ownDirectionLine } from '../../../ui/directional';
import { listShareRooms, matchesRoomQuery, type ShareRoomCandidate } from './roomCandidates';
import * as css from './CallTranscriptShareDialog.css';

/** Refresh choices when permissions, encryption, or a room name changes while the sheet is open. */
export const useShareRooms = (mx: MatrixClient, sourceRoomId: string) => {
  const ids = useAtomValue(navigationRoomsAtom);
  const allIds = useAtomValue(allRoomsAtom);
  const directIds = useAtomValue(mDirectAtom);
  const userId = mx.getUserId() ?? '';
  const recent = useAtomValue(getRecentRoomsAtom(userId));
  const [version, refresh] = useState(0);
  useEffect(() => {
    const update = () => refresh((version) => version + 1);
    const updateOnSyncChange = (state: SyncState, prevState: SyncState | null) => {
      if (state !== prevState) update();
    };
    mx.on(RoomStateEvent.Events, update);
    mx.on(RoomEvent.Name, update);
    mx.on(RoomEvent.MyMembership, update);
    mx.on(ClientEvent.Sync, updateOnSyncChange);
    return () => {
      mx.off(RoomStateEvent.Events, update);
      mx.off(RoomEvent.Name, update);
      mx.off(RoomEvent.MyMembership, update);
      mx.off(ClientEvent.Sync, updateOnSyncChange);
    };
  }, [mx]);
  const sourceEncrypted = mx.getRoom(sourceRoomId)?.hasEncryptionStateEvent() ?? false;
  const rooms = useMemo(() => {
    // SDK rooms can change even when the room ID atoms do not.
    void version;
    return userId
      ? listShareRooms(
          mx,
          allIds.length || ids.length ? ids : mx.getRooms().map((room) => room.roomId),
          directIds.size
            ? directIds
            : parseDirectRoomIds(getAccountData(mx, 'm.direct')?.getContent()),
          recent.map(({ roomId }) => roomId),
          userId,
          { roomId: sourceRoomId, encrypted: sourceEncrypted }
        )
      : [];
  }, [mx, ids, allIds, directIds, recent, userId, sourceRoomId, sourceEncrypted, version]);
  return { rooms, sourceEncrypted };
};

export function ShareRoomLabel({ room }: { room: ShareRoomCandidate }) {
  const { name, disambiguator } = room;
  return (
    <>
      <bdi>{name}</bdi>
      {disambiguator && (
        <>
          {' '}
          (<bdi>{disambiguator}</bdi>)
        </>
      )}
    </>
  );
}

type ShareRoomPickerProps = {
  mx: MatrixClient;
  rooms: readonly ShareRoomCandidate[];
  sourceEncrypted: boolean;
  selectedId: string | null;
  onSelect: (roomId: string) => void;
};

export function ShareRoomPicker({
  mx,
  rooms,
  sourceEncrypted,
  selectedId,
  onSelect,
}: ShareRoomPickerProps) {
  const { t } = useTranslation();
  const authenticated = useMediaAuthentication();
  const [query, setQuery] = useState('');
  const selected = rooms.find(({ roomId }) => roomId === selectedId);
  const shown = rooms.filter((room) => matchesRoomQuery(room, query));
  return (
    <section className={css.Stack} aria-label={t('featureUi.transcriptSharing.destination')}>
      <Text as="h3" size="H6">
        {t('featureUi.transcriptSharing.destination')}
      </Text>
      <Text as="p" size="T200" {...ownDirectionLine}>
        {selected ? (
          <>
            {t('featureUi.transcriptSharing.destination')}: <ShareRoomLabel room={selected} />
          </>
        ) : (
          t('featureUi.transcriptSharing.chooseRoom')
        )}
      </Text>
      {sourceEncrypted && (
        <Text as="p" size="T200" className={css.Warning}>
          {t('featureUi.transcriptSharing.blocked')}
        </Text>
      )}
      {selectedId && !selected && (
        <Text as="p" size="T200" role="status">
          {t('featureUi.transcriptSharing.targetUnavailable')}
        </Text>
      )}
      <Input
        className={InsetField}
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={t('featureUi.transcriptSharing.search')}
        aria-label={t('featureUi.transcriptSharing.search')}
        before={<Icon size="100" src={Icons.Search} aria-hidden />}
      />
      <SheetScrollArea className={css.Choices} chainOverscroll>
        {shown.map((room) => {
          const { roomId, direct, encrypted } = room;
          const sdkRoom = mx.getRoom(roomId);
          const avatar = direct ? getDirectRoomAvatarUrl : getRoomAvatarUrl;
          return (
            <button
              key={roomId}
              type="button"
              className={`${SheetRow} ${css.RoomOption}`}
              aria-pressed={roomId === selectedId}
              disabled={room.blockedByE2ee}
              onClick={() => onSelect(roomId)}
            >
              <Avatar size="200" aria-hidden>
                <RoomAvatar
                  roomId={roomId}
                  src={sdkRoom ? avatar(mx, sdkRoom, 32, authenticated) : undefined}
                  alt=""
                  renderFallback={() => <RoomIcon joinRule={sdkRoom?.getJoinRule()} />}
                />
              </Avatar>
              <span
                className={room.disambiguator ? css.DisambiguatedRoomName : css.RoomName}
                {...ownDirectionLine}
              >
                <ShareRoomLabel room={room} />
              </span>
              {direct && (
                <span className={css.Badge}>{t('featureUi.transcriptSharing.direct')}</span>
              )}
              {room.isSourceRoom && (
                <span className={css.Badge}>{t('featureUi.transcriptSharing.source')}</span>
              )}
              {encrypted && (
                <span className={css.Badge}>
                  <Icon size="50" src={Icons.Lock} aria-hidden />
                  {t('featureUi.transcriptSharing.encrypted')}
                </span>
              )}
            </button>
          );
        })}
        {shown.length === 0 && (
          <Text as="p" size="T200">
            {t('featureUi.transcriptSharing.noRooms')}
          </Text>
        )}
      </SheetScrollArea>
    </section>
  );
}
