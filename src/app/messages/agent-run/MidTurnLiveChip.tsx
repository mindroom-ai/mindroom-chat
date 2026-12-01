import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import type { LivePendingMidTurnState } from '../../matrix/protocol/liveFrame';
import * as css from './MidTurnLiveChip.css';

export function MidTurnLiveChip({ state }: { state: LivePendingMidTurnState | undefined }) {
  const { t } = useTranslation();
  const steering = state === 'steering';
  return (
    <div
      className={state ? css.Chip[state] : css.Idle}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-mid-turn-status={state}
    >
      {state && (
        <>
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
        </>
      )}
    </div>
  );
}
