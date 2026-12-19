import { useId } from 'react';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { Avatar, Box, Icon, Icons, Text } from 'folds';
import { RoomAvatar, RoomIcon } from '../../avatars/RoomAvatar';
import { UserAvatar } from '../../avatars/UserAvatar';
import { nameInitials } from '../../lib/common';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getDirectPartnerId, getDirectRoomAvatarUrl, getRoomAvatarUrl } from '../../matrix/room';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { Button as kitButton } from '../../ui/kit/Button.css';
import type { ForwardErrorCode } from './forwardContent';
import type { ForwardTarget } from './forwardTargets';
import * as css from './ForwardMessageDialog.css';

export const forwardErrorKeys = {
  agentConfirmationRequired: 'featureUi.forwardMessage.agentConfirmationRequired',
  encrypted_to_plaintext: 'featureUi.forwardMessage.encrypted_to_plaintext',
  encryptedText: 'featureUi.forwardMessage.encryptedText',
  longTextLoading: 'featureUi.forwardMessage.longTextLoading',
  longTextUnavailable: 'featureUi.forwardMessage.longTextUnavailable',
  tooLarge: 'featureUi.forwardMessage.tooLarge',
  mediaTooLarge: 'featureUi.forwardMessage.mediaTooLarge',
  invalidMedia: 'featureUi.forwardMessage.invalidMedia',
  noShareableText: 'featureUi.forwardMessage.noShareableText',
  unresolvedToolRows: 'featureUi.forwardMessage.unresolvedToolRows',
  invalidSource: 'featureUi.forwardMessage.invalidSource',
  invalidTarget: 'featureUi.forwardMessage.invalidTarget',
  inactive: 'featureUi.forwardMessage.inactive',
  busy: 'featureUi.forwardMessage.busy',
  failed: 'featureUi.forwardMessage.failed',
} as const satisfies Record<ForwardErrorCode, string>;

function TargetAvatar({ target, useAuth }: { target: ForwardTarget; useAuth: boolean }) {
  const mx = useMatrixClient();
  const { room, dm } = target;
  const initials = dm ? nameInitials(target.name) : '';
  return (
    <Avatar size="300" radii={dm ? 'Pill' : '300'}>
      {dm ? (
        <UserAvatar
          userId={getDirectPartnerId(room) ?? room.roomId}
          src={getDirectRoomAvatarUrl(mx, room, 64, useAuth)}
          alt=""
          renderFallback={() =>
            initials ? (
              <Text as="span" size="L400">
                {initials}
              </Text>
            ) : (
              <Icon size="200" src={Icons.User} filled />
            )
          }
        />
      ) : (
        <RoomAvatar
          roomId={room.roomId}
          src={getRoomAvatarUrl(mx, room, 64, useAuth)}
          alt=""
          renderFallback={() => <RoomIcon joinRule={room.getJoinRule()} />}
        />
      )}
    </Avatar>
  );
}

export function ForwardDestinationRow({
  target,
  useAuth,
  chosen,
  sending,
  onSelect,
}: {
  target: ForwardTarget;
  useAuth: boolean;
  chosen: boolean;
  sending: boolean;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const name = revealDirectionControls(target.name);
  const warningId = target.blockedReason && `${id}-warning`;
  const lockId = target.encrypted ? `${id}-lock` : undefined;
  return (
    // eslint-disable-next-line mindroom/no-raw-button -- The sheet row lays out the avatar, text column and status icons directly on the button.
    <button
      type="button"
      className={classNames(kitButton({ tone: 'neutral', size: 'md', fill: 'None' }), css.Row)}
      aria-label={name}
      aria-pressed={chosen}
      aria-describedby={[warningId, lockId].filter(Boolean).join(' ') || undefined}
      data-blocked={target.blockedReason || undefined}
      disabled={sending || !!target.blockedReason}
      onClick={onSelect}
    >
      <TargetAvatar target={target} useAuth={useAuth} />
      <Box as="span" direction="Column" className={css.TargetText}>
        <Text as="span" size="T300" truncate {...ownDirectionLine}>
          {name}
        </Text>
        {target.blockedReason && (
          <Text as="span" size="T200" className={css.Warning} id={warningId}>
            {t(forwardErrorKeys[target.blockedReason])}
          </Text>
        )}
      </Box>
      {target.encrypted && (
        <Icon
          size="100"
          src={Icons.Lock}
          id={lockId}
          role="img"
          aria-label={t('featureUi.forwardMessage.encrypted')}
        />
      )}
      {chosen && <Icon size="100" src={Icons.Check} className={css.SelectedCheck} aria-hidden />}
    </button>
  );
}
