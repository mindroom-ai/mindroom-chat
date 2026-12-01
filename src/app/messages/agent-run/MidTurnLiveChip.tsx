import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import type { LivePendingMidTurnState } from '../../matrix/protocol/liveFrame';
import * as css from './MidTurnLiveChip.css';

export function MidTurnLiveChip({ state }: { state: LivePendingMidTurnState | undefined }) {
  const { t } = useTranslation();
  if (!state) return null;
  const steering = state === 'steering';
  return (
    <div className={css.Chip[state]} role="status" data-mid-turn-status={state}>
      <Icon
        className={css.Icon}
        src={steering ? Icons.ArrowGoRight : Icons.RecentClock}
        size="50"
        data-directional={steering ? 'true' : undefined}
        aria-hidden
      />
      <span className={css.Label}>
        {steering
          ? t('mindroomUi.messages.midTurn.steeringChip')
          : t('mindroomUi.messages.midTurn.queuedChip')}
      </span>
    </div>
  );
}
