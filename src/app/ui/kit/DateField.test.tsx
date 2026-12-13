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
