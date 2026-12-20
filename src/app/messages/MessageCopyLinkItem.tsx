import { IconButton } from '../ui/glass/GlassPrimitives';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, Icons } from 'folds';
import type { Room } from 'matrix-js-sdk';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { copyToClipboard } from '../lib/dom';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getMatrixToRoomEvent } from '../matrix/matrix-to';
import type { EventAttachmentOwner } from '../matrix/protocol/eventAttachments';
import { getViaServers } from '../matrix/via-servers';
import { revealDirectionControls } from '../ui/directional';
import { MenuEntry } from '../ui/MenuEntry';

function CopyLinkAction({
  roomId,
  eventId,
  getRoom,
  onClose,
  attachmentName,
}: {
  roomId: string;
  eventId: string;
  getRoom: () => Room | null;
  onClose?: () => void;
  attachmentName?: string;
}) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const handleCopy = async (container?: HTMLElement) => {
    const room = getRoom();
    const copied = await copyToClipboard(
      getMatrixToRoomEvent(roomId, eventId, room ? getViaServers(room) : undefined),
      container
    );
    setFailed(!copied);
    if (copied) onClose?.();
  };
  const label = failed
    ? t('threadActions.failed')
    : t('mindroomUi.messages.messageCopyActions.copyLink');
  const icon = failed ? Icons.Warning : Icons.Link;
  return attachmentName === undefined ? (
    <MenuEntry
      label={label}
      icon={icon}
      critical={failed}
      onSelect={(event) => void handleCopy(event.currentTarget)}
    />
  ) : (
    <IconButton
      size="300"
      radii="300"
      variant={failed ? 'Critical' : 'SurfaceVariant'}
      aria-label={attachmentName ? `${label}: ${revealDirectionControls(attachmentName)}` : label}
      title={label}
      onClick={(evt) => void handleCopy(evt.currentTarget)}
    >
      <Icon size="100" src={icon} />
    </IconButton>
  );
}

/** The message menu's permalink action. */
export function MessageCopyLinkItem({
  room,
  eventId,
  onClose,
}: {
  room: Room;
  eventId: string;
  onClose?: () => void;
}) {
  return (
    <CopyLinkAction roomId={room.roomId} eventId={eventId} getRoom={() => room} onClose={onClose} />
  );
}

export const hasAttachmentLink = (owner?: EventAttachmentOwner): owner is EventAttachmentOwner =>
  !!owner && !owner.redacted && isConfirmedMatrixEventId(owner.eventId);

/** Permalink to the original attachment event; a named icon button, or a row in a viewer menu. */
export function AttachmentCopyLink({
  owner,
  name,
  onClose,
}: { owner?: EventAttachmentOwner } & (
  { name: string; onClose?: never } | { name?: never; onClose: () => void }
)) {
  const client = useMatrixClient();
  if (!hasAttachmentLink(owner)) return null;
  return (
    <CopyLinkAction
      key={`${owner.roomId}/${owner.eventId}`}
      roomId={owner.roomId}
      eventId={owner.eventId}
      getRoom={() => client.getRoom(owner.roomId)}
      attachmentName={name}
      onClose={onClose}
    />
  );
}
