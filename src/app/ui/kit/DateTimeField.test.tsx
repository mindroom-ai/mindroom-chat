// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import '../__tests__/kitSetup';
import { DateTimeField } from './DateTimeField';

const openField = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Meet at' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Meet at' }));
  return { ...dialog, time: dialog.getByRole<HTMLInputElement>('textbox', { name: 'Time' }) };
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it('keeps a partial time while changing days, and commits a full local minute only on Apply or Enter', () => {
  const onChange = vi.fn();
  const submit = vi.fn();
  render(
    <form onSubmit={submit}>
      <DateTimeField ariaLabel="Meet at" value="2030-05-04T10:30" onChange={onChange} />
    </form>
  );
  const draft = openField();
  fireEvent.change(draft.time, { target: { value: '18' } });
  fireEvent.click(draft.getByRole('button', { name: 'May 7, 2030' }));
  expect(draft.time.value).toBe('18');
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(draft.getByRole('button', { name: 'Apply' }));
  expect(draft.getByRole('alert').textContent).toMatch(/HH:mm/);
  expect(draft.time.getAttribute('aria-invalid')).toBe('true');
  fireEvent.change(draft.time, { target: { value: '1845' } });
  fireEvent.keyDown(draft.time, { key: 'Enter', isComposing: true });
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.keyDown(draft.time, { key: 'Enter' });
  expect(onChange).toHaveBeenCalledExactlyOnceWith('2030-05-07T18:45');
  expect(submit).not.toHaveBeenCalled();
});

it('rejects a time skipped by the local spring transition', () => {
  vi.stubEnv('TZ', 'America/New_York');
  const onChange = vi.fn();
  render(<DateTimeField ariaLabel="Meet at" value="2026-03-08T01:30" onChange={onChange} />);
  const draft = openField();
  fireEvent.change(draft.time, { target: { value: '02:30' } });
  fireEvent.click(draft.getByRole('button', { name: 'Apply' }));
  expect(draft.getByRole('alert').textContent).toMatch(/does not exist/);
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.change(draft.time, { target: { value: '03:30' } });
  fireEvent.click(draft.getByRole('button', { name: 'Apply' }));
  expect(onChange).toHaveBeenCalledExactlyOnceWith('2026-03-08T03:30');
});

it.each(['০৮১৫', '٠٨١٥', '𝟎𝟖𝟏𝟓'])(
  'accepts keyboard digits %s even when the app is in English',
  (typed) => {
    const onChange = vi.fn();
    render(<DateTimeField ariaLabel="Meet at" value="2030-05-04T10:30" onChange={onChange} />);
    const draft = openField();
    fireEvent.change(draft.time, { target: { value: typed } });
    expect(draft.time.value).toBe(typed);
    fireEvent.keyDown(draft.time, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledExactlyOnceWith('2030-05-04T08:15');
  }
);

it('does not treat non-decimal number symbols as time digits', () => {
  const onChange = vi.fn();
  render(<DateTimeField ariaLabel="Meet at" value="2030-05-04T10:30" onChange={onChange} />);
  const draft = openField();
  fireEvent.change(draft.time, { target: { value: '⓪⑧①⑤' } });
  fireEvent.keyDown(draft.time, { key: 'Enter' });
  expect(draft.time.getAttribute('aria-invalid')).toBe('true');
  expect(onChange).not.toHaveBeenCalled();
});

it('opens an empty field one local hour ahead across midnight without committing', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2030, 4, 4, 23, 30));
  const onChange = vi.fn();
  render(<DateTimeField ariaLabel="Meet at" value="" onChange={onChange} />);
  const trigger = screen.getByRole('button', { name: 'Meet at' });
  expect(trigger.textContent).toBe('Choose a date and time');
  const draft = openField();
  expect(draft.getByRole('button', { name: 'May 5, 2030', pressed: true })).toBeTruthy();
  expect(draft.time.value).toBe('00:30');
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(draft.getByRole('button', { name: 'Cancel' }));
  expect(trigger.textContent).toBe('Choose a date and time');
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.keyDown(openField().time, { key: 'Enter' });
  expect(onChange).toHaveBeenCalledExactlyOnceWith('2030-05-05T00:30');
});

it.each(['9:05', '905'])('accepts a single-digit hour in %s', (typed) => {
  const onChange = vi.fn();
  render(<DateTimeField ariaLabel="Meet at" value="2030-05-04T10:30" onChange={onChange} />);
  const { time } = openField();
  fireEvent.change(time, { target: { value: typed } });
  fireEvent.keyDown(time, { key: 'Enter' });
  expect(onChange).toHaveBeenCalledExactlyOnceWith('2030-05-04T09:05');
});

it.each(['9:5', '960', '24:05'])('rejects invalid time %s', (typed) => {
  const onChange = vi.fn();
  render(<DateTimeField ariaLabel="Meet at" value="2030-05-04T10:30" onChange={onChange} />);
  const { time } = openField();
  fireEvent.change(time, { target: { value: typed } });
  fireEvent.keyDown(time, { key: 'Enter' });
  expect(time.getAttribute('aria-invalid')).toBe('true');
  expect(onChange).not.toHaveBeenCalled();
});
