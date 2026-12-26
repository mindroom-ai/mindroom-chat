// @vitest-environment jsdom
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { DestinationTestProvider } from '../../navigation/test-utils/DestinationTestProvider';
import { helpMenuOpenAtom } from '../../navigation/tourState';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RESOLVE_TIP_ID, type ContextualTip } from '../../tour/contextualTips';
import { useContextualTip } from '../../tour/useContextualTip';
import { HelpTab } from './HelpTab';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});
vi.mock('../../tour/useContextualTip', () => ({ useContextualTip: vi.fn() }));
vi.mock('../../tour/HelpMenu', () => ({
  HelpMenu: ({ below, onClose }: { below?: boolean; onClose: () => void }) => (
    <div data-help-menu-mock={below ? 'below' : 'beside'}>
      <button type="button" onClick={onClose}>
        Close mock
      </button>
    </div>
  ),
}));

const mockTip = (tip?: ContextualTip) => {
  vi.mocked(useContextualTip).mockReturnValue({
    tip,
    dismissTip: vi.fn(),
    openTipTour: vi.fn(),
  });
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('HelpTab', () => {
  it.each([false, true])(
    'anchors a pending Help open and clears it on unmount (top bar: %s)',
    async (inTopBar) => {
      mockTip(undefined);
      const store = createStore();
      store.set(helpMenuOpenAtom, true);
      const { unmount } = render(
        <Provider store={store}>
          <ScreenSizeProvider value={inTopBar ? ScreenSize.Mobile : ScreenSize.Desktop}>
            <HelpTab inTopBar={inTopBar} />
          </ScreenSizeProvider>
        </Provider>
      );

      const placement = inTopBar ? 'below' : 'beside';
      await vi.waitFor(() =>
        expect(document.querySelector(`[data-help-menu-mock="${placement}"]`)).toBeTruthy()
      );
      const button = screen.getByRole('button', { name: 'Help & guides' });
      expect(button.getAttribute('aria-expanded')).toBe('true');
      expect(store.get(helpMenuOpenAtom)).toBe(true);

      unmount();
      expect(store.get(helpMenuOpenAtom)).toBe(false);
    }
  );

  it('renders cleanly without a dot when no tip applies and toggles HelpMenu beside the rail', async () => {
    mockTip(undefined);
    render(
      <DestinationTestProvider>
        <HelpTab />
      </DestinationTestProvider>
    );

    const button = screen.getByRole('button', { name: 'Help & guides' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-help-tip-dot]')).toBeNull();

    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    await vi.waitFor(() =>
      expect(document.querySelector('[data-help-menu-mock="beside"]')).toBeTruthy()
    );

    fireEvent.click(button);
    expect(document.querySelector('[data-help-menu-mock]')).toBeNull();
  });

  it('shows the accent dot for an active tip, hides it while open, and opens below in top bar', async () => {
    mockTip({ id: RESOLVE_TIP_ID, tourStep: 'resolve', scope: 'all', openCount: 8 });
    render(
      <ScreenSizeProvider value={ScreenSize.Mobile}>
        <DestinationTestProvider>
          <HelpTab inTopBar />
        </DestinationTestProvider>
      </ScreenSizeProvider>
    );

    const button = screen.getByRole('button', { name: 'Help & guides (1 tip)' });
    expect(document.querySelector('[data-help-tip-dot]')).toBeTruthy();

    fireEvent.click(button);
    expect(document.querySelector('[data-help-tip-dot]')).toBeNull();
    await vi.waitFor(() =>
      expect(document.querySelector('[data-help-menu-mock="below"]')).toBeTruthy()
    );

    fireEvent.click(screen.getByRole('button', { name: 'Close mock' }));
    expect(document.querySelector('[data-help-tip-dot]')).toBeTruthy();
  });
});
