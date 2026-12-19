import type { KeyboardEvent } from 'react';

/** Holding Enter must not activate another button after the first press moves focus. */
export function preventRepeatedEnterActivation(event: KeyboardEvent): void {
  if (event.repeat && event.key === 'Enter') event.preventDefault();
}
