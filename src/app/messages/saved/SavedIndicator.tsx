import { useTranslation } from 'react-i18next';
import { Icon, Icons } from 'folds';
import classNames from 'classnames';
import { useIsMessageSaved } from './useSavedMessages';
import * as css from './SavedIndicator.css';

export function SavedIndicator({ eventId, floating }: { eventId: string; floating?: boolean }) {
  const { t } = useTranslation();
  const saved = useIsMessageSaved(eventId);
  if (!saved) return null;
  return (
    <span className={classNames(css.Indicator, floating && css.Floating)}>
      <span
        role="img"
        aria-label={t('featureUi.savedMessages.saved')}
        title={t('featureUi.savedMessages.saved')}
      >
        <Icon size="100" src={Icons.Bookmark} filled aria-hidden />
      </span>
    </span>
  );
}
