import { useEffect, useState } from 'react';
import {
  ALL_THEME_NAMES,
  CUSTOM_THEME_ID,
  LIGHT_THEME_NAMES,
  type ThemeName,
} from '../../preferences/themeNames';
import {
  PARTICLE_THEMES,
  buildParticleTheme,
  isHexRgb,
  type ParticleTheme,
} from './particleBackgroundTheme';

const DARK_SCHEME_QUERY = '(prefers-color-scheme: dark)';

export const resolveParticleThemeName = (): ThemeName => {
  if (typeof document === 'undefined') return 'dark';

  const { classList } = document.documentElement;
  const activeTheme = ALL_THEME_NAMES.find((name) => classList.contains(`${name}-theme`));
  if (activeTheme) return activeTheme;

  const prefersDark =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(DARK_SCHEME_QUERY).matches;
  return prefersDark ? 'dark' : 'light';
};

const resolveParticleTheme = (): ParticleTheme => {
  const root = typeof document === 'undefined' ? undefined : document.documentElement;
  const bg = root?.style.getPropertyValue('--app-bg-color') ?? '';
  if (!root?.classList.contains(CUSTOM_THEME_ID)) {
    const name = resolveParticleThemeName();
    const fallback = PARTICLE_THEMES[name];
    if (!isHexRgb(bg) || bg === fallback.backgroundColor) return fallback;
    const isLight = LIGHT_THEME_NAMES.some((light) => light === name);
    return buildParticleTheme(bg, fallback.particleColor, isLight);
  }
  const primary = root.style.getPropertyValue('--app-primary-color');
  const isLight = root.dataset.themeKind !== 'dark';
  return isHexRgb(bg) && isHexRgb(primary)
    ? buildParticleTheme(bg, primary, isLight)
    : PARTICLE_THEMES[isLight ? 'light' : 'dark'];
};

export const useParticleTheme = (): ParticleTheme => {
  const [theme, setTheme] = useState(resolveParticleTheme);

  useEffect(() => {
    const syncTheme = () => {
      const next = resolveParticleTheme();
      setTheme((current) =>
        current.backgroundColor === next.backgroundColor &&
        current.particleColor === next.particleColor &&
        current.backgroundRadialGradient === next.backgroundRadialGradient
          ? current
          : next
      );
    };
    // Catch a theme class or scheme change that landed between initial render and effect.
    syncTheme();

    let observer: MutationObserver | undefined;
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined') {
      observer = new MutationObserver(syncTheme);
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme-kind'],
      });
    }

    const mediaQuery =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia(DARK_SCHEME_QUERY)
        : undefined;
    mediaQuery?.addEventListener?.('change', syncTheme);

    return () => {
      observer?.disconnect();
      mediaQuery?.removeEventListener?.('change', syncTheme);
    };
  }, []);

  return theme;
};
