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
  native: false,
  openPortal: vi.fn(),
  handOff: vi.fn(async (_url: string, _signal: AbortSignal, _returnTo?: string) => undefined),
}));

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => mocks.native } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../computer/useComputerApiUrl', () => ({
  useComputerApiUrls: () => ({
    urls: mocks.urls,
    discovered: false,
    pending: false,
    unavailable: false,
  }),
}));
vi.mock('./useOpenConnectionsPortal', () => ({
  useConnectionsHandoff: () => mocks.handOff,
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

const visit = (path: string) =>
  render(
    <MemoryRouter basename="/base" initialEntries={[`/base${path}`]}>
      <ConnectionsPage />
    </MemoryRouter>
  );

afterEach(() => {
  cleanup();
  mocks.urls = [];
  mocks.native = false;
  mocks.handOff.mockClear();
  mocks.openPortal.mockClear();
});

describe('ConnectionsPage', () => {
  it.each(['/connections', '/connections?intent=signin'])(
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
    ['/connections?intent=signin&server=https%3A%2F%2Ffirst.example.org', [first], first],
  ])(
    'requires a trusted choice for %s when the destination is ambiguous or URL-supplied',
    (path, urls, chosen) => {
      mocks.urls = urls;
      visit(path);
      expect(mocks.handOff).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: new RegExp(chosen) }));
      expect(mocks.handOff).toHaveBeenCalledExactlyOnceWith(
        chosen,
        expect.any(AbortSignal),
        '/base'
      );
    }
  );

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
    expect(screen.getByText('settings card')).toBeTruthy();
    expect(mocks.handOff).not.toHaveBeenCalled();
  });
});
