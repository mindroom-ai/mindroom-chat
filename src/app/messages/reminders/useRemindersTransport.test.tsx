// @vitest-environment jsdom
import { Capacitor } from '@capacitor/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  directMindroomTransport,
  mindroomTransport,
  type MindroomTransport,
} from '../../computer/mindroomTransport';
import { useComputerApiUrls } from '../../computer/useComputerApiUrl';
import { useRoomMindroomServerMap } from '../../computer/useRoomMindroomServer';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { makeUiRoom } from '../../ui-actions/testUtils';
import { useRemindersTransport } from './useRemindersTransport';

vi.mock('../../computer/useComputerApiUrl', () => ({ useComputerApiUrls: vi.fn() }));
vi.mock('../../computer/useRoomMindroomServer', () => ({ useRoomMindroomServerMap: vi.fn() }));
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
  vi.mocked(useRoomMindroomServerMap).mockReturnValue(map);
  const render = () =>
    renderHook(useRemindersTransport, {
      wrapper: ({ children }: { children: ReactNode }) => (
        <MatrixClientProvider value={mx}>
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        </MatrixClientProvider>
      ),
    });
  const add = (roomId: string, directOrigin?: string) => {
    const route = mindroomTransport(mx, { directOrigin, matrix: { scope: 'room', roomId } });
    map.set(roomId, route);
    return route;
  };
  return { mx, render, add };
}

it('uses the configured direct backend when no hybrid matches, even in a human-only room', () => {
  const origin = 'https://preferred.example.org';
  const { mx, render, add } = fixture([origin, 'https://other.example.org']);
  add('!a:x', 'https://other.example.org');
  expect(render().result.current).toBe(directMindroomTransport(mx, origin));
});

it.each([
  ['https://a.example.org', 'https://z.example.org'],
  ['https://z.example.org', 'https://a.example.org'],
])('chooses the same discovered backend from %s and %s', (first, second) => {
  const { mx, render } = fixture([first, second], true);
  expect(render().result.current).toBe(directMindroomTransport(mx, 'https://a.example.org'));
});

it('prefers the matching hybrid route with the lexically first room id', () => {
  const origin = 'https://backend.example.org';
  const { add, render } = fixture([origin]);
  add('!z:x', origin);
  add('!a:x', 'https://other.example.org');
  const hybrid = add('!b:x', origin);
  expect(render().result.current).toBe(hybrid);
});

it('chooses the first Matrix-capable route when no direct URL exists', () => {
  const { add, render } = fixture([]);
  add('!z:x');
  const first = add('!a:x');
  expect(render().result.current).toBe(first);
});

it('falls back to the first Matrix-capable route when native cannot use the configured loopback', () => {
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
  const origin = 'http://127.0.0.1:8765';
  const { mx, add, render } = fixture([origin]);
  add('!z:x', origin);
  const first = add('!a:x');
  expect(directMindroomTransport(mx, origin)).toBeUndefined();
  expect(render().result.current).toBe(first);
});
