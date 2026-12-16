// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { FocusTrap } from 'focus-trap-react';
import type { ComponentProps } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { ShortcutHelpDialog } from './ShortcutHelpDialog';

vi.mock('focus-trap-react', async (original) => {
  const { FocusTrap: RealTrap } = await original<{ FocusTrap: typeof FocusTrap }>();
  return {
    FocusTrap: ({ focusTrapOptions, ...props }: ComponentProps<typeof FocusTrap>) => (
      <RealTrap
        {...props}
        focusTrapOptions={{ ...focusTrapOptions, tabbableOptions: { displayCheck: 'none' } }}
      />
    ),
  };
});

afterEach(cleanup);

it('filters by action and group, clears the filter, and returns focus on dismissal', async () => {
  const onClose = vi.fn();
  render(<button type="button">Shortcuts</button>);
  const opener = screen.getByRole('button', { name: 'Shortcuts' });
  opener.focus();
  render(<ShortcutHelpDialog onClose={onClose} />);
  const help = within(screen.getByRole('dialog', { name: 'Keyboard shortcuts' }));
  const search = help.getByRole<HTMLInputElement>('searchbox', { name: 'Search shortcuts' });
  expect(document.activeElement).toBe(search);
  const viewport = document.getElementById(search.getAttribute('aria-controls') ?? '')!;
  viewport.scrollTop = 400;

  fireEvent.change(search, { target: { value: '  fInD nExT  ' } });
  expect(viewport.scrollTop).toBe(0);
  expect(help.getByText('Find next')).toBeTruthy();
  expect(help.queryByText('Find previous')).toBeNull();
  expect(help.getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual([
    'General',
  ]);

  fireEvent.change(search, { target: { value: 'Rooms and threads' } });
  expect(help.getByText('Next room')).toBeTruthy();
  expect(help.getByText('Next unread room')).toBeTruthy();
  expect(help.queryByText('Find next')).toBeNull();

  fireEvent.change(search, { target: { value: 'not a shortcut' } });
  expect(help.getByText('No results')).toBeTruthy();
  expect(help.queryAllByRole('heading', { level: 3 })).toHaveLength(0);
  const clear = help.getByRole('button', { name: 'Clear search' });
  clear.focus();
  fireEvent.click(clear);
  expect(document.activeElement).toBe(search);
  expect(search.value).toBe('');
  expect(help.getAllByRole('heading', { level: 3 })).toHaveLength(4);

  fireEvent.keyDown(search, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledOnce();
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

it('does not focus the search on phones', () => {
  render(
    <ScreenSizeProvider value={ScreenSize.Mobile}>
      <ShortcutHelpDialog onClose={vi.fn()} />
    </ScreenSizeProvider>
  );
  const search = screen.getByRole('searchbox');
  expect(document.activeElement).not.toBe(search);
});
