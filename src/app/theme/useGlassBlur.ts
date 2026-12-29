import { useLayoutEffect } from 'react';
import { GLASS_BLUR_DEFAULT, sanitizeGlassBlur, settingsAtom } from '../preferences/settings';
import { useSetting } from '../preferences/useSetting';
import { setLiquidGlassBlurScale } from '../ui/glass/liquid/liquidGlass';
import { GLASS_BLUR_SCALE_VAR } from '../ui/styles/glassBlur';

export const applyGlassBlur = (doc: Document, glassBlur: number): void => {
  const scale = sanitizeGlassBlur(glassBlur) / GLASS_BLUR_DEFAULT;
  const { style } = doc.documentElement;
  if (scale === 1) style.removeProperty(GLASS_BLUR_SCALE_VAR);
  else style.setProperty(GLASS_BLUR_SCALE_VAR, String(scale));
  setLiquidGlassBlurScale(doc, scale);
};

export const useGlassBlur = (): void => {
  const [glassBlur] = useSetting(settingsAtom, 'glassBlur');
  useLayoutEffect(() => applyGlassBlur(document, glassBlur), [glassBlur]);
  useLayoutEffect(() => () => applyGlassBlur(document, GLASS_BLUR_DEFAULT), []);
};
