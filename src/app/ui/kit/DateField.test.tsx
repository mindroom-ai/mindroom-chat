// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { expect, it, vi } from 'vitest';
import '../__tests__/kitSetup';
import { DateField } from './DateField';

vi.unmock('../glass/GlassPrimitives');

it('preserves local datetime values and constraints and submits the named native field', () => {
  const onChange = vi.fn();
  render(
    <form aria-label="Snooze">
      <DateField
        ariaLabel="Wake at"
        mode="datetime"
        name="wakeAt"
        value="2030-05-04T09:30"
        min="2030-05-04T09:00"
        onChange={onChange}
      />
    </form>
  );
  const field = screen.getByLabelText<HTMLInputElement>('Wake at');
  expect(field.type).toBe('datetime-local');
  expect(field.min).toBe('2030-05-04T09:00');
  expect(
    new FormData(screen.getByRole<HTMLFormElement>('form', { name: 'Snooze' })).get('wakeAt')
  ).toBe('2030-05-04T09:30');
  fireEvent.change(field, { target: { value: '2030-05-04T10:00' } });
  expect(onChange).toHaveBeenCalledWith('2030-05-04T10:00');
});

it('adds an external validation message to the native field description without another alert', () => {
  render(
    <>
      <p id="range-error" role="alert">
        Choose an earlier date.
      </p>
      <DateField
        ariaLabel="Since"
        aria-invalid
        aria-describedby="range-error"
        hint="Use your local time."
        value="2030-05-04"
        onChange={vi.fn()}
      />
    </>
  );
  const field = screen.getByLabelText('Since');
  expect(field.getAttribute('aria-describedby')).toBe(`range-error ${field.id}-hint`);
  expect(field.getAttribute('aria-invalid')).toBe('true');
  expect(field.getAttribute('data-invalid')).toBe('');
  expect(screen.getAllByRole('alert')).toHaveLength(1);
});

it('discards changes on Escape, commits on Enter, and offers preset and Clear shortcuts', () => {
  const onChange = vi.fn();
  render(
    <DateField
      ariaLabel="Due"
      value="2030-05-04"
      onChange={onChange}
      variant="popover"
      clearable
      presets={[{ label: 'End of week', value: '2030-05-10' }]}
    />
  );
  const trigger = screen.getByRole('button', { name: 'Due' });
  const open = () => {
    fireEvent.click(trigger);
    return within(screen.getByRole('dialog', { name: 'Due' })).getByLabelText<HTMLInputElement>(
      'Due'
    );
  };
  const field = open();
  fireEvent.change(field, { target: { value: '2030-05-05' } });
  fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: 'Escape' });
  expect(field.isConnected).toBe(false);
  expect(onChange).not.toHaveBeenCalled();
  const next = open();
  expect(next.value).toBe('2030-05-04');
  fireEvent.change(next, { target: { value: '2030-05-06' } });
  fireEvent.keyDown(next, { key: 'Enter' });
  expect(onChange).toHaveBeenLastCalledWith('2030-05-06');
  expect(next.isConnected).toBe(false);
  open();
  fireEvent.click(screen.getByRole('button', { name: 'End of week' }));
  expect(onChange).toHaveBeenLastCalledWith('2030-05-10');
  open();
  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
  expect(onChange).toHaveBeenLastCalledWith('');
});

it('rejects presets that violate the native input constraints without closing the picker', () => {
  const onChange = vi.fn();
  render(
    <DateField
      ariaLabel="Due"
      value="2030-05-05"
      min="2030-05-05"
      onChange={onChange}
      variant="popover"
      presets={[
        { label: 'Too early', value: '2030-05-04' },
        { label: 'Malformed', value: 'not a date' },
      ]}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'Due' }));
  const popup = screen.getByRole('dialog', { name: 'Due' });
  const field = within(popup).getByLabelText<HTMLInputElement>('Due');
  fireEvent.click(within(popup).getByRole('button', { name: 'Malformed' }));
  expect(onChange).not.toHaveBeenCalled();
  expect(field.value).toBe('2030-05-05');
  fireEvent.click(within(popup).getByRole('button', { name: 'Too early' }));
  expect(onChange).not.toHaveBeenCalled();
  expect(screen.getByRole('dialog', { name: 'Due' })).toBe(popup);
  expect(field.validity.rangeUnderflow).toBe(true);
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: '2030-05-06' } });
  fireEvent.click(within(popup).getByRole('button', { name: 'Apply' }));
  expect(onChange).toHaveBeenCalledExactlyOnceWith('2030-05-06');
  expect(popup.isConnected).toBe(false);
});

it('selects and commits a calendar day immediately in date mode', () => {
  const onChange = vi.fn();
  render(<DateField ariaLabel="Due" value="2030-05-04" onChange={onChange} variant="popover" />);
  fireEvent.click(screen.getByRole('button', { name: 'Due' }));
  const calendar = within(screen.getByRole('group', { name: 'Calendar' }));
  expect(calendar.getByRole('button', { pressed: true }).getAttribute('aria-label')).toBe(
    'May 4, 2030'
  );
  fireEvent.click(calendar.getByRole('button', { name: 'May 15, 2030' }));
  expect(onChange).toHaveBeenCalledExactlyOnceWith('2030-05-15');
  expect(screen.queryByRole('dialog', { name: 'Due' })).toBeNull();
});

it('keeps the time and moves to the new month when choosing a datetime day', () => {
  const onChange = vi.fn();
  render(
    <DateField
      ariaLabel="Meet at"
      mode="datetime"
      value="2030-05-04T10:30"
      onChange={onChange}
      variant="popover"
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'Meet at' }));
  const popup = within(screen.getByRole('dialog', { name: 'Meet at' }));
  fireEvent.click(popup.getByRole('button', { name: 'June 1, 2030' }));
  expect(popup.getByText('June 2030')).toBeTruthy();
  expect(popup.getByRole('button', { name: 'June 1, 2030', pressed: true })).toBeTruthy();
  expect(popup.getByLabelText<HTMLInputElement>('Meet at').value).toBe('2030-06-01T10:30');
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(popup.getByRole('button', { name: 'Apply' }));
  expect(onChange).toHaveBeenCalledExactlyOnceWith('2030-06-01T10:30');
});

it('pages previous and next months without changing the draft or grid height', () => {
  const onChange = vi.fn();
  render(<DateField ariaLabel="Due" value="2030-01-31" onChange={onChange} variant="popover" />);
  fireEvent.click(screen.getByRole('button', { name: 'Due' }));
  const popup = within(screen.getByRole('dialog', { name: 'Due' }));
  const calendar = within(popup.getByRole('group', { name: 'Calendar' }));
  expect(calendar.getAllByRole('button', { pressed: false })).toHaveLength(41);
  fireEvent.click(calendar.getByRole('button', { name: 'Previous month' }));
  expect(calendar.getByText('December 2029')).toBeTruthy();
  fireEvent.click(calendar.getByRole('button', { name: 'Next month' }));
  fireEvent.click(calendar.getByRole('button', { name: 'Next month' }));
  expect(calendar.getByText('February 2030')).toBeTruthy();
  expect(calendar.getAllByRole('button', { pressed: false })).toHaveLength(41);
  expect(popup.getByLabelText<HTMLInputElement>('Due').value).toBe('2030-01-31');
  expect(onChange).not.toHaveBeenCalled();
});

it('disables calendar days outside the inclusive min and max dates', () => {
  const onChange = vi.fn();
  render(
    <DateField
      ariaLabel="Due"
      value="2030-05-10"
      min="2030-05-09"
      max="2030-05-11"
      onChange={onChange}
      variant="popover"
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'Due' }));
  const calendar = within(screen.getByRole('group', { name: 'Calendar' }));
  const day = (date: number) =>
    calendar.getByRole<HTMLButtonElement>('button', { name: `May ${date}, 2030` });
  expect(day(8).disabled).toBe(true);
  expect(day(9).disabled).toBe(false);
  expect(day(11).disabled).toBe(false);
  expect(day(12).disabled).toBe(true);
  fireEvent.click(day(8));
  fireEvent.click(day(12));
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(day(11));
  expect(onChange).toHaveBeenCalledExactlyOnceWith('2030-05-11');
});

it.each([
  { code: 'de', day: 29, fallback: false },
  { code: 'en-US', day: 28, fallback: false },
  { code: 'ja', day: 28, fallback: true },
  { code: 'ar', day: 27, fallback: true },
])(
  'starts the weekdays and the grid on the first weekday of $code (fallback: $fallback)',
  async ({ code, day, fallback }) => {
    const language = i18next.cloneInstance();
    await language.changeLanguage(code);
    const prototype = Intl.Locale.prototype;
    const weekInfoKeys = fallback ? ['getWeekInfo', 'weekInfo'] : [];
    const descriptors = weekInfoKeys.map(
      (key) => [key, Object.getOwnPropertyDescriptor(prototype, key)] as const
    );
    try {
      for (const key of weekInfoKeys) {
        expect(Reflect.deleteProperty(prototype, key)).toBe(true);
        expect(key in prototype).toBe(false);
      }
      render(
        <I18nextProvider i18n={language}>
          <DateField ariaLabel="Due" value="2030-05-15" onChange={vi.fn()} variant="popover" />
        </I18nextProvider>
      );
      fireEvent.click(screen.getByRole('button', { name: 'Due' }));
      const calendar = within(screen.getByRole('group'));
      const firstDate = new Date(2030, 3, day, 12);
      const weekday = new Intl.DateTimeFormat(code, { weekday: 'short' }).format(firstDate);
      expect(calendar.getByText(weekday).previousElementSibling).toBeNull();
      const firstCell = calendar.getAllByRole('button', { pressed: false })[0];
      expect(firstCell?.getAttribute('aria-label')).toBe(
        new Intl.DateTimeFormat(code, { calendar: 'gregory', dateStyle: 'long' }).format(firstDate)
      );
    } finally {
      for (const [key, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(prototype, key, descriptor);
      }
    }
  }
);

it('keeps one day in the Tab order and moves focus across days, weeks and months', () => {
  const onChange = vi.fn();
  render(<DateField ariaLabel="Due" value="2030-01-31" onChange={onChange} variant="popover" />);
  fireEvent.click(screen.getByRole('button', { name: 'Due' }));
  const calendar = screen.getByRole('group', { name: 'Calendar' });
  const findDay = (name: string) =>
    within(calendar).getByRole<HTMLButtonElement>('button', { name });
  const selected = findDay('January 31, 2030');
  const tabStops = () => [...calendar.querySelectorAll('button[aria-pressed][tabindex="0"]')];
  expect(tabStops()).toEqual([selected]);
  act(() => selected.focus());
  const navigation = [
    ['ArrowRight', 'February 1, 2030', 'February 2030'],
    ['ArrowDown', 'February 8, 2030', 'February 2030'],
    ['ArrowLeft', 'February 7, 2030', 'February 2030'],
    ['Home', 'February 3, 2030', 'February 2030'],
    ['End', 'February 9, 2030', 'February 2030'],
    ['ArrowUp', 'February 2, 2030', 'February 2030'],
    ['PageUp', 'January 2, 2030', 'January 2030'],
    ['PageDown', 'February 2, 2030', 'February 2030'],
  ] as const;
  let focused = selected;
  for (const [key, date, month] of navigation) {
    expect(fireEvent.keyDown(focused, { key })).toBe(false);
    focused = findDay(date);
    expect(document.activeElement).toBe(focused);
    expect(tabStops()).toEqual([focused]);
    expect(within(calendar).getByText(month)).toBeTruthy();
  }
  expect(onChange).not.toHaveBeenCalled();
});

it('does not offer Clear or commit an empty draft when a date is required', () => {
  const onChange = vi.fn();
  render(
    <DateField
      ariaLabel="Due"
      value="2030-05-04"
      onChange={onChange}
      variant="popover"
      required
      clearable
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'Due' }));
  const popup = screen.getByRole('dialog', { name: 'Due' });
  expect(within(popup).queryByRole('button', { name: 'Clear' })).toBeNull();
  const field = within(popup).getByLabelText<HTMLInputElement>('Due');
  fireEvent.change(field, { target: { value: '' } });
  fireEvent.click(within(popup).getByRole('button', { name: 'Apply' }));
  expect(field.validity.valueMissing).toBe(true);
  expect(onChange).not.toHaveBeenCalled();
  expect(popup.isConnected).toBe(true);
});

it('keeps label and feedback on the trigger without duplicating them inside the popup', () => {
  render(
    <DateField
      ariaLabel="Due"
      id="due-date"
      label="Due date"
      hint="Choose a future date."
      error="This date has passed."
      value="2030-05-04"
      displayValue="May 4"
      variant="popover"
      onChange={vi.fn()}
    />
  );
  const trigger = screen.getByRole('button', {
    name: 'Due',
    description: 'May 4 Choose a future date. This date has passed.',
  });
  expect(screen.getByLabelText('Due date')).toBe(trigger);
  expect(trigger.getAttribute('aria-invalid')).toBe('true');
  expect(screen.getByRole('alert').textContent).toBe('This date has passed.');
  fireEvent.click(trigger);
  const popup = within(screen.getByRole('dialog', { name: 'Due' }));
  expect(popup.getByLabelText('Due').getAttribute('aria-invalid')).toBeNull();
  expect(popup.queryByText('Choose a future date.')).toBeNull();
  expect(popup.queryByRole('alert')).toBeNull();
});

it('keeps an external label associated with the popover trigger as errors change', () => {
  const picker = (error?: string) => (
    <>
      <label htmlFor="due">Due date</label>
      <DateField
        id="due"
        ariaLabel="Due"
        value="2030-05-04"
        variant="popover"
        onChange={vi.fn()}
        error={error}
      />
    </>
  );
  const view = render(picker());
  const label = screen.getByText<HTMLLabelElement>('Due date');
  const trigger = screen.getByRole('button', { name: 'Due' });
  expect(label.control).toBe(trigger);
  fireEvent.click(label);
  const popup = within(screen.getByRole('dialog', { name: 'Due' }));
  const input = popup.getByLabelText('Due');
  for (const error of ['Choose a different date.', undefined]) {
    view.rerender(picker(error));
    expect(label.control).toBe(trigger);
    expect(input.id).not.toBe('due');
  }
});

it('preserves the open popover, draft, and input focus when error feedback changes', () => {
  const onChange = vi.fn();
  const picker = (error?: string) => (
    <DateField
      ariaLabel="Due"
      value="2030-05-04"
      variant="popover"
      onChange={onChange}
      error={error}
    />
  );
  const view = render(picker());
  const trigger = screen.getByRole('button', { name: 'Due' });
  fireEvent.click(trigger);
  const popup = screen.getByRole('dialog', { name: 'Due' });
  const input = within(popup).getByLabelText<HTMLInputElement>('Due');
  act(() => input.focus());
  fireEvent.change(input, { target: { value: '2030-05-19' } });

  for (const error of ['Choose a different date.', undefined]) {
    view.rerender(picker(error));
    expect(screen.getByRole('button', { name: 'Due' })).toBe(trigger);
    expect(trigger.getAttribute('aria-invalid')).toBe(error ? 'true' : null);
    expect(screen.getByRole('dialog', { name: 'Due' })).toBe(popup);
    expect(within(popup).getByLabelText('Due')).toBe(input);
    expect(input.value).toBe('2030-05-19');
    expect(document.activeElement).toBe(input);
  }
  expect(onChange).not.toHaveBeenCalled();
});

it.each([
  {
    value: '2030-01-01',
    start: 'May 2030',
    edge: 'Previous month',
    move: 'Next month',
    end: 'June 2030',
    day: 'May 9, 2030',
  },
  {
    value: '2030-12-01',
    start: 'June 2030',
    edge: 'Next month',
    move: 'Previous month',
    end: 'May 2030',
    day: 'June 5, 2030',
  },
])(
  'opens within the range for $value and stops paging at either bound',
  ({ value, start, edge, move, end, day }) => {
    render(
      <DateField
        ariaLabel="Due"
        value={value}
        min="2030-05-09"
        max="2030-06-05"
        variant="popover"
        onChange={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Due' }));
    const calendar = within(screen.getByRole('group', { name: 'Calendar' }));
    const boundary = calendar.getByRole<HTMLButtonElement>('button', { name: edge });
    const page = calendar.getByRole<HTMLButtonElement>('button', { name: move });
    expect(calendar.getByText(start)).toBeTruthy();
    expect(calendar.getByRole<HTMLButtonElement>('button', { name: day }).disabled).toBe(false);
    expect(boundary.disabled).toBe(true);
    boundary.click();
    expect(calendar.getByText(start)).toBeTruthy();
    fireEvent.click(page);
    expect(calendar.getByText(end)).toBeTruthy();
    expect(page.disabled).toBe(true);
  }
);

it('ignores inverted calendar bounds when choosing the initial month', () => {
  render(
    <DateField
      ariaLabel="Due"
      value="2030-05-15"
      min="2030-06-01"
      max="2030-04-30"
      variant="popover"
      onChange={vi.fn()}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'Due' }));
  const calendar = within(screen.getByRole('group', { name: 'Calendar' }));
  expect(calendar.getByText('May 2030')).toBeTruthy();
  expect(calendar.getByRole<HTMLButtonElement>('button', { name: 'May 15, 2030' }).disabled).toBe(
    false
  );
});

it('uses the app locale for the trigger date and time unless the text is overridden', async () => {
  const language = i18next.cloneInstance();
  await language.changeLanguage('de');
  const renderDate = (mode: 'date' | 'datetime', value: string, displayValue?: string) => (
    <I18nextProvider i18n={language}>
      <DateField
        ariaLabel="Due"
        variant="popover"
        mode={mode}
        value={value}
        displayValue={displayValue}
        onChange={vi.fn()}
      />
    </I18nextProvider>
  );
  const date = new Date(2030, 4, 4, 19, 20);
  const localDate = new Intl.DateTimeFormat('de', { dateStyle: 'medium' }).format(date);
  const localDateTime = new Intl.DateTimeFormat('de', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
  const view = render(renderDate('date', '2030-05-04'));
  expect(screen.getByRole('button', { name: 'Due', description: localDate })).toBeTruthy();
  view.rerender(renderDate('datetime', '2030-05-04T19:20'));
  expect(screen.getByRole('button', { name: 'Due', description: localDateTime })).toBeTruthy();
  view.rerender(renderDate('date', '2030-05-04', 'Custom date'));
  expect(screen.getByRole('button', { name: 'Due', description: 'Custom date' })).toBeTruthy();
  view.rerender(renderDate('date', 'invalid date'));
  expect(screen.getByRole('button', { name: 'Due', description: 'invalid date' })).toBeTruthy();
});

it('preserves a datetime wall time that falls in a daylight-saving gap', () => {
  render(
    <DateField
      ariaLabel="Due"
      mode="datetime"
      value="2030-03-10T02:30"
      variant="popover"
      onChange={vi.fn()}
    />
  );
  const description = new Intl.DateTimeFormat('en', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(2030, 2, 10, 2, 30)));
  expect(screen.getByRole('button', { name: 'Due', description })).toBeTruthy();
});

it.each([
  ['date', '2030-06-12', 'Jun 12, 2030', '2030-06-13', 'Jun 13, 2030'],
  [
    'datetime',
    '2030-06-12T10:30',
    'Jun 12, 2030, 10:30 AM',
    '2030-06-13T11:15',
    'Jun 13, 2030, 11:15 AM',
  ],
] as const)(
  'mirrors the localized %s draft without replacing the native input',
  (mode, value, display, next, nextDisplay) => {
    const onChange = vi.fn();
    render(
      <DateField ariaLabel="Due" mode={mode} value={value} onChange={onChange} variant="popover" />
    );
    const trigger = screen.getByRole('button', { name: 'Due' });
    expect(within(trigger).getByText(display)).toBeTruthy();
    fireEvent.click(trigger);
    const popup = within(screen.getByRole('dialog', { name: 'Due' }));
    const field = popup.getByLabelText<HTMLInputElement>('Due');
    expect(field.type).toBe(mode === 'date' ? 'date' : 'datetime-local');
    expect(field.value).toBe(value);
    expect(popup.getByText(display).getAttribute('aria-hidden')).toBe('true');
    fireEvent.change(field, { target: { value: next } });
    expect(popup.getByText(nextDisplay)).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: '' } });
    expect(popup.queryByText(nextDisplay)).toBeNull();
    expect(field.value).toBe('');
  }
);
