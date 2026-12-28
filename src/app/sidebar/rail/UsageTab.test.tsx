// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DestinationTestProvider } from '../../navigation/test-utils/DestinationTestProvider';
import { UsageTab } from './UsageTab';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({
  available: false,
  personal: false,
  hasLowQuota: false,
}));

vi.mock('../../usage/useProviderUsage', () => ({
  useProviderUsage: () => ({
    status: state.available ? 'ready' : 'idle',
    available: state.available,
    hasLowQuota: state.hasLowQuota,
    loading: false,
    refreshing: false,
    runtimes: [],
    selectedRuntimeId: undefined,
    snapshot: undefined,
    snapshotsByRuntime: {},
    selectRuntime: vi.fn(),
    ensureLoaded: vi.fn(),
    refresh: vi.fn(),
  }),
}));

vi.mock('../../usage/personalCodexUsageAvailable', () => ({
  useHasPersonalCodexUsage: () => state.personal,
}));

vi.mock('../../ui/sidebar/SidebarItem', () => ({
  SidebarItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SidebarItemTooltip: ({ children }: { children: (ref: () => void) => React.ReactNode }) => (
    <>{children(() => undefined)}</>
  ),
  SidebarAvatar: ({
    as,
    outlined: _outlined,
    ref,
    ...props
  }: Record<string, unknown> & { ref?: React.Ref<HTMLElement> }) =>
    React.createElement(typeof as === 'string' ? as : 'div', { ...props, ref }),
  SidebarItemBadge: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});

function UsageTabWithDestinations() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <DestinationTestProvider navigate={(path) => void navigate(path)}>
      <UsageTab />
      <span data-location={location.pathname} />
    </DestinationTestProvider>
  );
}

let container: HTMLDivElement;
let root: Root;

const render = (path = '/home/') => {
  act(() => {
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <UsageTabWithDestinations />
      </MemoryRouter>
    );
  });
};

describe('UsageTab', () => {
  beforeEach(() => {
    state.available = false;
    state.personal = false;
    state.hasLowQuota = false;
    container = document.createElement('div');
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('stays hidden until a runtime reports usage, then reveals and navigates to /usage/', () => {
    render();
    expect(container.querySelector('button')).toBeNull();

    state.available = true;
    render();
    const button = container.querySelector('button[aria-label="Usage"]') as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(container.querySelector('[data-usage-low-quota="true"]')).toBeNull();

    act(() => button.click());
    expect(container.querySelector('[data-location]')?.getAttribute('data-location')).toBe(
      '/usage/'
    );
  });

  it('offers Usage to an account with personal support and no admin runtime', () => {
    state.personal = true;
    render();
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Usage"]');
    expect(button).not.toBeNull();
    act(() => button?.click());
    expect(container.querySelector('[data-location]')?.getAttribute('data-location')).toBe(
      '/usage/'
    );
    expect(container.querySelector('[data-usage-low-quota]')).toBeNull();
  });

  it('shows the subtle amber badge dot only when hasLowQuota is true', () => {
    state.available = true;
    state.hasLowQuota = true;
    render();

    expect(container.querySelector('button[aria-label="Usage (low quota)"]')).not.toBeNull();
    expect(container.querySelector('[data-usage-low-quota="true"]')).not.toBeNull();
  });

  it('stays visible while /usage/ is open even when unavailable', () => {
    render('/usage/');
    expect(container.querySelector('button[aria-label="Usage"]')).not.toBeNull();
  });
});
