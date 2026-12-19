// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { Icon, Icons } from 'folds';
import { createRef } from 'react';
import { expect, it, vi } from 'vitest';
import '../__tests__/kitSetup';
import { KitButton } from './Button';
import { Button } from './Button.css';
import { Count, Inset, Quiet } from './Fields.css';
import { TextField } from './TextField';
import { TextAreaField } from './TextAreaField';
import { NativeSelect } from './NativeSelect';
import { PropertyList, PropertyRow, SectionLabel, SheetActions } from './PropertyList';

vi.unmock('../glass/GlassPrimitives');

it('associates a numeric zero label with its field', () => {
  render(<TextField label={0} />);
  expect(screen.getByRole('textbox', { name: '0' })).toBeTruthy();
});

it('defaults to an inset field and keeps the quiet appearance prop off the DOM', () => {
  const { container } = render(
    <>
      <TextField ariaLabel="Default" />
      <TextField ariaLabel="Inline" appearance="quiet" />
    </>
  );
  const inset = screen.getByRole('textbox', { name: 'Default' }).parentElement!;
  const quiet = screen.getByRole('textbox', { name: 'Inline' }).parentElement!;
  const insetClasses = expect.arrayContaining(Inset.split(' '));
  const quietClasses = expect.arrayContaining(Quiet.split(' '));
  expect([...inset.classList]).toEqual(insetClasses);
  expect([...inset.classList]).not.toEqual(quietClasses);
  expect([...quiet.classList]).toEqual(quietClasses);
  expect([...quiet.classList]).not.toEqual(insetClasses);
  expect(container.querySelector('[appearance]')).toBeNull();
});

it('retains an unlabelled field node, its draft and focus when validation feedback appears', () => {
  const { rerender } = render(<TextField ariaLabel="Title" />);
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Title' });
  input.focus();
  fireEvent.change(input, { target: { value: 'Trail map' } });

  rerender(<TextField ariaLabel="Title" error="This title is taken" />);

  expect(screen.getByRole('textbox', { name: 'Title' })).toBe(input);
  expect(input.value).toBe('Trail map');
  expect(document.activeElement).toBe(input);
  expect(input.getAttribute('aria-describedby')).toBe(screen.getByRole('alert').id);
});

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
  const hint = document.getElementById(input.getAttribute('aria-describedby')!);
  expect(hint?.textContent).toBe('Use a short title');
  fireEvent.click(screen.getByRole('button', { name: 'Clear title' }));
  expect(onClear).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(input);
});

it.each([
  { name: 'text', before: '@', after: '.net', suffix: '.net' },
  { name: 'fragment text', before: '@', after: <>.net</>, suffix: '.net' },
  { name: 'numbers', before: 2, after: 0, suffix: '0' },
])('isolates primitive slot content ($name)', ({ before, after, suffix }) => {
  render(<TextField label="Title" before={before} after={after} />);
  const input = screen.getByRole('textbox', { name: 'Title' });
  expect(input.previousElementSibling).toMatchObject({
    tagName: 'SPAN',
    dir: 'auto',
    textContent: String(before),
  });
  expect(input.nextElementSibling).toMatchObject({
    tagName: 'SPAN',
    dir: 'auto',
    textContent: suffix,
  });
});

it.each([
  { name: 'undefined', slot: undefined },
  { name: 'null', slot: null },
  { name: 'false', slot: false },
  { name: 'true', slot: true },
  { name: 'empty text', slot: '' },
  { name: 'empty fragment', slot: <></> },
  { name: 'empty array', slot: [] },
  { name: 'nested empty children', slot: [null, <>{[false, '']}</>, [undefined]] },
])('omits absent slots ($name) and a read-only clear button', ({ slot }) => {
  render(
    <TextField
      label="Title"
      before={slot}
      after={slot}
      readOnly
      clear={{ label: 'Clear title', onClear: vi.fn() }}
    />
  );
  const input = screen.getByRole('textbox', { name: 'Title' });
  expect(input.previousSibling).toBeNull();
  expect(input.nextSibling).toBeNull();
  expect(input.parentElement?.hasAttribute('data-ui-before')).toBe(false);
  expect(input.parentElement?.hasAttribute('data-ui-after')).toBe(false);
});

it.each([false, true])('keeps element slots direct and ordered with readOnly=%s', (readOnly) => {
  render(
    <TextField
      label="Title"
      before={<strong>Prefix</strong>}
      after={<em>Suffix</em>}
      readOnly={readOnly}
      clear={{ label: 'Clear title', onClear: vi.fn() }}
    />
  );
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Title' });
  const suffix = screen.getByText('Suffix');
  expect(input.readOnly).toBe(readOnly);
  expect(input.previousElementSibling).toBe(screen.getByText('Prefix'));
  expect(input.nextElementSibling).toBe(suffix);
  if (readOnly) {
    expect(suffix.nextElementSibling).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear title' })).toBeNull();
  } else {
    expect(suffix.nextElementSibling).toBe(screen.getByRole('button', { name: 'Clear title' }));
  }
});

it('keeps composite slots direct and ordered through fragments and arrays', () => {
  render(
    <TextField
      label="Search"
      before={
        <>
          <Icon src={Icons.Search} role="img" aria-label="Search icon" />
          <button type="button">Theme</button>
        </>
      }
      after={[null, ['.', <em key="suffix">net</em>]]}
    />
  );
  const input = screen.getByRole('textbox', { name: 'Search' });
  const punctuation = screen.getByText('.', { exact: true });
  expect(punctuation).toMatchObject({ tagName: 'SPAN', dir: 'auto' });
  expect([...input.parentElement!.children]).toEqual([
    screen.getByRole('img', { name: 'Search icon' }),
    screen.getByRole('button', { name: 'Theme' }),
    input,
    punctuation,
    screen.getByText('net', { exact: true }),
  ]);
});

it.each(['appears', 'disappears'])('preserves the suffix selection when clear %s', (transition) => {
  const showClear = transition === 'appears';
  const clear = { label: 'Clear distance', onClear: vi.fn() };
  const after = (
    <select aria-label="Unit" defaultValue="km">
      <option value="km">Kilometers</option>
      <option value="mi">Miles</option>
    </select>
  );
  const field = (clearVisible: boolean) => (
    <TextField label="Distance" after={after} clear={clearVisible ? clear : undefined} />
  );
  const { rerender } = render(field(!showClear));
  const unit = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Unit' });
  fireEvent.change(unit, { target: { value: 'mi' } });

  rerender(field(showClear));

  const currentUnit = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Unit' });
  expect(currentUnit.value).toBe('mi');
  expect(currentUnit).toBe(unit);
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

it('inherits RTL direction on the counter flex item while isolating the described count', () => {
  render(
    <form dir="rtl">
      <TextAreaField id="draft" ariaLabel="Draft" count={{ text: '2 / 10' }} />
    </form>
  );
  const count = screen.getByText('2 / 10');
  const item = count.closest(`.${Count}`);
  expect(item?.getAttribute('dir')).toBeNull();
  expect(item).toBe(count.parentElement);
  expect(count.tagName).toBe('BDI');
  expect(count.getAttribute('dir')).toBeNull();
  expect(count.id).toBe('draft-count');
  expect(screen.getByRole('textbox', { name: 'Draft' }).getAttribute('aria-describedby')).toBe(
    count.id
  );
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

it('applies KitButton tone defaults and lets callers override the fill', () => {
  render(
    <>
      <KitButton>Neutral</KitButton>
      <KitButton tone="primary">Primary</KitButton>
      <KitButton tone="critical">Critical</KitButton>
      <KitButton tone="primary" fill="Soft">
        Tinted
      </KitButton>
      <KitButton tone="critical" fill="None" size="sm">
        Ghost
      </KitButton>
    </>
  );
  const expectClasses = (name: string, variants: Parameters<typeof Button>[0]) => {
    const button = screen.getByRole('button', { name });
    expect([...button.classList].sort()).toEqual(Button(variants).split(' ').sort());
  };
  expectClasses('Neutral', { tone: 'neutral', fill: 'Soft', size: 'md' });
  expectClasses('Primary', { tone: 'primary', fill: 'Solid', size: 'md' });
  expectClasses('Critical', { tone: 'critical', fill: 'Soft', size: 'md' });
  expectClasses('Tinted', { tone: 'primary', fill: 'Soft', size: 'md' });
  expectClasses('Ghost', { tone: 'critical', fill: 'None', size: 'sm' });
});

it('renders KitButton slots in order and forwards native props and ref', () => {
  const ref = createRef<HTMLButtonElement>();
  render(
    <KitButton
      ref={ref}
      className="caller-class"
      before={<span aria-hidden>+</span>}
      after={<span aria-hidden>→</span>}
      disabled
    >
      Add
    </KitButton>
  );
  const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Add' });
  expect(ref.current).toBe(button);
  expect(button.classList.contains('caller-class')).toBe(true);
  expect(button.getAttribute('type')).toBe('button');
  expect(button.disabled).toBe(true);
  expect(button.textContent).toBe('+Add→');
});
