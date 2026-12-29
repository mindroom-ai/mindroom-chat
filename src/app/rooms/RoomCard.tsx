import { ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Avatar, Box, Icon, Icons, Spinner, Text, as } from 'folds';
import { JoinRule } from 'matrix-js-sdk';
import { RoomAvatar } from '../avatars/RoomAvatar';
import { getRoomIconSrc } from '../avatars/roomIconSrc';
import { RoomAccessControl, type RoomAccessJoinRule } from './RoomAccessControl';
import { AsyncStatus } from '../lib/hooks/useAsyncCallback';
import { isRoomId } from '../matrix/matrix';
import { cardActionProps, pressCardAction } from '../lib/cardAction';
import * as css from './RoomCard.css';
import { revealDirectionControls } from '../ui/directional';
import { ModalLayer } from '../ui/ModalLayer';
import { KitButton } from '../ui/kit/Button';

export const RoomCardGrid = as<'div'>(({ className, ...props }, ref) => (
  <div {...props} className={classNames(css.CardGrid, className)} ref={ref} />
));

export const RoomCardBase = as<'div'>(({ className, ...props }, ref) => (
  <div {...props} className={classNames(css.RoomCardBase, className)} ref={ref} />
));

/** Where the card points: the address it was opened from, the confirmed ID, how to reach it. */
type CardTarget = { roomIdOrAlias: string; roomId?: string; viaServers?: string[] };

/** What the directory or summary says about the room; the address stands in for a missing name. */
type CardListing = { name?: string; topic?: string; avatarUrl?: string };

/** Member count and `m.space` for spaces. */
type CardFacts = { memberCount?: number; roomType?: string };

/** Renders the full topic, in the dialog that the topic button opens. */
type TopicViewerRenderer = (name: string, topic: string, requestClose: () => void) => ReactNode;

type RoomCardProps = CardTarget &
  CardListing &
  CardFacts & {
    /** IDs of the rooms the user has joined. */
    allRooms: string[];
    /** The access rule the room summary reported. */
    joinRule?: RoomAccessJoinRule;
    /** State of the summary request that `joinRule` came from. */
    accessStatus?: AsyncStatus;
    /** Retries the summary request after it failed. */
    onAccessRetry?: () => void;
    /** Opens a room the user has already joined. */
    onView?: (roomId: string) => void;
    renderTopicViewer: TopicViewerRenderer;
  };

/**
 * A room or space in a card grid: avatar, name, topic, members, and the way in (or View), which a
 * click anywhere else on the card presses too.
 */
export const RoomCard = as<'div', RoomCardProps>(
  (
    {
      roomIdOrAlias,
      roomId,
      viaServers,
      allRooms,
      name,
      topic,
      avatarUrl,
      memberCount,
      roomType,
      joinRule,
      accessStatus,
      onAccessRetry,
      onView,
      renderTopicViewer,
      ...divProps
    },
    ref
  ) => {
    const { t } = useTranslation();
    const [topicOpen, setTopicOpen] = useState(false);

    // Only an ID the server confirmed counts: a cached room's own alias claim is not trusted.
    const verifiedRoomId = roomId ?? (isRoomId(roomIdOrAlias) ? roomIdOrAlias : undefined);
    const joined = verifiedRoomId !== undefined && allRooms.includes(verifiedRoomId);
    const space = roomType === 'm.space';
    // Direction controls in the name and topic show as code points, so they cannot reorder them.
    const roomName = revealDirectionControls(name || roomIdOrAlias);
    const shownTopic = topic && revealDirectionControls(topic);

    // Only a summary that answered gives a rule (none in it means public). While it loads, or
    // after it failed, any rule passed in is unconfirmed, so access waits for a retry unless
    // the user's own membership (invite, knock) grants it.
    let knownJoinRule: RoomAccessJoinRule | undefined;
    if (accessStatus === AsyncStatus.Success) knownJoinRule = joinRule ?? JoinRule.Public;
    else if (accessStatus === undefined) knownJoinRule = joinRule;

    // While the summary loads, or after it failed with a way to retry, that takes the action's place.
    let fallback: ReactNode = null;
    if (accessStatus === AsyncStatus.Loading) {
      fallback = (
        <KitButton disabled size="sm" className={css.ActionButton}>
          <Spinner variant="Secondary" size="100" />
          <span className={css.ActionButtonLabel}>{t('sharedUi.roomCard.checkingAccess')}</span>
        </KitButton>
      );
    } else if (accessStatus === AsyncStatus.Error && onAccessRetry) {
      fallback = (
        <KitButton
          {...cardActionProps}
          before={<Icon src={Icons.Warning} size="50" />}
          onClick={onAccessRetry}
          size="sm"
          tone="critical"
          className={css.ActionButton}
        >
          <span className={css.ActionButtonLabel}>{t('sharedUi.roomCard.retryRoomInfo')}</span>
        </KitButton>
      );
    }

    const avatarFallback = () => (
      <Icon filled size="400" src={getRoomIconSrc(space, knownJoinRule)} />
    );

    return (
      // A click anywhere on the card, away from its topic, does what its button does.
      <RoomCardBase onClick={pressCardAction} {...divProps} ref={ref}>
        <Box gap="200" alignItems="Start">
          <Avatar size="500" radii="400">
            <RoomAvatar
              alt={roomName}
              src={avatarUrl}
              roomId={verifiedRoomId ?? roomIdOrAlias}
              renderFallback={avatarFallback}
            />
          </Avatar>
        </Box>
        <Box grow="Yes" direction="Column" gap="100">
          <Text size="H5" truncate>
            {roomName}
          </Text>
          {topic && (
            // eslint-disable-next-line mindroom/no-raw-folds-element -- The truncated topic is itself the viewer opener, not a standalone action.
            <Text
              as="button"
              type="button"
              size="T200"
              className={css.RoomCardTopic}
              onClick={() => setTopicOpen(true)}
            >
              {shownTopic}
            </Text>
          )}
          {shownTopic && topicOpen && (
            <ModalLayer
              aria-label={roomName}
              onClose={() => setTopicOpen(false)}
              focus={{ initialFocus: false }}
            >
              {renderTopicViewer(roomName, shownTopic, () => setTopicOpen(false))}
            </ModalLayer>
          )}
        </Box>
        <Box gap="200" alignItems="Center">
          {typeof memberCount === 'number' && (
            <Box grow="Yes" gap="100" alignItems="Center">
              <Icon size="50" src={Icons.User} />
              <Text size="T200" style={{ overflowWrap: 'anywhere' }}>
                {t('sharedUi.roomCard.members', { count: memberCount })}
              </Text>
            </Box>
          )}
          {joined && verifiedRoomId ? (
            <KitButton
              {...cardActionProps}
              className={css.ActionButton}
              size="sm"
              onClick={() => onView?.(verifiedRoomId)}
            >
              <span className={css.ActionButtonLabel}>{t('sharedUi.roomCard.view')}</span>
            </KitButton>
          ) : (
            <RoomAccessControl
              roomIdOrAlias={roomIdOrAlias}
              roomId={roomId}
              roomName={roomName}
              joinRule={knownJoinRule}
              viaServers={viaServers}
              fallback={fallback}
            >
              {(access) => (
                <KitButton
                  {...cardActionProps}
                  className={css.ActionButton}
                  tone={access.requested ? 'neutral' : 'primary'}
                  size="sm"
                  disabled={!access.canActivate}
                  onClick={access.activate}
                  before={
                    access.loading || access.succeeded ? (
                      <Spinner size="100" variant="Primary" />
                    ) : undefined
                  }
                >
                  <span className={css.ActionButtonLabel}>
                    {access.loading || access.succeeded
                      ? access.kind === 'knock'
                        ? t('sharedUi.roomCard.sendingRequest')
                        : t('sharedUi.roomCard.joining')
                      : access.requested
                        ? t('sharedUi.roomCard.requestSent')
                        : access.kind === 'knock'
                          ? t('sharedUi.roomCard.requestToJoin')
                          : t('sharedUi.roomCard.join')}
                  </span>
                </KitButton>
              )}
            </RoomAccessControl>
          )}
        </Box>
      </RoomCardBase>
    );
  }
);
