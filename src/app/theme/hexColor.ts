/** Channels of an opaque #RRGGBB palette color. */
export const hexRgb = (hex: string): number[] =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
export const relativeLuminance = (hex: string): number =>
  hexRgb(hex).reduce((sum, byte, i) => {
    const s = byte / 255;
    const linear = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    return sum + linear * ([0.2126, 0.7152, 0.0722][i] ?? 0);
  }, 0);
