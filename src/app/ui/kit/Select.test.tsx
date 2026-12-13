// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { expect, it, vi } from 'vitest';
import '../__tests__/kitSetup';
import { Select } from './Select';

vi.unmock('../glass/GlassPrimitives');

it('filters across label and detail, skips disabled options and chooses a row', async () => {
  const onChange = vi.fn();
  render(
    <Select
      ariaLabel="Stage"
      value="planned"
      searchable
      onChange={onChange}
      options={[
        { value: 'planned', label: 'Planned' },
        { value: 'blocked', label: 'Blocked', detail: 'Awaiting sign-off', disabled: true },
        { value: 'ready', label: 'Ready', detail: 'Awaiting handoff', badge: 'New' },
      ]}
    />
  );
  const trigger = screen.getByRole('button', { name: 'Stage' });
  trigger.focus();
  fireEvent.click(trigger);
  expect(screen.getByRole('menuitemradio', { checked: true }).textContent).toBe('Planned');
  const search = screen.getByRole('searchbox');
  fireEvent.change(search, { target: { value: 'awaiting' } });
  expect(screen.queryByRole('menuitemradio', { name: 'Planned' })).toBeNull();
  const ready = screen.getByRole('menuitemradio', { name: /Ready/ });
  fireEvent.keyDown(search, { key: 'ArrowDown', keyCode: 229 });
  expect(document.activeElement).not.toBe(ready);
  fireEvent.keyDown(search, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(ready);
  fireEvent.click(ready);
  expect(onChange).toHaveBeenCalledWith('ready');
  expect(screen.queryByRole('menu')).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it('shows all options when search is disabled while the menu is open', () => {
  const props = {
    ariaLabel: 'Stage',
    onChange: vi.fn(),
    options: [
      { value: 'planned', label: 'Planned' },
      { value: 'ready', label: 'Ready' },
    ],
  };
  const { rerender } = render(<Select {...props} searchable />);
  fireEvent.click(screen.getByRole('button', { name: 'Stage' }));
  const menu = screen.getByRole('menu', { name: 'Stage' });
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ready' } });
  expect(screen.getByRole('menuitemradio', { name: 'Ready' })).toBeTruthy();
  expect(screen.queryByRole('menuitemradio', { name: 'Planned' })).toBeNull();

  rerender(<Select {...props} searchable={false} />);
  expect(screen.getByRole('menu', { name: 'Stage' })).toBe(menu);
  expect(screen.queryByRole('searchbox')).toBeNull();
  expect(screen.getAllByRole('menuitemradio').map((option) => option.textContent)).toEqual([
    'Planned',
    'Ready',
  ]);
});

it('keeps focus in an empty menu and leaves a composing Escape alone', () => {
  render(<Select ariaLabel="Stage" options={[]} onChange={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Stage' }));
  const menu = screen.getByRole('menu');
  expect(screen.getByRole('status').textContent).toBe('No options');
  expect(document.activeElement).toBe(menu);
  fireEvent.keyDown(menu, { key: 'Tab' });
  expect(document.activeElement).toBe(menu);
  fireEvent.keyDown(menu, { key: 'Escape', isComposing: true });
  expect(menu.isConnected).toBe(true);
  fireEvent.keyDown(menu, { key: 'Escape' });
  expect(menu.isConnected).toBe(false);
});

it('lets callers clear the current selection independently of choosing a row', () => {
  const onClear = vi.fn();
  const onChange = vi.fn();
  render(
    <Select
      ariaLabel="Stage"
      options={[{ value: 'ready', label: 'Ready' }]}
      value="ready"
      clearable
      onClear={onClear}
      onChange={onChange}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'Stage' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Clear' }));
  expect(onClear).toHaveBeenCalledTimes(1);
  expect(onChange).not.toHaveBeenCalled();
  expect(screen.queryByRole('menu')).toBeNull();
});

it('folds Turkish dotless I using the app language', async () => {
  const language = i18next.cloneInstance();
  await language.changeLanguage('tr');
  render(
    <I18nextProvider i18n={language}>
      <Select
        ariaLabel="Lighting"
        searchable
        onChange={vi.fn()}
        options={[
          { value: 'light', label: 'IŞIK' },
          { value: 'lamp', label: 'Lamba', detail: 'ışık' },
          { value: 'sun', label: 'Güneş' },
        ]}
      />
    </I18nextProvider>
  );
  fireEvent.click(screen.getByRole('button', { name: 'Lighting' }));
  const search = screen.getByRole('searchbox');
  for (const value of ['ışık', 'IŞIK']) {
    fireEvent.change(search, { target: { value } });
    expect(screen.getByRole('menuitemradio', { name: 'IŞIK' })).toBeTruthy();
    expect(screen.getByRole('menuitemradio', { name: /Lamba/ })).toBeTruthy();
    expect(screen.queryByRole('menuitemradio', { name: 'Güneş' })).toBeNull();
  }
});

it.each([
  { key: 'ArrowDown', name: 'First', value: 'first' },
  { key: 'ArrowUp', name: 'Last', value: 'last' },
])('opens on $key and focuses the $name enabled option for Enter', async ({ key, name, value }) => {
  const onChange = vi.fn();
  render(
    <Select
      ariaLabel="Stage"
      value="first"
      clearable
      searchable
      onChange={onChange}
      options={[
        { value: 'start', label: 'Unavailable start', disabled: true },
        { value: 'first', label: 'First' },
        { value: 'last', label: 'Last' },
        { value: 'end', label: 'Unavailable end', disabled: true },
      ]}
    />,
    { reactStrictMode: true }
  );
  const trigger = screen.getByRole('button', { name: 'Stage' });
  trigger.focus();
  for (const modifier of [
    { altKey: true },
    { ctrlKey: true },
    { metaKey: true },
    { isComposing: true },
    { keyCode: 229 },
  ]) {
    expect(fireEvent.keyDown(trigger, { key, ...modifier })).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
  }
  expect(fireEvent.keyDown(trigger, { key })).toBe(false);
  const option = screen.getByRole('menuitemradio', { name });
  expect(document.activeElement).toBe(option);
  // jsdom does not synthesize a button click for Enter. Send it unless the key was consumed.
  if (fireEvent.keyDown(option, { key: 'Enter' })) fireEvent.click(option, { detail: 0 });
  expect(onChange).toHaveBeenCalledExactlyOnceWith(value);
  expect(screen.queryByRole('menu')).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(trigger));
});

it('opens and cycles enabled options by their first character using the app language', async () => {
  const language = i18next.cloneInstance();
  await language.changeLanguage('tr');
  const onChange = vi.fn();
  render(
    <I18nextProvider i18n={language}>
      <Select
        ariaLabel="Lighting"
        onChange={onChange}
        options={[
          { value: 'unavailable', label: 'IŞIK', disabled: true },
          { value: 'pearl', label: 'İnci' },
          { value: 'linden', label: 'Ihlamur' },
          { value: 'ray', label: 'Işın' },
          { value: 'two', label: '2 lights' },
        ]}
      />
    </I18nextProvider>,
    { reactStrictMode: true }
  );
  const trigger = screen.getByRole('button', { name: 'Lighting' });
  trigger.focus();
  for (const event of [
    { key: 'ı', ctrlKey: true },
    { key: 'ı', isComposing: true },
    { key: ' ' },
  ]) {
    expect(fireEvent.keyDown(trigger, event)).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
  }
  expect(fireEvent.keyDown(trigger, { key: 'ı' })).toBe(false);
  const first = screen.getByRole('menuitemradio', { name: 'Ihlamur' });
  const second = screen.getByRole('menuitemradio', { name: 'Işın' });
  expect(document.activeElement).toBe(first);
  expect(fireEvent.keyDown(first, { key: 'ı' })).toBe(false);
  expect(document.activeElement).toBe(second);
  expect(fireEvent.keyDown(second, { key: 'I', shiftKey: true })).toBe(false);
  expect(document.activeElement).toBe(first);
  expect(fireEvent.keyDown(first, { key: '2' })).toBe(false);
  expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: '2 lights' }));
  expect(onChange).not.toHaveBeenCalled();
});

it('displays and clears a value missing from its options', () => {
  const onChange = vi.fn();
  render(
    <Select
      ariaLabel="Owner"
      options={[{ value: 'sam', label: 'Sam' }]}
      value="removed-user"
      placeholder="Choose an owner"
      clearable
      onChange={onChange}
    />
  );
  const trigger = screen.getByRole('button', { name: 'Owner', description: 'removed-user' });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Clear' }));
  expect(onChange).toHaveBeenCalledExactlyOnceWith('');
  expect(screen.queryByRole('menu')).toBeNull();
});
