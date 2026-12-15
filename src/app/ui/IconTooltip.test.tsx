// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { Text } from 'folds';
import { afterEach, expect, it, vi } from 'vitest';
import { IconTooltip } from './IconTooltip';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it.each([
  { options: {}, expectedSize: 'T300' },
  { options: { size: 'T200' }, expectedSize: 'T200' },
] as const)('renders the label in $expectedSize', ({ options, expectedSize }) => {
  vi.useFakeTimers();
  const view = render(
    <>
      <IconTooltip label="Open notes" {...options}>
        {(ref) => <button ref={ref}>Notes</button>}
      </IconTooltip>
      <Text size={expectedSize}>Reference</Text>
    </>
  );

  fireEvent.mouseEnter(view.getByRole('button', { name: 'Notes' }));
  act(() => {
    vi.runAllTimers();
  });
  expect(view.getByText('Open notes').className).toBe(view.getByText('Reference').className);
});
