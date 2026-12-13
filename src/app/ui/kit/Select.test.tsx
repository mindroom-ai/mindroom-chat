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
  fireEvent.keyDown(search, { key: 'ArrowDown' });
  expect(document.activeElement).toBe(ready);
  fireEvent.click(ready);
  expect(onChange).toHaveBeenCalledWith('ready');
  expect(screen.queryByRole('menu')).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(trigger));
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
