import classNames from 'classnames';
import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { localDigits } from '../lib/localDigits';
import * as css from './roomSchedules.css';

type Props<T extends string> = {
  label: string;
  options: readonly (readonly [value: T, label: string, count: number])[];
  value: T;
  onSelect: (value: T) => void;
};

export function CountedFilterStrip<T extends string>({
  label,
  options,
  value,
  onSelect,
}: Props<T>) {
  const { i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  return (
    <div role="group" aria-label={label} className={css.FilterBar}>
      {options.map(([id, name, count]) => (
        // eslint-disable-next-line mindroom/no-raw-button -- Counted filters form one row of adjacent pressed chips.
        <button
          key={id}
          type="button"
          aria-pressed={id === value}
          className={classNames(css.FilterPill, id === value && css.FilterPillActive)}
          onClick={() => onSelect(id)}
        >
          {id === value && <Icon size="50" src={Icons.Check} aria-hidden />}
          <span>{name}</span>{' '}
          <span className={css.FilterCount}>{localDigits(String(count), locale)}</span>
        </button>
      ))}
    </div>
  );
}
