// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { createClient } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { useMediaEditScope } from './mediaEditScope';

it('reports outstanding saves independently of the active editor, until they finish or leave the thread', () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: '@me:example.org' });
  const retainRow = () => () => undefined;
  const { result, rerender } = renderHook(
    ({ threadId }) => useMediaEditScope(mx, undefined, threadId, retainRow),
    { initialProps: { threadId: '$first' } }
  );
  expect(result.current.hasPendingSaves).toBe(false);
  const { scope } = result.current;
  const begin = (id: string) => {
    let save!: ReturnType<typeof scope.beginSave>;
    act(() => {
      save = scope.beginSave(id);
    });
    return save;
  };
  const first = begin('$photo');
  const second = begin('$file');
  expect(result.current.scope).toBe(scope);
  expect(result.current.hasPendingSaves).toBe(true);

  act(first.finish);
  expect(result.current.hasPendingSaves).toBe(true);
  rerender({ threadId: '$second' });
  expect(second.signal.aborted).toBe(true);
  expect(result.current.hasPendingSaves).toBe(false);

  const current = begin('$file');
  act(second.finish);
  expect(result.current.hasPendingSaves).toBe(true);
  act(current.finish);
  expect(result.current.hasPendingSaves).toBe(false);
});
