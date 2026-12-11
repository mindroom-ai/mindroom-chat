// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyAppTheme, subscribeAppliedTheme } from './appliedTheme';
import { resolveInitialTheme } from './themeBootstrap';
import { DarkTheme, LightTheme, MidnightTheme, SilverTheme } from './useTheme';

const root = document.documentElement;
const kindOnRoot = () => root.getAttribute('data-theme-kind');
const nameOnRoot = () => root.getAttribute('data-theme-name');
const cachedConfigKey = 'io.mindroom.client-config:/config.json';

describe('applyAppTheme', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.localStorage.removeItem(cachedConfigKey);
  });

  it('marks the root element light or dark after the theme it applies', () => {
    applyAppTheme(MidnightTheme);
    expect(kindOnRoot()).toBe('dark');
    expect(nameOnRoot()).toBe('midnight');

    applyAppTheme(SilverTheme);
    expect(kindOnRoot()).toBe('light');
    expect(nameOnRoot()).toBe('silver');
  });

  it('marks the root element for the startup theme as well', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    applyAppTheme(SilverTheme);

    applyAppTheme(resolveInitialTheme('/login/'));
    expect(root.classList.contains('dark-theme')).toBe(true);
    expect(kindOnRoot()).toBe('dark');
    expect(nameOnRoot()).toBe('dark');
  });

  it('marks the startup theme name when it differs from its kind', () => {
    window.localStorage.setItem(cachedConfigKey, JSON.stringify({ defaultTheme: 'midnight' }));

    applyAppTheme(resolveInitialTheme('/login/'));
    expect(kindOnRoot()).toBe('dark');
    expect(nameOnRoot()).toBe('midnight');
  });

  it('tells each subscriber the kind once the theme is on the page, until it unsubscribes', () => {
    applyAppTheme(SilverTheme);
    const heard: Array<[string, boolean, string | null, string | null]> = [];
    const unsubscribe = subscribeAppliedTheme((kind) => {
      heard.push([kind, root.classList.contains('midnight-theme'), kindOnRoot(), nameOnRoot()]);
    });

    applyAppTheme(MidnightTheme);
    unsubscribe();
    applyAppTheme(SilverTheme);

    expect(heard).toEqual([['dark', true, 'dark', 'midnight']]);
  });

  it.each([
    { initial: LightTheme, next: SilverTheme },
    { initial: DarkTheme, next: MidnightTheme },
  ])(
    'marks the name before notifying when switching to $next.name within the same kind',
    ({ initial, next }) => {
      applyAppTheme(initial);
      const heard = vi.fn();
      const unsubscribe = subscribeAppliedTheme((kind) => heard(kind, nameOnRoot()));

      applyAppTheme(next);
      unsubscribe();

      expect(kindOnRoot()).toBe(initial.kind);
      expect(nameOnRoot()).toBe(next.name);
      expect(heard.mock.calls).toEqual([[next.kind, next.name]]);
    }
  );
});
