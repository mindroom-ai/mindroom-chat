// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { PARTICLE_THEMES } from './particleBackgroundTheme';
import { useParticleTheme } from './useParticleTheme';

const root = document.documentElement;
afterEach(() => {
  cleanup();
  root.className = '';
  root.style.cssText = '';
  delete root.dataset.themeKind;
});

it.each([
  { kind: 'light', background: '#F8F8F8', glow: 'rgba(101, 72, 198, 0.16)' },
  { kind: 'dark', background: '#1A1D21', glow: 'rgba(170, 148, 247, 0.18)' },
] as const)(
  'uses the applied $kind page color without changing the particle hue',
  async ({ kind, background, glow }) => {
    root.className = `${kind}-theme`;
    root.dataset.themeKind = kind;
    root.style.setProperty('--app-bg-color', background);
    root.style.setProperty('--app-primary-color', '#006B00');
    const { result } = renderHook(useParticleTheme);
    const fallback = PARTICLE_THEMES[kind];
    expect(result.current).toMatchObject({
      backgroundColor: background,
      particleColor: fallback.particleColor,
    });
    expect(result.current.backgroundRadialGradient).toContain(glow);

    await act(async () => {
      root.style.setProperty('--app-bg-color', fallback.backgroundColor);
    });
    expect(result.current).toBe(fallback);
  }
);

it('follows live custom colors and kind, without replacing the theme for unrelated styles', async () => {
  root.className = 'custom-theme';
  root.dataset.themeKind = 'dark';
  const { result } = renderHook(useParticleTheme);
  expect(result.current).toBe(PARTICLE_THEMES.dark);

  await act(async () => {
    root.style.setProperty('--app-bg-color', '#182028');
    root.style.setProperty('--app-primary-color', '#BDBDF8');
  });
  expect(result.current).toMatchObject({ backgroundColor: '#182028', particleColor: '#BDBDF8' });
  expect(result.current.backgroundRadialGradient).toContain('rgba(189, 189, 248, 0.18)');

  const snapshot = result.current;
  await act(async () => {
    root.style.setProperty('--page-zoom', '1.2');
  });
  expect(result.current).toBe(snapshot);

  root.dataset.themeKind = 'light';
  await waitFor(() =>
    expect(result.current.backgroundRadialGradient).toContain('rgba(189, 189, 248, 0.16)')
  );
  await act(async () => {
    root.style.setProperty('--app-primary-color', '#abc');
  });
  expect(result.current).toBe(PARTICLE_THEMES.light);

  await act(async () => {
    root.className = 'green-theme';
    root.dataset.themeKind = 'dark';
    root.style.setProperty('--app-bg-color', PARTICLE_THEMES.green.backgroundColor);
    root.style.removeProperty('--app-primary-color');
  });
  expect(result.current).toBe(PARTICLE_THEMES.green);
});
