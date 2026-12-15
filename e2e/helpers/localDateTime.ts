import type { Page } from '@playwright/test';

/** The calendar label and instant for a local wall time in the browser's time zone. */
export const localDateTimeOnPage = (
  page: Page,
  daysAhead: number,
  hours: number,
  minutes: number
) =>
  page.evaluate(
    ({ days, hour, minute }) => {
      const date = new Date();
      date.setDate(date.getDate() + days);
      date.setHours(hour, minute, 0, 0);
      return {
        label: new Intl.DateTimeFormat('en', { dateStyle: 'long' }).format(date),
        iso: date.toISOString(),
      };
    },
    { days: daysAhead, hour: hours, minute: minutes }
  );
