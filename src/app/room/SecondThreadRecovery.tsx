import { IconButton } from '../ui/glass/GlassPrimitives';
import { Box, Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';

import { useThreadTitle } from '../threads/fork/ThreadForkDivider';
import { IconTooltip } from '../ui/IconTooltip';
import { SplitIcon } from '../ui/panels/panelIcons';
import { Tab, TabLabel } from '../ui/panels/PanelFrame.css';
import { useSecondThreadFocus } from './SecondThreadPanel';
import * as css from './SecondThreadRecovery.css';

/** The kept thread when the row cannot support two live timelines. */
export function SecondThreadRecovery({
  room,
  threadId,
  onOpen,
  onClose,
  onGone,
}: {
  room: Room;
  threadId: string;
  onOpen: () => void;
  onClose: () => void;
  onGone: (hadFocus: boolean) => void;
}) {
  const { t } = useTranslation();
  const { probe, onFocus, onBlur } = useSecondThreadFocus(onGone);
  const name = useThreadTitle(room, threadId, undefined, undefined);
  return (
    <Box
      className={css.Recovery}
      data-testid="second-thread-recovery"
      alignItems="Center"
      direction="Column"
      onFocus={onFocus}
      onBlur={onBlur}
    >
      {probe}
      {/* eslint-disable-next-line mindroom/no-raw-button -- The recovery strip uses the panel tab's clipped title and directional split glyph. */}
      <button
        type="button"
        className={`${Tab} ${css.Open}`}
        onClick={onOpen}
        aria-label={t('thread.restoreSide', { name })}
      >
        <Icon src={SplitIcon} size="100" />
        <Text className={TabLabel} size="T200">
          <bdi>{name}</bdi>
        </Text>
      </button>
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
