import { type KeyboardEvent, useLayoutEffect, useRef, useState } from 'react';
import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { isComposingKey } from '../../lib/keyboard';
import { clampDay, isoDay, localDate, sameMonth } from '../../lib/localDate';
import { documentIsRightToLeft } from '../directional';
import { KitButton } from './Button';
import * as css from './DateField.css';

type WeekInfo = { firstDay: number };

// CLDR 48 first-day regions for browsers without the Intl.Locale week-info API.
const sundayFirstRegions = new Set(
  (
    'AG AS BD BR BS BT BW BZ CA CO DM DO ET GT GU HK HN ID IL IN IS JM JP KE KH KR LA MH MM MO ' +
    'MT MX MZ NI NP PA PE PH PK PR PT PY SA SG SV TH TT TW UM US VE VI WS YE ZA ZW'
  ).split(' ')
);
const saturdayFirstRegions = new Set('AF BH DJ DZ EG IQ IR JO KW LY OM QA SD SY'.split(' '));

const firstWeekday = (language: string): number => {
  const locale = new Intl.Locale(language) as Intl.Locale & {
    getWeekInfo?: () => WeekInfo;
    weekInfo?: WeekInfo;
  };
  const day = locale.getWeekInfo?.().firstDay ?? locale.weekInfo?.firstDay;
  if (day !== undefined) return day % 7;
  const region = locale.maximize().region ?? '';
  if (sundayFirstRegions.has(region)) return 0;
  return saturdayFirstRegions.has(region) ? 6 : 1;
};

const weekdayOffset = (date: Date, weekStart: number): number =>
  (date.getDay() - weekStart + 7) % 7;

function calendarKeyTarget(date: Date, key: string, weekStart: number): Date | undefined {
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();
  const shiftDays = (delta: number) => localDate(year, month, day + delta);
  switch (key) {
    case 'ArrowLeft':
      return shiftDays(documentIsRightToLeft() ? 1 : -1);
    case 'ArrowRight':
      return shiftDays(documentIsRightToLeft() ? -1 : 1);
    case 'ArrowUp':
      return shiftDays(-7);
    case 'ArrowDown':
      return shiftDays(7);
    case 'Home':
      return shiftDays(-weekdayOffset(date, weekStart));
    case 'End':
      return shiftDays(6 - weekdayOffset(date, weekStart));
    case 'PageUp':
    case 'PageDown': {
      const next = month + (key === 'PageUp' ? -1 : 1);
      const lastDay = localDate(year, next + 1, 0).getDate();
      return localDate(year, next, Math.min(day, lastDay));
    }
    default:
      return undefined;
  }
}

export function MonthCalendar({
  month,
  onMonthChange,
  selected,
  earliest,
  latest,
  onChoose,
}: {
  month: Date;
  onMonthChange: (month: Date) => void;
  selected?: Date;
  earliest: Date;
  latest: Date;
  onChoose: (date: Date) => void;
}) {
  const { t, i18n } = useTranslation();
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const locale = i18n.language ?? 'en';
  const weekStart = firstWeekday(locale);
  const start = 1 - weekdayOffset(localDate(year, monthIndex, 1), weekStart);
  const today = isoDay(new Date());
  const picked = selected && isoDay(selected);
  const heading = new Intl.DateTimeFormat(locale, {
    calendar: 'gregory',
    month: 'long',
    year: 'numeric',
  }).format(localDate(year, monthIndex, 15));
  const weekdayFormat = new Intl.DateTimeFormat(locale, { weekday: 'short' });
  const dateFormat = new Intl.DateTimeFormat(locale, { calendar: 'gregory', dateStyle: 'long' });
  const [activeDay, setActiveDay] = useState<string>();
  const tabStopRef = useRef<HTMLButtonElement>(null);
  const focusOnRender = useRef(false);
  const days = Array.from({ length: 42 }, (_, index) => {
    const date = localDate(year, monthIndex, start + index);
    return { date, isoDate: isoDay(date), disabled: date < earliest || date > latest };
  });
  const available = days.filter((day) => !day.disabled);
  const tabStop =
    [activeDay, picked, today].find((isoDate) =>
      available.some((day) => day.isoDate === isoDate)
    ) ?? (available.find(({ date }) => sameMonth(date, month)) ?? available[0])?.isoDate;

  useLayoutEffect(() => {
    if (!focusOnRender.current) return;
    focusOnRender.current = false;
    tabStopRef.current?.focus();
  }, [activeDay, month]);

  const pageMonth = (delta: number) => {
    const next = clampDay(localDate(year, monthIndex + delta, 15), earliest, latest);
    if (sameMonth(next, month)) return;
    setActiveDay(undefined);
    onMonthChange(next);
  };
  const moveDayFocus = (event: KeyboardEvent<HTMLButtonElement>, date: Date) => {
    if (
      event.defaultPrevented ||
      isComposingKey(event) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;
    const target = calendarKeyTarget(date, event.key, weekStart);
    if (!target) return;
    event.preventDefault();
    const next = clampDay(target, earliest, latest);
    if (next.getTime() === date.getTime()) return;
    focusOnRender.current = true;
    setActiveDay(isoDay(next));
    if (!sameMonth(next, month)) onMonthChange(next);
  };
  const dayNumber = new Intl.NumberFormat(locale);
  return (
    <div className={css.Calendar} role="group" aria-label={t('sharedUi.kit.calendar')}>
      <div className={css.CalendarHeader}>
        <KitButton
          size="sm"
          fill="None"
          className={css.MonthButton}
          aria-label={t('sharedUi.kit.previousMonth')}
          disabled={sameMonth(month, earliest)}
          onClick={() => pageMonth(-1)}
        >
          <Icon size="100" src={Icons.ChevronLeft} data-directional aria-hidden />
        </KitButton>
        <span aria-live="polite">{heading}</span>
        <KitButton
          size="sm"
          fill="None"
          className={css.MonthButton}
          aria-label={t('sharedUi.kit.nextMonth')}
          disabled={sameMonth(month, latest)}
          onClick={() => pageMonth(1)}
        >
          <Icon size="100" src={Icons.ChevronRight} data-directional aria-hidden />
        </KitButton>
      </div>
      <div className={css.Weekdays} aria-hidden>
        {days.slice(0, 7).map(({ date }, index) => (
          <span key={start + index}>{weekdayFormat.format(date)}</span>
        ))}
      </div>
      <div className={css.Days}>
        {days.map(({ date, isoDate, disabled }) => {
          const isToday = isoDate === today;
          const isTabStop = isoDate === tabStop;
          return (
            // eslint-disable-next-line mindroom/no-raw-button -- Calendar days keep fixed cells, single-date selection, disabled-day paint and roving focus.
            <button
              key={isoDate}
              ref={isTabStop ? tabStopRef : undefined}
              className={css.Day}
              type="button"
              tabIndex={isTabStop ? 0 : -1}
              aria-label={dateFormat.format(date)}
              aria-pressed={isoDate === picked}
              aria-current={isToday ? 'date' : undefined}
              title={isToday ? t('sharedUi.kit.today') : undefined}
              data-outside-month={!sameMonth(date, month) ? '' : undefined}
              disabled={disabled}
              onFocus={() => setActiveDay(isoDate)}
              onKeyDown={(event) => moveDayFocus(event, date)}
              onClick={() => onChoose(date)}
            >
              {dayNumber.format(date.getDate())}
            </button>
          );
        })}
      </div>
    </div>
  );
}
