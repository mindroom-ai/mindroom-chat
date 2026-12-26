// @vitest-environment jsdom
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { useOpenDestination } from '../../navigation/destinationContext';
import { phoneNavDrawerOpenAtom } from '../../navigation/phoneNavDrawer';
import { DestinationTestProvider } from '../../navigation/test-utils/DestinationTestProvider';
import { helpMenuOpenAtom } from '../../navigation/tourState';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RESOLVE_TIP_ID, type ContextualTip } from '../../tour/contextualTips';
import { useContextualTip } from '../../tour/useContextualTip';
import { HelpTab } from './HelpTab';

const mockHelpAnchor = vi.hoisted(() => vi.fn<(anchor: HTMLElement) => void>());
vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});
vi.mock('../../tour/useContextualTip', () => ({ useContextualTip: vi.fn() }));
vi.mock('../../tour/HelpMenu', () => ({
  HelpMenu: ({
    anchor,
    below,
    onClose,
  }: {
    anchor: HTMLElement;
    below?: boolean;
    onClose: () => void;
  }) => {
    mockHelpAnchor(anchor);
    return (
      <div data-help-menu-mock={below ? 'below' : 'beside'}>
        <button type="button" onClick={onClose}>
          Close mock
        </button>
      </div>
    );
  },
}));

const mockTip = (tip?: ContextualTip) => {
  vi.mocked(useContextualTip).mockReturnValue({
    tip,
    dismissTip: vi.fn(),
    openTipTour: vi.fn(),
  });
};

function UnanchoredHelpButton() {
  const openDestination = useOpenDestination();
  return (
    <button type="button" onClick={() => openDestination({ destination: 'menu/help' })}>
      Open Help destination
    </button>
  );
}

function renderPhoneHelp() {
  mockTip(undefined);
  const store = createStore();
  store.set(phoneNavDrawerOpenAtom, true);
  const phoneHelp = (showDrawer: boolean) => (
    <Provider store={store}>
      <ScreenSizeProvider value={ScreenSize.Mobile}>
        <DestinationTestProvider>
          <div role="group" aria-label="Phone top bar">
            <HelpTab inTopBar />
          </div>
          {showDrawer && (
            <div role="group" aria-label="Phone drawer">
              <HelpTab />
            </div>
          )}
          <UnanchoredHelpButton />
        </DestinationTestProvider>
      </ScreenSizeProvider>
    </Provider>
  );
  const { rerender } = render(phoneHelp(true));
  const buttonIn = (name: string) =>
    within(screen.getByRole('group', { name })).getByRole('button', { name: 'Help & guides' });
  return {
    store,
    unmountDrawer: () => rerender(phoneHelp(false)),
    topBar: buttonIn('Phone top bar'),
    drawer: buttonIn('Phone drawer'),
  };
}

async function expectPhoneHelp(
  anchor: HTMLElement,
  otherButton: HTMLElement,
  placement: 'below' | 'beside'
) {
  const closeButton = await screen.findByRole('button', { name: 'Close mock' });
  expect(mockHelpAnchor).toHaveBeenLastCalledWith(anchor);
  expect(closeButton.closest(`[data-help-menu-mock="${placement}"]`)).toBeTruthy();
  expect(anchor.getAttribute('aria-expanded')).toBe('true');
  expect(otherButton.getAttribute('aria-expanded')).toBe('false');
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('HelpTab', () => {
  it('anchors to the clicked phone Help button when both triggers are mounted', async () => {
    const { store, unmountDrawer, topBar, drawer } = renderPhoneHelp();

    fireEvent.click(topBar);
    await expectPhoneHelp(topBar, drawer, 'below');

    fireEvent.click(drawer);
    await expectPhoneHelp(drawer, topBar, 'beside');
    expect(drawer.getAttribute('data-menu-open')).toBe('true');

    fireEvent.click(drawer);
    expect(screen.queryByRole('button', { name: 'Close mock' })).toBeNull();
    expect(drawer.getAttribute('aria-expanded')).toBe('false');
    expect(drawer.getAttribute('data-menu-open')).toBeNull();

    fireEvent.click(topBar);
    await expectPhoneHelp(topBar, drawer, 'below');
    fireEvent.click(screen.getByRole('button', { name: 'Close mock' }));
    expect(topBar.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(drawer);
    await expectPhoneHelp(drawer, topBar, 'beside');
    unmountDrawer();
    expect(store.get(helpMenuOpenAtom)).toBe(false);
    expect(screen.queryByRole('button', { name: 'Close mock' })).toBeNull();
    expect(topBar.getAttribute('aria-expanded')).toBe('false');
  });

  it('clears Help on drawer close and keeps the unanchored phone default', async () => {
    const { store, topBar, drawer, unmountDrawer } = renderPhoneHelp();
    const unanchored = screen.getByRole('button', { name: 'Open Help destination' });

    fireEvent.click(drawer);
    await expectPhoneHelp(drawer, topBar, 'beside');
    fireEvent.click(unanchored);
    await expectPhoneHelp(topBar, drawer, 'below');
    expect(drawer.getAttribute('data-menu-open')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close mock' }));

    fireEvent.click(drawer);
    await expectPhoneHelp(drawer, topBar, 'beside');
    act(() => store.set(phoneNavDrawerOpenAtom, false));
    expect(screen.queryByRole('button', { name: 'Close mock' })).toBeNull();
    expect(store.get(helpMenuOpenAtom)).toBe(false);
    expect(drawer.getAttribute('aria-expanded')).toBe('false');
    expect(drawer.getAttribute('data-menu-open')).toBeNull();

    fireEvent.click(unanchored);
    await expectPhoneHelp(topBar, drawer, 'below');
    unmountDrawer();
    expect(store.get(helpMenuOpenAtom)).toBe(true);
    expect(topBar.getAttribute('aria-expanded')).toBe('true');
  });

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
