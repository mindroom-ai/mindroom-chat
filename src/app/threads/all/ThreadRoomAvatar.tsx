import { useCallback, useEffect, useRef, useState } from 'react';
import { Avatar, Text, toRem } from 'folds';
import { RoomAvatar, RoomIcon } from '../../avatars/RoomAvatar';
import { nameInitials } from '../../lib/common';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { observeElementVisibility } from '../../lib/hooks/usePauseWhenHidden';
import { matchesEnum } from '../../lib/matchesEnum';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { useStateEventCallback } from '../../matrix/hooks/useStateEventCallback';
import { getDirectPartnerId, getDirectRoomAvatarUrl, getRoomAvatarUrl } from '../../matrix/room';
import { StateEvent } from '../../matrix/types/room';
import type { SpaceRoomItem } from './roomCatalog';

const dimensions = { card: 16, control: 20, menu: 24 };

/** The same room or DM tile in the Rooms filter, composer destinations, and thread badges. */
export function ThreadRoomAvatar({
  item: { room, kind, name },
  size = 'menu',
  className,
}: {
  item: SpaceRoomItem;
  size?: keyof typeof dimensions;
  className?: string;
}) {
  const mx = useMatrixClient();
  const authenticated = useMediaAuthentication();
  const direct = kind !== 'room';
  const length = toRem(dimensions[size]);
  const { roomId } = room;
  const [, refresh] = useForceUpdate();
  useStateEventCallback(
    mx,
    useCallback(
      (event) => {
        if (event.getRoomId() !== roomId) return;
        const type = event.getType();
        if (
          matchesEnum(type, StateEvent.RoomAvatar) ||
          matchesEnum(type, StateEvent.RoomJoinRules) ||
          (direct && matchesEnum(type, StateEvent.RoomMember))
        ) {
          refresh();
        }
      },
      [direct, roomId, refresh]
    )
  );
  const src = direct
    ? getDirectRoomAvatarUrl(mx, room, 96, authenticated)
    : getRoomAvatarUrl(mx, room, 96, authenticated);
  const avatarRef = useRef<HTMLSpanElement>(null);
  const [seen, setSeen] = useState(false);
  // Gate the URL itself: RoomAvatar can start a renderer fetch before it has an <img>.
  const defer = size === 'menu' && !!src && !seen && typeof IntersectionObserver === 'function';
  useEffect(() => {
    const avatar = avatarRef.current;
    if (!defer || !avatar) return undefined;
    return observeElementVisibility(avatar, (visible) => {
      if (visible) setSeen(true);
    });
  }, [defer]);

  return (
    <Avatar
      ref={avatarRef}
      className={className}
      size="200"
      radii={size === 'menu' ? '400' : '300'}
      style={{ inlineSize: length, blockSize: length, flexShrink: 0 }}
      aria-hidden="true"
    >
      <RoomAvatar
        roomId={roomId}
        fallbackId={direct ? getDirectPartnerId(room) : undefined}
        src={defer ? undefined : src}
        alt=""
        renderFallback={() =>
          direct ? (
            <Text as="span" size={size === 'menu' ? 'H6' : 'T200'}>
              {nameInitials(name)}
            </Text>
          ) : (
            <RoomIcon size={size === 'menu' ? '100' : '50'} joinRule={room.getJoinRule?.()} />
          )
        }
      />
    </Avatar>
  );
}
