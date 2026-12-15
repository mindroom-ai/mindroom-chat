import { Box, Button, Icon, IconButton, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';

import { IconTooltip } from '../ui/IconTooltip';
import { SplitIcon } from '../ui/panels/panelIcons';
import * as css from './SecondThreadRecovery.css';

/** The kept thread when the row cannot support two live timelines. */
export function SecondThreadRecovery({
  room,
  threadId,
  onOpen,
  onClose,
}: {
  room: Room;
  threadId: string;
  onOpen: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const root = room.getThread(threadId)?.rootEvent ?? room.findEventById(threadId);
  const body: unknown = root && root.getContent().body;
  const name =
    typeof body === 'string' && body.trim() ? body.trim().slice(0, 80) : room.name || room.roomId;
  return (
    <Box className={css.Recovery} data-testid="second-thread-recovery" alignItems="Center">
      <Button
        size="300"
        variant="SurfaceVariant"
        fill="None"
        onClick={onOpen}
        aria-label={t('thread.restoreSide', { name })}
      >
        <Icon src={SplitIcon} size="100" />
        <Text truncate size="T200">
          {name}
        </Text>
      </Button>
      <IconTooltip label={t('thread.close')}>
        {(ref) => (
          <IconButton
            ref={ref}
            size="300"
            variant="SurfaceVariant"
            fill="None"
            aria-label={t('thread.close')}
            onClick={onClose}
          >
            <Icon src={Icons.Cross} size="100" />
          </IconButton>
        )}
      </IconTooltip>
    </Box>
  );
}
