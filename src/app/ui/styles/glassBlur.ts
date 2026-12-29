export const GLASS_BLUR_SCALE_VAR = '--glass-blur-scale';

export const scaledBlur = (radius: string): string =>
  `blur(calc(${radius} * var(${GLASS_BLUR_SCALE_VAR}, 1)))`;

export const scaledBackdropBlur = (radius: string, suffix?: string) => {
  const filter = suffix ? `${scaledBlur(radius)} ${suffix}` : scaledBlur(radius);
  return { backdropFilter: filter, WebkitBackdropFilter: filter };
};
