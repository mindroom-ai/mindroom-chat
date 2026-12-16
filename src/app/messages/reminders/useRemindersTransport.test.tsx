// @vitest-environment jsdom
import { Capacitor } from '@capacitor/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, renderHook } from '@testing-library/react';
import type { JSDOM } from 'jsdom';
import type { ReactNode } from 'react';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  directMindroomTransport,
  mindroomTransport,
  type MindroomTransport,
} from '../../computer/mindroomTransport';
import { useComputerApiUrls } from '../../computer/useComputerApiUrl';
import { useRoomMindroomServerMap } from '../../computer/useRoomMindroomServer';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { makeUiRoom } from '../../ui-actions/testUtils';
import { useRemindersTransports } from './useRemindersTransport';
import { usePersonalCodexTransports } from '../../computer/useAccountMindroomTransports';

declare const jsdom: JSDOM;
const lanOrigin = 'http://[fd12:3456::1]:8765';

vi.mock('../../computer/useComputerApiUrl', () => ({ useComputerApiUrls: vi.fn() }));
vi.mock('../../computer/useRoomMindroomServer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../computer/useRoomMindroomServer')>()),
  useRoomMindroomServerMap: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function fixture(urls: string[], discovered = false) {
  const { mx } = makeUiRoom();
  const client = new QueryClient();
  const map = new Map<string, MindroomTransport>();
  vi.mocked(useComputerApiUrls).mockReturnValue({
    urls,
    pending: false,
    unavailable: false,
    discovered,
  });
  vi.mocked(useRoomMindroomServerMap).mockReturnValue({ routes: map, pending: false });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MatrixClientProvider value={mx}>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </MatrixClientProvider>
  );
  const render = (enabled = true) =>
    renderHook(useRemindersTransports, { initialProps: enabled, wrapper });
  const renderPersonal = () => renderHook(() => usePersonalCodexTransports(true), { wrapper });
  const add = (roomId: string, directOrigin?: string) => {
    const route = mindroomTransport(mx, { directOrigin, matrix: { scope: 'room', roomId } });
    map.set(roomId, route);
    return route;
  };
  return { mx, render, renderPersonal, add, map };
}

it('uses only the configured direct backend when no hybrid matches', () => {
  const origin = 'https://preferred.example.org';
  const { mx, render, add } = fixture([origin, 'https://other.example.org']);
  add('!a:x', 'https://other.example.org');
  add('!b:x');
  expect(render().result.current.candidates).toEqual([directMindroomTransport(mx, origin)]);
});

it.each([
  ['https://a.example.org', 'https://z.example.org'],
  ['https://z.example.org', 'https://a.example.org'],
])('orders and deduplicates discovered backends from %s and %s', (first, second) => {
  const { mx, render } = fixture([first, second, first], true);
  expect(render().result.current.candidates).toEqual([
    directMindroomTransport(mx, 'https://a.example.org'),
    directMindroomTransport(mx, 'https://z.example.org'),
  ]);
});

it('ranks discovered non-loopback origins before loopback, with HTTPS first within each tier', () => {
  const ordered = [
    'https://backend.example.org',
    lanOrigin,
    'https://localhost:8765',
    'http://localhost:8765',
  ];
  const { render } = fixture([...ordered].reverse(), true);
  expect(render().result.current.candidates.map((route) => route.directOrigin)).toEqual(ordered);
});

it('filters a mixed-content LAN origin without losing the eligible discovered backend', () => {
  const url = window.location.href;
  onTestFinished(() => jsdom.reconfigure({ url }));
  jsdom.reconfigure({ url: 'https://chat.example.org' });
  const origin = 'https://backend.example.org';
  const { mx, render } = fixture([lanOrigin, origin], true);
  expect(render().result.current.candidates).toEqual([directMindroomTransport(mx, origin)]);
});

it('groups discovered hybrids by origin, then appends Matrix-only fallbacks', () => {
  const a = 'https://a.example.org';
  const b = 'https://b.example.org';
  const c = 'https://c.example.org';
  const { mx, add, render } = fixture([c, b, a], true);
  const coldZ = add('!z:x', a);
  const warm = add('!y:x', a);
  const coldB = add('!b:x', a);
  const laterHybrid = add('!a:x', c);
  const matrix = add('!c:x');
  add('!d:x', 'https://other.example.org');
  vi.spyOn(warm, 'hasMatrixPeer', 'get').mockReturnValue(true);
  vi.spyOn(matrix, 'hasMatrixPeer', 'get').mockReturnValue(true);
  expect(render().result.current.candidates).toEqual([
    warm,
    coldB,
    coldZ,
    directMindroomTransport(mx, b),
    laterHybrid,
    matrix,
  ]);
});

it('offers only same-origin hybrids, lexically by room when peers are equally warm', () => {
  const origin = 'https://backend.example.org';
  const { add, render } = fixture([origin]);
  const last = add('!z:x', origin);
  add('!a:x', 'https://other.example.org');
  const first = add('!b:x', origin);
  expect(render().result.current.candidates).toEqual([first, last]);
});

it('returns every Matrix-only candidate with warm peers first, then lexical room order', () => {
  const { add, render } = fixture([]);
  const warmZ = add('!z:x');
  const coldX = add('!x:x');
  const coldA = add('!a:x');
  const warmB = add('!b:x');
  vi.spyOn(warmZ, 'hasMatrixPeer', 'get').mockReturnValue(true);
  vi.spyOn(warmB, 'hasMatrixPeer', 'get').mockReturnValue(true);
  expect(render().result.current.candidates).toEqual([warmB, warmZ, coldA, coldX]);
});

it.each([false, true])(
  'uses Matrix-only candidates for ineligible loopback (discovered: %s)',
  (discovered) => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const origin = 'http://127.0.0.1:8765';
    const { mx, add, render } = fixture([origin], discovered);
    const last = add('!z:x', origin);
    const first = add('!a:x');
    expect(directMindroomTransport(mx, origin)).toBeUndefined();
    expect(render().result.current.candidates).toEqual([first, last]);
  }
);

it('distinguishes routes withheld by OpenID binding from settled or disabled discovery', () => {
  const { add, map, render } = fixture([]);
  vi.mocked(useRoomMindroomServerMap).mockReturnValue({ routes: map, pending: true });
  const { result, rerender } = render();
  expect(result.current).toEqual({ candidates: [], discoveryPending: true });
  rerender(false);
  expect(result.current).toEqual({ candidates: [], discoveryPending: false });

  const route = add('!a:x');
  vi.mocked(useRoomMindroomServerMap).mockReturnValue({ routes: map, pending: false });
  rerender(true);
  expect(result.current).toEqual({ candidates: [route], discoveryPending: false });
});

it('keeps all encrypted routes but only the configured HTTPS origin for personal usage', () => {
  const origin = 'https://preferred.example.org';
  const { mx, renderPersonal, add } = fixture([origin]);
  const hybrid = add('!hybrid:x', 'https://other.example.org');
  const matrix = add('!independent:x');
  expect(renderPersonal().result.current).toMatchObject({
    directRoutes: [directMindroomTransport(mx, origin)],
    matrixGroups: [[hybrid], [matrix]],
  });
});
