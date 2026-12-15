// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://chat.example.org/connections"}
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionsPage } from './ConnectionsPage';

const first = 'https://first.example.org';
const second = 'https://second.example.org';
const mocks = vi.hoisted(() => ({
  urls: [] as string[],
  discovery: [] as string[],
  preference: null as string | null,
  binding: vi.fn(),
  native: false,
  openPortal: vi.fn(),
  handOff: vi.fn(async (_url: string, _signal: AbortSignal, _returnTo?: string) => undefined),
}));

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => mocks.native } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../config/useClientConfig', () => ({
  useClientConfig: () => ({
    mindroom: { computers: { apiUrl: mocks.urls[0], trustedApiUrls: mocks.urls.slice(1) } },
  }),
}));
vi.mock('../computer/computerServiceSettings', () => ({
  useComputerServicePreference: () => [mocks.preference],
}));
vi.mock('../computer/useAgentServers', () => ({
  useAgentServerDiscovery: (enabled: boolean) => ({ urls: enabled ? mocks.discovery : [] }),
}));
vi.mock('./useOpenConnectionsPortal', () => ({
  useConnectionsHandoff: (binding: boolean) => {
    mocks.binding(binding);
    return mocks.handOff;
  },
  useOpenConnectionsPortal: () => mocks.openPortal,
}));
vi.mock('./ConnectionsHost', () => ({ ConnectionsHost: () => <section>in-app host</section> }));
vi.mock('./ConnectionsSettings', () => ({
  ConnectionsSettings: () => <section>settings card</section>,
}));
vi.mock('../ui/page/Page', () => ({
  Page: ({ children }: { children?: React.ReactNode }) => <main>{children}</main>,
  PageContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

const page = (path: string) => (
  <MemoryRouter basename="/base" initialEntries={[`/base${path}`]}>
    <ConnectionsPage />
  </MemoryRouter>
);

const visit = (path: string) => render(page(path));
const server = (url: string) => `server=${encodeURIComponent(url)}`;

afterEach(() => {
  cleanup();
  mocks.urls = [];
  mocks.discovery = [];
  mocks.preference = null;
  mocks.binding.mockClear();
  mocks.native = false;
  mocks.handOff.mockClear();
  mocks.openPortal.mockClear();
});

describe('ConnectionsPage', () => {
  it.each(['/connections', '/connections?intent=signin', '/manage-connections/?intent=signin'])(
    'hands off %s without a referrer and cancels the request on exit',
    (path) => {
      mocks.urls = [first];
      expect(document.referrer).toBe('');
      const { unmount } = visit(path);
      expect(mocks.handOff).toHaveBeenCalledExactlyOnceWith(
        first,
        expect.any(AbortSignal),
        '/base'
      );
      const signal = mocks.handOff.mock.calls[0]![1];
      expect(signal.aborted).toBe(false);
      unmount();
      expect(signal.aborted).toBe(true);
    }
  );

  it.each([
    ['/manage-connections/', false],
    ['/manage-connections/?view=models&intent=signin', false],
    ['/manage-connections/?intent=signin', true],
    ['/connections/?view=keys', false],
    ['/connections/?view=future&intent=signin', false],
    ['/connections', true],
    ['/connections?intent=signin', true],
  ])('does not automatically leave %s (bundled: %s)', (path, native) => {
    mocks.urls = [first];
    mocks.native = native;
    visit(path);
    expect(screen.getByText('in-app host')).toBeTruthy();
    expect(mocks.handOff).not.toHaveBeenCalled();
  });

  it.each([
    ['/connections', [first, second], second],
    ['/connections?intent=signin&server=https%3A%2F%2Fignored.example', [first], first],
    [`/connections?intent=signin&${server(first)}&${server(first)}`, [first], first],
  ])(
    'requires a trusted choice for %s when the destination is ambiguous or URL-supplied',
    (path, urls, chosen) => {
      mocks.urls = urls;
      visit(path);
      expect(mocks.handOff).not.toHaveBeenCalled();
      expect(screen.queryByText('https://ignored.example')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: new RegExp(chosen) }));
      expect(mocks.handOff).toHaveBeenCalledExactlyOnceWith(
        chosen,
        expect.any(AbortSignal),
        '/base'
      );
    }
  );

  it.each(['/connections', '/manage-connections/'])(
    'returns the report to trusted B even with A configured (%s)',
    (path) => {
      mocks.urls = [first, second];
      visit(`${path}?intent=signin&${server(second)}`);
      expect(mocks.handOff).toHaveBeenCalledExactlyOnceWith(
        second,
        expect.any(AbortSignal),
        '/base'
      );
      const outgoing = mocks.handOff.mock.calls[0]![1];
      fireEvent.click(screen.getByRole('button', { name: new RegExp(first) }));
      expect(outgoing.aborted).toBe(true);
      expect(mocks.handOff).toHaveBeenLastCalledWith(first, expect.any(AbortSignal), '/base');
    }
  );

  it('aborts a removed destination and never auto-selects the remaining server', () => {
    mocks.urls = [first, second];
    const path = `/manage-connections/?intent=signin&${server(second)}`;
    const { rerender } = visit(path);
    const outgoing = mocks.handOff.mock.calls[0]![1];
    mocks.urls = [first];
    rerender(page(path));
    expect(outgoing.aborted).toBe(true);
    expect(mocks.handOff).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(second)).toBeNull();
  });

  it('keeps binding on discovered servers but does not discover or sign in when turned off', () => {
    mocks.discovery = [first];
    const { rerender } = visit('/connections');
    expect(mocks.binding).toHaveBeenLastCalledWith(true);
    expect(mocks.handOff).toHaveBeenCalledTimes(1);
    mocks.preference = '';
    rerender(page('/connections'));
    expect(mocks.handOff).toHaveBeenCalledTimes(1);
    expect(mocks.handOff.mock.calls[0]![1].aborted).toBe(true);
  });

  it('does not let a report hint select a discovery-only server', () => {
    mocks.discovery = [first];
    visit(`/connections?intent=signin&${server(first)}`);
    expect(mocks.handOff).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: new RegExp(first) }));
    expect(mocks.binding).toHaveBeenLastCalledWith(true);
    expect(mocks.handOff).toHaveBeenCalledExactlyOnceWith(first, expect.any(AbortSignal), '/base');
  });

  it('offers a popup for an HTTP server in the explicit chooser', () => {
    const local = 'http://localhost:8765';
    mocks.urls = [first, local];
    visit('/connections');
    fireEvent.click(screen.getByRole('button', { name: new RegExp(local) }));
    expect(mocks.openPortal).toHaveBeenCalledExactlyOnceWith(local);
    expect(mocks.handOff).not.toHaveBeenCalled();
  });

  it('keeps the popup fallback for HTTP behind HTTPS', () => {
    mocks.urls = ['http://localhost:8765'];
    visit('/connections');
    expect(screen.getByRole('button', { name: /http:\/\/localhost:8765/ })).toBeTruthy();
    expect(mocks.handOff).not.toHaveBeenCalled();
  });
});
