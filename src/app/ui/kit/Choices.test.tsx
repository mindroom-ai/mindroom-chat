// @vitest-environment jsdom
import { act, render, screen } from '@testing-library/react';
import { createRef, useState } from 'react';
import { expect, it, vi } from 'vitest';
import '../__tests__/kitSetup';
import { Checkbox } from './Checkbox';
import { Switch } from './Switch';
import { KitButton } from './Button';

it('activates a labelled switch without submitting its form and respects both disabled states', () => {
  const ref = createRef<HTMLButtonElement>();
  const submit = vi.fn();
  const changed = vi.fn();
  function View({ disabled, softDisabled }: { disabled?: boolean; softDisabled?: boolean }) {
    const [checked, setChecked] = useState(false);
    return (
      <form onSubmit={submit}>
        <label htmlFor="publish">Publish</label>
        <Switch
          id="publish"
          ref={ref}
          checked={checked}
          disabled={disabled}
          aria-disabled={softDisabled}
          onChange={(next) => {
            changed(next);
            setChecked(next);
          }}
        />
      </form>
    );
  }
  const { rerender } = render(<View />);
  const control = screen.getByRole<HTMLButtonElement>('switch', { name: 'Publish' });
  expect(ref.current).toBe(control);
  control.focus();
  expect(document.activeElement).toBe(control);
  act(() => screen.getByText('Publish').click());
  expect(control.getAttribute('aria-checked')).toBe('true');
  rerender(<View disabled />);
  act(() => control.click());
  rerender(<View softDisabled />);
  act(() => control.click());
  expect(changed.mock.calls).toEqual([[true]]);
  expect(submit).not.toHaveBeenCalled();
});

it('keeps checkbox validation and values on the real form control', () => {
  const ref = createRef<HTMLInputElement>();
  const entries = vi.fn();
  render(
    <form
      onSubmit={(event) => {
        event.preventDefault();
        entries(new FormData(event.currentTarget).get('consent'));
      }}
    >
      <label htmlFor="consent">Allow</label>
      <Checkbox ref={ref} id="consent" name="consent" value="yes" required />
      <label htmlFor="managed">Managed</label>
      <Checkbox id="managed" disabled defaultChecked />
      <KitButton type="submit">Continue</KitButton>
    </form>
  );
  const control = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Allow' });
  const managed = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Managed' });
  const submit = screen.getByRole('button', { name: 'Continue' });
  expect(ref.current).toBe(control);
  act(() => submit.click());
  expect(entries).not.toHaveBeenCalled();
  act(() => screen.getByText('Allow').click());
  act(() => managed.click());
  expect(control.checked).toBe(true);
  expect(managed.checked).toBe(true);
  act(() => submit.click());
  expect(entries.mock.calls).toEqual([['yes']]);
});
