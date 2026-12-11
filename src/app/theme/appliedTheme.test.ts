// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyAppTheme, subscribeAppliedTheme } from './appliedTheme';
import { resolveInitialTheme } from './themeBootstrap';
import { DarkTheme, LightTheme, MidnightTheme, SilverTheme } from './useTheme';

const root = document.documentElement;
const cachedConfigKey = 'io.mindroom.client-config:/config.json';

describe('applyAppTheme', () => {
  afterEach(() => {
    delete root.dataset.themeKind;
    delete root.dataset.themeName;
    window.localStorage.removeItem(cachedConfigKey);
  });

  it.each([
    { initial: LightTheme, next: SilverTheme, kind: 'light' },
    { initial: DarkTheme, next: MidnightTheme, kind: 'dark' },
  ])(
    'updates the root theme name when switching between $kind themes',
    ({ initial, next, kind }) => {
      applyAppTheme(initial);
      expect(root.dataset).toMatchObject({ themeKind: kind, themeName: initial.name });

      applyAppTheme(next);
      expect(root.dataset).toMatchObject({ themeKind: kind, themeName: next.name });
    }
  );

  it('marks the root element for the startup theme as well', () => {
    window.localStorage.setItem(cachedConfigKey, JSON.stringify({ defaultTheme: 'midnight' }));
    applyAppTheme(SilverTheme);

    applyAppTheme(resolveInitialTheme('/login/'));
    expect(root.classList.contains('midnight-theme')).toBe(true);
    expect(root.dataset).toMatchObject({ themeKind: 'dark', themeName: 'midnight' });
  });

  it('notifies with kind and name after updating the DOM, including same-kind switches', () => {
    applyAppTheme(LightTheme);
    const heard = vi.fn();
    const unsubscribe = subscribeAppliedTheme((kind, name) => {
      expect(root.dataset).toMatchObject({ themeKind: kind, themeName: name });
      expect(root.classList.contains(`${name}-theme`)).toBe(true);
      expect(document.body.classList.contains(`${name}-theme`)).toBe(true);
      heard(kind, name);
    });

    try {
      applyAppTheme(DarkTheme);
      applyAppTheme(MidnightTheme);
    } finally {
      unsubscribe();
    }
    applyAppTheme(SilverTheme);

    expect(heard.mock.calls).toEqual([
      ['dark', 'dark'],
      ['dark', 'midnight'],
    ]);
  });
});
