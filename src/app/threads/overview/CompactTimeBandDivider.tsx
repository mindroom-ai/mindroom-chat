import { Text } from 'folds';
import { useTranslation } from 'react-i18next';
import type { CompactTimeBandId } from './compactTimeBands';
import { TimeBandDivider } from './CompactRoomView.css';

type TimeBandDividerProps = { band: CompactTimeBandId; motionRow?: string };

export function CompactTimeBandDivider({ band, motionRow }: TimeBandDividerProps) {
  const { t } = useTranslation();
  return (
    <div
      className={TimeBandDivider}
      data-time-band={band}
      data-motion-row={motionRow}
      data-motion-fold-obstacle={motionRow ? undefined : ''}
    >
      <Text size="T200" priority="300">
        {t(`threadFilter.timeBand.${band}`)}
      </Text>
    </div>
  );
}
