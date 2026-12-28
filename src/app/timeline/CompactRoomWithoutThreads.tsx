import { useOpenDestination } from '../navigation/destinationContext';
import { Box, Text, config } from 'folds';
import type { Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { KitButton } from '../ui/kit/Button';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { usePowerLevelsContext } from '../matrix/hooks/usePowerLevels';
import { useRoomCreators } from '../matrix/hooks/useRoomCreators';
import { useRoomPermissions } from '../matrix/hooks/useRoomPermissions';
import { useStateEvent } from '../matrix/hooks/useStateEvent';
import { StateEvent } from '../matrix/types/room';
import { EmptyState } from '../threads/overview/CompactRoomView.css';

/**
 * The start of a Compact room that has no thread at all, where its cards would begin: the same
 * "No threads" box the cards show when a filter hides them all, which here also says how to start
 * a thread, to someone the room shows a composer to, and opens the Quick tour. It stands in for
 * the room's intro, whose name and topic the header above already shows.
 */
export function CompactRoomWithoutThreads({ room }: { room: Room }) {
  const { t } = useTranslation();
  const openDestination = useOpenDestination();
  // The hint points at the composer, which a room that takes no messages from this person, or
  // none at all since it was upgraded, does not show (RoomView).
  const myUserId = useMatrixClient().getSafeUserId();
  const canSend = useRoomPermissions(useRoomCreators(room), usePowerLevelsContext()).event(
    'm.room.message',
    myUserId
  );
  const tombstone = useStateEvent(room, StateEvent.RoomTombstone);
  return (
    <div data-compact-room-without-threads="" style={{ paddingInline: config.space.S300 }}>
      <Box className={EmptyState}>
        <Box direction="Column" alignItems="Center" gap="100">
          <Text size="T300" priority="300" align="Center">
            {t('mindroomUi.threads.compactRoomView.noThreads')}
          </Text>
          {canSend && !tombstone && (
            <Text size="T300" priority="300" align="Center">
              {t('tour.entries.noThreadsHint')}
            </Text>
          )}
          <KitButton
            data-tour-entry="empty-room"
            tone="primary"
            fill="None"
            onClick={() =>
              openDestination({ destination: 'dialog/tour', params: { level: 'quick' } })
            }
          >
            <Text as="span" size="B300">
              {t('tour.entries.howThreadsWork')}
            </Text>
          </KitButton>
        </Box>
      </Box>
    </div>
  );
}
