export const ACTION_TOUCH_ROW_GAP = '12px';

// With a 1px coarse-pointer border, half the row gap extends 6px past the border edge,
// giving a 32px button a 44px hit area.
export const actionTouchBlockReach = (borderWidth: string): string =>
  `calc(${ACTION_TOUCH_ROW_GAP} / 2 + ${borderWidth})`;
