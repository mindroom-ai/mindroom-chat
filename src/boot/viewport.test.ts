import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../../public/viewport.js', import.meta.url), 'utf8');

it.each([
  ['iPad browser tab', false, false, 'https:', true],
  ['home-screen app', false, true, 'https:', false],
  ['Capacitor iOS', false, false, 'capacitor:', false],
  ['native app on https', false, false, 'https:', false, { isNativePlatform: () => true }],
  ['Android Chromium', undefined, false, 'https:', false],
  ['desktop', undefined, false, 'file:', false],
])(
  'sets the browser tab marker only on iOS browser tabs: %s',
  (_, standalone, appMode, protocol, marked, Capacitor?: { isNativePlatform: () => boolean }) => {
    const setAttribute = vi.fn();
    runInNewContext(source, {
      document: { querySelector: () => ({ content: '' }), documentElement: { setAttribute } },
      navigator: { standalone, userAgent: '' },
      window: { location: { protocol }, matchMedia: () => ({ matches: appMode }), Capacitor },
    });
    expect(setAttribute.mock.calls).toEqual(marked ? [['data-browser-tab', '']] : []);
  }
);
