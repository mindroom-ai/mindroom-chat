import type { KeyboardEvent } from 'react';
import { isComposingKey } from '../../lib/keyboard';
import { documentIsRightToLeft } from '../../ui/directional';

export function lateralStep(key: string): number {
  if (key !== 'ArrowLeft' && key !== 'ArrowRight') return 0;
  return (key === 'ArrowRight' ? 1 : -1) * (documentIsRightToLeft() ? -1 : 1);
}

export function rovingHorizontalIndex(
  event: KeyboardEvent,
  index: number,
  count: number
): number | undefined {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || isComposingKey(event))
    return undefined;
  if (event.key === 'Home') return 0;
  if (event.key === 'End') return count - 1;
  const step = lateralStep(event.key);
  return step ? (index + step + count) % count : undefined;
}
