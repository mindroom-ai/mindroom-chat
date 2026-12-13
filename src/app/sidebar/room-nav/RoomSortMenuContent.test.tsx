// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Menu } from '../../ui/glass/GlassPrimitives';
import { RoomSortMenuContent } from './RoomSortMenuContent';

vi.unmock('../../ui/glass/GlassPrimitives');
vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});

afterEach(cleanup);

describe('RoomSortMenuContent', () => {
  it('folds sort choices inline, with arrow navigation and an independent activity switch', () => {
    const onModeChange = vi.fn();
    function SortOptions() {
      const [open, setOpen] = useState(true);
      const [showTimes, setShowTimes] = useState(false);
      return open ? (
        <Menu>
          <RoomSortMenuContent
            mode="name"
            showTimes={showTimes}
            hasSavedOrder
            onModeChange={onModeChange}
            onShowTimesChange={setShowTimes}
            onClose={() => setOpen(false)}
          />
        </Menu>
      ) : null;
    }
    render(<SortOptions />);

    const sort = screen.getByRole('menuitem', { name: 'Sort rooms A to Z' });
    const showTimes = screen.getByRole('menuitemcheckbox', { name: 'Show activity times' });
    expect(sort.tagName).toBe('BUTTON');
    expect(sort.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menuitemradio')).toBeNull();
    fireEvent.click(showTimes);
    expect(showTimes.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(sort);
    expect(sort.getAttribute('aria-expanded')).toBe('true');
    const choices = screen.getByRole('group', { name: 'Sort rooms' });
    expect(choices.id).toBe(sort.getAttribute('aria-controls'));
    expect(choices.contains(showTimes)).toBe(false);
    expect(screen.getByRole('menuitemradio', { name: 'A to Z' }).getAttribute('aria-checked')).toBe(
      'true'
    );
    expect(screen.getByRole('menuitemradio', { name: /Custom order/ }).textContent).toContain(
      'Saved'
    );
    sort.focus();
    fireEvent.keyDown(sort, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(
      screen.getByRole('menuitemradio', { name: 'Recent activity' })
    );
    fireEvent.keyDown(sort, { key: 'End' });
    expect(document.activeElement).toBe(showTimes);
    fireEvent.keyDown(showTimes, { key: ' ' });
    expect(showTimes.getAttribute('aria-checked')).toBe('false');
    expect(sort.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(sort);
    expect(sort.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('menuitemradio')).toBeNull();
    fireEvent.click(sort);
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Recent activity' }));
    expect(onModeChange).toHaveBeenCalledWith('recent');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('renders Match space radio option for sub-space menus and handles override vs inherit state', () => {
    const onModeChange = vi.fn();
    const onReset = vi.fn();

    const options = (overridden: boolean) => (
      <Menu>
        <RoomSortMenuContent
          mode="recent"
          hasSavedOrder
          onModeChange={onModeChange}
          inherit={{ mode: 'recent', overridden, onReset }}
          onClose={() => undefined}
        />
      </Menu>
    );
    const { rerender } = render(options(false));

    expect(screen.queryByRole('menuitemcheckbox')).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sort rooms Match space (Recent)' }));
    const matchSpace = screen.getByRole('menuitemradio', { name: 'Match space (Recent)' });
    expect(matchSpace.getAttribute('aria-checked')).toBe('true');
    expect(
      screen.getByRole('menuitemradio', { name: 'Recent activity' }).getAttribute('aria-checked')
    ).toBe('false');
    expect(screen.getByRole('menuitemradio', { name: /Custom order/ }).textContent).toContain(
      'Saved'
    );

    // An explicit choice stays distinct from inheritance even when it matches the parent.
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Recent activity' }));
    expect(onModeChange).toHaveBeenCalledWith('recent');
    rerender(options(true));
    expect(screen.getByRole('menuitem', { name: 'Sort rooms Recent' })).toBeTruthy();
    expect(
      screen
        .getByRole('menuitemradio', { name: 'Match space (Recent)' })
        .getAttribute('aria-checked')
    ).toBe('false');
    expect(
      screen.getByRole('menuitemradio', { name: 'Recent activity' }).getAttribute('aria-checked')
    ).toBe('true');
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Match space (Recent)' }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it('offers radio choices immediately in a labeled sort-only group', () => {
    const onModeChange = vi.fn();
    const onClose = vi.fn();
    render(
      <Menu>
        <RoomSortMenuContent
          mode="manual"
          hasSavedOrder
          onModeChange={onModeChange}
          onClose={onClose}
          collapsible={false}
        />
      </Menu>
    );

    const choices = within(screen.getByRole('group', { name: 'Sort rooms' }));
    expect(choices.getAllByRole('menuitemradio')).toHaveLength(3);
    expect(
      choices.getByRole('menuitemradio', { name: 'Custom order', checked: true })
    ).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /^Sort rooms/ })).toBeNull();
    expect(screen.queryByRole('menuitemcheckbox')).toBeNull();
    fireEvent.click(choices.getByRole('menuitemradio', { name: 'A to Z' }));
    expect(onModeChange).toHaveBeenCalledWith('name');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
