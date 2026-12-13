// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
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
