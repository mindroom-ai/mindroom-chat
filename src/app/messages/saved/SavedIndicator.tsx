import { Icon, Icons } from 'folds';
import classNames from 'classnames';
import { savedMessageStrings as strings } from './strings';
import { useIsMessageSaved } from './useSavedMessages';
import * as css from './SavedIndicator.css';

export function SavedIndicator({ eventId, floating }: { eventId: string; floating?: boolean }) {
  const saved = useIsMessageSaved(eventId);
  if (!saved) return null;
  return (
    <span className={classNames(css.Indicator, floating && css.Floating)}>
      <span role="img" aria-label={strings.saved} title={strings.saved}>
        <Icon size="100" src={Icons.Bookmark} filled aria-hidden />
      </span>
    </span>
  );
}
