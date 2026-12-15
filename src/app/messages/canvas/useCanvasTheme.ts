import { useEffect, useState } from 'react';
import { subscribeAppliedTheme } from '../../theme/appliedThemeListeners';
import { useTheme, type ThemeKind } from '../../theme/useTheme';
import { readCanvasTheme } from './canvasTheme';

export function useCanvasTheme() {
  const { kind: colorScheme } = useTheme();
  const [theme, setTheme] = useState(() => readCanvasTheme(colorScheme));
  useEffect(() => {
    let frame = 0;
    const refresh = (kind: ThemeKind) => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setTheme(readCanvasTheme(kind)));
    };
    const unsubscribe = subscribeAppliedTheme(refresh);
    // Read after the app has applied the current theme to the document.
    refresh(colorScheme);
    return () => {
      unsubscribe();
      cancelAnimationFrame(frame);
    };
  }, [colorScheme]);
  return { colorScheme, theme } as const;
}
