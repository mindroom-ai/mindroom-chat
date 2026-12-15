// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { PropsWithChildren } from 'react';
import { expect, it, vi } from 'vitest';
import {
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
} from '../cross-room/crossRoomThreadIndex';
import { usePausableCrossRoomThreadIndex } from './usePausableCrossRoomThreadIndex';

it('detaches while paused and reads the newest snapshot on resume or client switch', () => {
  const store = createStore();
  const wrapper = ({ children }: PropsWithChildren) => (
    <Provider store={store}>{children}</Provider>
  );
  const update = (version: number) => {
    const snapshot = { ...emptyCrossRoomThreadIndexSnapshot(), version, bootstrapped: true };
    act(() => store.set(crossRoomThreadIndexAtom, snapshot));
    return snapshot;
  };
  const client = {};
  const initial = update(1);
  const render = vi.fn();
  const { result, rerender } = renderHook(
    ({ paused, sessionKey }) => {
      const snapshot = usePausableCrossRoomThreadIndex(paused, sessionKey);
      render();
      return snapshot;
    },
    { wrapper, initialProps: { paused: false, sessionKey: client } }
  );
  expect(result.current).toBe(initial);
  const live = update(2);
  expect(result.current).toBe(live);

  const parked = result.current;
  rerender({ paused: true, sessionKey: client });
  render.mockClear();
  const latest = update(3);
  expect(result.current).toBe(parked);
  expect(render).not.toHaveBeenCalled();
  rerender({ paused: false, sessionKey: client });
  expect(result.current).toBe(latest);

  rerender({ paused: true, sessionKey: client });
  const replacement = update(4);
  rerender({ paused: true, sessionKey: {} });
  expect(result.current).toBe(replacement);
  update(5);
  expect(result.current).toBe(replacement);
});
