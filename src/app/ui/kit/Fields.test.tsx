// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import '../__tests__/kitSetup';
import { KitButton } from './Button';
import { TextField } from './TextField';
import { TextAreaField } from './TextAreaField';
import { NativeSelect } from './NativeSelect';
import { PropertyList, PropertyRow, SectionLabel, SheetActions } from './PropertyList';

vi.unmock('../glass/GlassPrimitives');

it('connects text labels, descriptions and clear action to the actual input', () => {
  const onClear = vi.fn();
  render(
    <TextField
      label="Title"
      defaultValue="Orchard"
      hint="Use a short title"
      clear={{ label: 'Clear title', onClear }}
    />
  );
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Title' });
  expect(input.value).toBe('Orchard');
  expect(input.getAttribute('aria-describedby')).toBe(screen.getByText('Use a short title').id);
  fireEvent.click(screen.getByRole('button', { name: 'Clear title' }));
  expect(onClear).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(input);
});

it('keeps the full textarea draft and describes rich errors and caller-owned counts', () => {
  render(
    <TextAreaField
      ariaLabel="Draft"
      rows={6}
      count={{ text: '12 / 10', overLimit: true }}
      error={
        <>
          Try a shorter draft. <strong>Limit: 10</strong>
        </>
      }
    />
  );
  const area = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Draft' });
  fireEvent.change(area, { target: { value: '123456789012' } });
  expect(area.value).toBe('123456789012');
  expect(area.rows).toBe(6);
  expect(area.getAttribute('aria-invalid')).toBe('true');
  expect(area.getAttribute('aria-describedby')?.split(' ')).toEqual([
    screen.getByRole('alert').id,
    screen.getByText('12 / 10').id,
  ]);
  expect(screen.getByRole('alert').querySelector('strong')?.textContent).toBe('Limit: 10');
});

it('leaves native selection and form submission semantics intact', () => {
  const change = vi.fn();
  const submit = vi.fn((event: React.FormEvent) => event.preventDefault());
  render(
    <form onSubmit={submit}>
      <SectionLabel>Timing</SectionLabel>
      <PropertyList>
        <PropertyRow label="Month">
          <NativeSelect
            ariaLabel="Month"
            defaultValue="1"
            onChange={(event) => change(event.currentTarget.value)}
          >
            <option value="1">January</option>
            <option value="2">February</option>
          </NativeSelect>
        </PropertyRow>
      </PropertyList>
      <SheetActions>
        <KitButton>Reset</KitButton>
        <KitButton type="submit">Apply</KitButton>
      </SheetActions>
    </form>
  );
  expect(screen.getByRole('heading', { name: 'Timing' })).toBeTruthy();
  expect(screen.getByRole('term').textContent).toBe('Month');
  fireEvent.change(screen.getByRole('combobox', { name: 'Month' }), { target: { value: '2' } });
  expect(change).toHaveBeenCalledWith('2');
  fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
  expect(submit).toHaveBeenCalledTimes(1);
});
