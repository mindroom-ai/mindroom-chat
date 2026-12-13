// @vitest-environment jsdom
import React, { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoomSortMenuContent } from './RoomSortMenuContent';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});

afterEach(cleanup);

describe('RoomSortMenuContent', () => {
  it('toggles activity times in place by click or keyboard and dismisses on a sort choice', () => {
    function SortOptions() {
      const [open, setOpen] = useState(true);
      const [showTimes, setShowTimes] = useState(false);
      return open ? (
        <div role="menu">
          <RoomSortMenuContent
            mode="name"
            showTimes={showTimes}
            hasSavedOrder
            onModeChange={() => undefined}
            onShowTimesChange={setShowTimes}
            onClose={() => setOpen(false)}
          />
        </div>
      ) : null;
    }
    render(<SortOptions />);

    const sort = screen.getByRole('group', { name: 'Sort rooms' });
    const showTimes = screen.getByRole('menuitemcheckbox', { name: 'Show activity times' });
    expect(sort.contains(showTimes)).toBe(true);
    expect(screen.getByRole('menuitemradio', { name: 'A to Z' }).getAttribute('aria-checked')).toBe(
      'true'
    );
    expect(screen.getByRole('menuitemradio', { name: /Custom order/ }).textContent).toContain(
      'Saved'
    );
    fireEvent.click(showTimes);
    expect(showTimes.getAttribute('aria-checked')).toBe('true');
    fireEvent.keyDown(showTimes, { key: ' ' });
    expect(showTimes.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Recent activity' }));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('renders Match space radio option for sub-space menus and handles override vs inherit state', () => {
    const onModeChange = vi.fn();
    const onShowTimesChange = vi.fn();
    const onReset = vi.fn();

    const { rerender } = render(
      <div role="menu">
        <RoomSortMenuContent
          mode="recent"
          showTimes={false}
          hasSavedOrder
          onModeChange={onModeChange}
          onShowTimesChange={onShowTimesChange}
          inherit={{ mode: 'recent', overridden: false, onReset }}
          onClose={() => undefined}
        />
      </div>
    );

    const matchSpace = screen.getByRole('menuitemradio', { name: 'Match space (Recent)' });
    expect(matchSpace.getAttribute('aria-checked')).toBe('true');
    expect(
      screen.getByRole('menuitemradio', { name: 'Recent activity' }).getAttribute('aria-checked')
    ).toBe('false');
    expect(screen.getByRole('menuitemradio', { name: /Custom order/ }).textContent).toContain(
      'Saved'
    );

    // Overridden sub-space checks its explicit mode and lets Match space reset it.
    rerender(
      <div role="menu">
        <RoomSortMenuContent
          mode="name"
          showTimes
          hasSavedOrder
          onModeChange={onModeChange}
          onShowTimesChange={onShowTimesChange}
          inherit={{ mode: 'recent', overridden: true, onReset }}
          onClose={() => undefined}
        />
      </div>
    );

    expect(
      screen
        .getByRole('menuitemradio', { name: 'Match space (Recent)' })
        .getAttribute('aria-checked')
    ).toBe('false');
    expect(screen.getByRole('menuitemradio', { name: 'A to Z' }).getAttribute('aria-checked')).toBe(
      'true'
    );
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Match space (Recent)' }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });
});
