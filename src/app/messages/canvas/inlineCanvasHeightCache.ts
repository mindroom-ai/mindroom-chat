const MAX_REMEMBERED_HEIGHTS = 128;
const inlineCanvasHeights = new Map<string, number>();

export const inlineCanvasHeightKey = (identity: string, width?: number, raw?: boolean): string =>
  `${identity}:${width ?? 'fluid'}:${raw ? 'raw' : 'themed'}`;

export const rememberInlineCanvasHeight = (key: string, height: number): void => {
  inlineCanvasHeights.delete(key);
  inlineCanvasHeights.set(key, height);
  if (inlineCanvasHeights.size > MAX_REMEMBERED_HEIGHTS)
    inlineCanvasHeights.delete(inlineCanvasHeights.keys().next().value!);
};

export const getInlineCanvasHeight = (key: string): number | undefined => {
  const height = inlineCanvasHeights.get(key);
  if (height !== undefined) rememberInlineCanvasHeight(key, height);
  return height;
};

export const clearInlineCanvasHeightCache = (): void => inlineCanvasHeights.clear();
