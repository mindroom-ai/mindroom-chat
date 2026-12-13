// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '../__tests__/kitSetup';
import { DateField } from './DateField';

vi.unmock('../glass/GlassPrimitives');

it('preserves local datetime values and constraints on the native field', () => {
  const onChange = vi.fn();
  render(
    <DateField
      ariaLabel="Wake at"
      mode="datetime"
      value="2030-05-04T09:30"
      min="2030-05-04T09:00"
      onChange={onChange}
    />
  );
  const field = screen.getByLabelText<HTMLInputElement>('Wake at');
  expect(field.type).toBe('datetime-local');
  expect(field.min).toBe('2030-05-04T09:00');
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
