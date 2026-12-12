import { useLayoutEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Avatar, Box, Icon, Icons, Text, config } from 'folds';
import { type Room, RoomEvent, RoomStateEvent, ThreadEvent } from 'matrix-js-sdk';
import { DialogCloseButton } from '../ui/DialogChrome';
import { Header, MenuItem } from '../ui/glass/GlassPrimitives';
import { PageScroll } from '../ui/page/PageScroll';
import { UserAvatar } from '../avatars/UserAvatar';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../matrix/hooks/useMediaAuthentication';
import { getMemberAvatarMxc, getMemberRawDisplayName, withoutNameDisguises } from '../matrix/room';
import { getMxIdLocalPart, mxcUrlToHttp } from '../matrix/matrix';
import { ownDirectionLine } from '../ui/directional';
import { getEventReadersById, sameReaders } from './receiptReaders';

/** The ID is shown separately, so there is no need to scan the room for name clashes. */
const getReaderName = (room: Room, userId: string): string =>
  withoutNameDisguises(getMemberRawDisplayName(room, userId) ?? '') ??
  getMxIdLocalPart(userId) ??
  userId;

const useEventReaders = (
  room: Room,
  eventId: string,
  myUserId: string | null,
  enabled: boolean
): string[] => {
  const [readers, setReaders] = useState<string[]>([]);

  useLayoutEffect(() => {
    if (!enabled) return undefined;
    let subscribed = true;
    let pending = false;
    const refresh = () => {
      const next = getEventReadersById(room, eventId, myUserId);
      setReaders((previous) => (sameReaders(previous, next) ? previous : next));
    };
    // Scan once per batch, after the SDK sets new members' membership and adds timeline events.
    const refreshSoon = () => {
      if (pending) return;
      pending = true;
      queueMicrotask(() => {
        pending = false;
        if (subscribed) refresh();
      });
    };
    refresh();
    room.on(RoomEvent.Receipt, refreshSoon);
    room.on(RoomEvent.Timeline, refreshSoon);
    room.on(ThreadEvent.Update, refreshSoon);
    room.on(RoomStateEvent.NewMember, refreshSoon);
    room.on(RoomStateEvent.Members, refreshSoon);
    return () => {
      subscribed = false;
      room.removeListener(RoomEvent.Receipt, refreshSoon);
      room.removeListener(RoomEvent.Timeline, refreshSoon);
      room.removeListener(ThreadEvent.Update, refreshSoon);
      room.removeListener(RoomStateEvent.NewMember, refreshSoon);
      room.removeListener(RoomStateEvent.Members, refreshSoon);
    };
  }, [room, eventId, myUserId, enabled]);

  return enabled ? readers : [];
};

type EventReadersProps = {
  room: Room;
  eventId: string;
  /** Who to list instead of the receipts on the event, when the caller already knows. */
  readers?: string[];
  requestClose: () => void;
};

/** People whose read receipts have reached this message. */
export function EventReaders({ room, eventId, readers: known, requestClose }: EventReadersProps) {
  const client = useMatrixClient();
  const authenticatedMedia = useMediaAuthentication();
  const { t } = useTranslation();
  const onEvent = useEventReaders(room, eventId, client.getUserId(), known === undefined);
  const readers = known ?? onEvent;

  const getAvatarSrc = (userId: string): string | undefined => {
    const mxc = getMemberAvatarMxc(room, userId);
    if (!mxc) return undefined;
    return mxcUrlToHttp(client, mxc, authenticatedMedia, 96, 96, 'crop') ?? undefined;
  };

  return (
    <Box direction="Column" style={{ height: '100%', minHeight: 0 }}>
      <PageScroll
        style={{ flexGrow: 1, minHeight: 0 }}
        header={
          <Header
            size="500"
            style={{ paddingBlock: 0, paddingInline: `${config.space.S400} ${config.space.S200}` }}
          >
            <Box grow="Yes">
              <Text as="h2" size="H4">
                {t('sharedUi.eventReaders.readBy')}
              </Text>
            </Box>
            <DialogCloseButton label={t('sharedUi.eventReaders.close')} onClick={requestClose} />
          </Header>
        }
      >
        <Box direction="Column" style={{ padding: config.space.S200 }}>
          {readers.length === 0 && (
            <Text size="T300" style={{ padding: config.space.S200 }}>
              {t('sharedUi.eventReaders.empty')}
            </Text>
          )}
          {readers.map((userId) => {
            const name = getReaderName(room, userId);
            const avatar = (
              <Avatar size="200">
                <UserAvatar
                  alt={name}
                  src={getAvatarSrc(userId)}
                  userId={userId}
                  renderFallback={() => <Icon size="50" filled src={Icons.User} />}
                />
              </Avatar>
            );
            return (
              <MenuItem
                key={userId}
                as="div"
                radii="400"
                before={avatar}
                size="400"
                style={{ paddingInline: config.space.S200 }}
              >
                <Box grow="Yes" direction="Column" style={{ minWidth: 0 }}>
                  <Text size="T300" truncate {...ownDirectionLine}>
                    {name}
                  </Text>
                  {name !== userId && (
                    <Text size="T200" priority="300" truncate {...ownDirectionLine}>
                      {userId}
                    </Text>
                  )}
                </Box>
              </MenuItem>
            );
          })}
          <Text size="T200" priority="300" style={{ padding: config.space.S200 }}>
            {t('sharedUi.eventReaders.privacyNote')}
          </Text>
        </Box>
      </PageScroll>
    </Box>
  );
}
