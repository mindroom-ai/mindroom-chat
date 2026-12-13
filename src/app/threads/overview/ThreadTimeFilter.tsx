import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { IconChevronDown, IconClock } from '@tabler/icons-react';
import { Text } from 'folds';
import type { ThreadTimeFilter as TimeFilter } from '../../event-store/threads/roomThreadOverviewModel';
import {
  isThreadTimeFilterDays,
  THREAD_TIME_FILTER_MAX_DAYS,
  THREAD_TIME_FILTER_MIN_DAYS,
} from '../../event-store/threads/threadTimeFilter';
import { localDigits } from '../../lib/localDigits';
import { iconSizeStyle } from '../../ui/iconSize';
import { KitButton } from '../../ui/kit/Button';
import { ErrorText } from '../../ui/kit/Fields.css';
import { TextField } from '../../ui/kit/TextField';
import { ToolbarPopover } from './ToolbarPopover';
import { TightTriggerIcon, TightTriggerLabel } from './RoomThreadOverview.css';
import { PopoverField } from './ThreadFilterDropdown.css';
import * as css from './ThreadTimeFilter.css';

const PRESETS = [
  undefined,
  { kind: 'within', days: 1 },
  { kind: 'within', days: 3 },
  { kind: 'within', days: 7 },
  { kind: 'within', days: 30 },
  { kind: 'olderThan', days: 7 },
] as const;

export function useThreadTimeLabels() {
  const { t, i18n } = useTranslation();
  const number = (days: number) => localDigits(String(days), i18n.language);
  return {
    long: (time: TimeFilter | undefined) => {
      if (!time) return t('threadFilter.anyTime');
      if (time.kind === 'olderThan')
        return t('threadFilter.olderThan', { count: time.days, number: number(time.days) });
      return time.days === 1
        ? t('threadFilter.today24h')
        : t('threadFilter.within', { count: time.days, number: number(time.days) });
    },
    short: (time: TimeFilter | undefined) => {
      if (!time) return t('threadFilter.time');
      if (time.kind === 'olderThan')
        return t('threadFilter.shortOlder', { number: number(time.days) });
      return time.days === 1
        ? t('threadFilter.day24h')
        : t('threadFilter.shortDays', { number: number(time.days) });
    },
  };
}

function TimeOptions({
  value,
  onChange,
}: {
  value?: TimeFilter;
  onChange: (value: TimeFilter | undefined) => void;
}) {
  const { t } = useTranslation();
  const labels = useThreadTimeLabels();
  const [days, setDays] = useState(value?.kind === 'within' ? String(value.days) : '');
  const [invalid, setInvalid] = useState(false);
  const errorId = useId();
  const isCurrent = (option: TimeFilter | undefined) =>
    value?.kind === option?.kind && value?.days === option?.days;

  return (
    <div
      className={css.Options}
      onKeyDown={(event) => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        if (event.target instanceof HTMLInputElement && event.target.type === 'number') return;
        const stops = [...event.currentTarget.querySelectorAll<HTMLElement>('button, input')];
        const at = stops.indexOf(event.target as HTMLElement);
        event.preventDefault();
        stops[(at + (event.key === 'ArrowDown' ? 1 : stops.length - 1)) % stops.length]?.focus();
      }}
    >
      {PRESETS.map((option, index) => (
        <button
          key={index}
          type="button"
          className={css.Preset}
          aria-pressed={isCurrent(option)}
          data-initial-focus={
            isCurrent(option) || (index === 0 && !PRESETS.some(isCurrent)) ? '' : undefined
          }
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onChange(option)}
        >
          {labels.long(option)}
        </button>
      ))}
      <form
        className={css.Custom}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          const parsed = Number(days);
          if (!isThreadTimeFilterDays(parsed)) {
            setInvalid(true);
            return;
          }
          onChange({ kind: 'within', days: parsed });
        }}
      >
        <TextField
          className={PopoverField}
          type="number"
          inputMode="numeric"
          min={THREAD_TIME_FILTER_MIN_DAYS}
          max={THREAD_TIME_FILTER_MAX_DAYS}
          step={1}
          value={days}
          label={t('threadFilter.customDays')}
          aria-invalid={invalid ? true : undefined}
          data-invalid={invalid ? '' : undefined}
          aria-describedby={invalid ? errorId : undefined}
          onChange={(event) => {
            setDays(event.target.value);
            setInvalid(false);
          }}
        />
        <KitButton
          className={css.Apply}
          type="submit"
          size="sm"
          tone="primary"
          fill="Soft"
          onMouseDown={(event) => event.preventDefault()}
        >
          {t('threadFilter.apply')}
        </KitButton>
      </form>
      {invalid && (
        <Text id={errorId} className={ErrorText} size="T200" role="alert">
          {t('threadFilter.invalidDays')}
        </Text>
      )}
    </div>
  );
}

export function ThreadTimeFilter({
  value,
  onChange,
}: {
  value?: TimeFilter;
  onChange: (value: TimeFilter | undefined) => void;
}) {
  const { t } = useTranslation();
  const labels = useThreadTimeLabels();
  const label = value
    ? t('threadFilter.timeChip', { value: labels.long(value) })
    : t('threadFilter.time');
  return (
    <ToolbarPopover
      name="time-filter"
      label={label}
      active={Boolean(value)}
      className={css.Popover}
      trigger={
        <span className={value ? css.ActiveTrigger : css.Trigger}>
          <span className={TightTriggerIcon} aria-hidden="true">
            <IconClock style={iconSizeStyle(value ? 10 : 14)} data-icon-motion="clock" />
          </span>
          <span className={value ? undefined : TightTriggerLabel}>
            <Text as="span" size="T200" className={value ? css.ActiveLabel : undefined}>
              {labels.short(value)}
            </Text>
          </span>
          <span className={TightTriggerLabel} aria-hidden="true">
            <IconChevronDown style={iconSizeStyle(14)} data-icon-motion="chevron" />
          </span>
        </span>
      }
    >
      {(close) => (
        <TimeOptions
          value={value}
          onChange={(next) => {
            onChange(next);
            close();
          }}
        />
      )}
    </ToolbarPopover>
  );
}
