// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { FocusTrap } from 'focus-trap-react';
import type { ComponentProps } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { ViewportBounds } from '../../ui/ModalLayer.css';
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('focuses and filters on narrow desktops, then restores focus on dismissal', async () => {
  const onClose = vi.fn();
  render(<button type="button">Shortcuts</button>);
  const opener = screen.getByRole('button', { name: 'Shortcuts' });
  opener.focus();
  render(
    <ScreenSizeProvider value={ScreenSize.Mobile}>
      <ShortcutHelpDialog onClose={onClose} />
    </ScreenSizeProvider>
  );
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

  fireEvent.change(search, { target: { value: 'Find next' } });
  expect(fireEvent.keyDown(search, { key: 'Escape', isComposing: true })).toBe(true);
  expect(search.value).toBe('Find next');

  fireEvent.keyDown(search, { key: 'Escape' });
  expect(onClose).not.toHaveBeenCalled();
  expect(search.value).toBe('');
  expect(document.activeElement).toBe(search);

  fireEvent.keyDown(search, { key: 'Escape' });
  expect(onClose).toHaveBeenCalledOnce();
  await waitFor(() => expect(document.activeElement).toBe(opener));
});

it.each(['roomList', 'send'])('marks the %s icon as directional, not its keys', (id) => {
  render(<ShortcutHelpDialog onClose={vi.fn()} />);
  const row = screen.getByRole('dialog').querySelector(`[data-shortcut-row="${id}"]`);
  expect(row?.querySelector('[data-directional] svg, svg[data-directional]')).toBeTruthy();
  expect(row?.querySelector('[dir="ltr"] kbd')?.closest('[data-directional]')).toBeNull();
});

it.each([
  { device: 'a phone', userAgent: 'iPhone', platform: 'iPhone', layout: ScreenSize.Mobile },
  {
    device: 'an iPad in desktop mode',
    userAgent: 'Macintosh',
    platform: 'MacIntel',
    layout: ScreenSize.Tablet,
  },
])('shows composer keys without autofocus on $device', ({ userAgent, platform, layout }) => {
  vi.stubGlobal('navigator', { userAgent, platform, maxTouchPoints: 5 });
  render(
    <ScreenSizeProvider value={layout}>
      <ShortcutHelpDialog onClose={vi.fn()} />
    </ScreenSizeProvider>
  );
  const search = screen.getByRole('searchbox');
  expect(document.activeElement).not.toBe(search);
  const help = screen.getByRole('dialog');
  expect(help.parentElement?.classList.contains(ViewportBounds)).toBe(true);
  const caps = (id: string) =>
    Array.from(help.querySelectorAll(`[data-shortcut-row="${id}"] kbd`), (key) => key.textContent);
  expect(caps('send')).toEqual(['⌘', '↵']);
  expect(caps('newLine')).toEqual(['↵']);
});
