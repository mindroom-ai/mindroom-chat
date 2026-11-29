// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import type { MatrixClient } from 'matrix-js-sdk';
import { useEffect, useLayoutEffect, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useLoadedRoomMembers } from '../../matrix/hooks/useLoadedRoomMembers';
import { useVisibleThreadMembers } from './useVisibleThreadMembers';

vi.mock('../../matrix/hooks/useLoadedRoomMembers', () => ({
  useLoadedRoomMembers: vi.fn(() => 0),
}));
afterEach(cleanup);

const roomId = '!room:example.org';
type CardProps = { onRoomMounted: ReturnType<typeof useVisibleThreadMembers>['onRoomMounted'] };

function Card({ onRoomMounted }: CardProps) {
  useEffect(() => onRoomMounted(roomId), [onRoomMounted]);
  return null;
}

it.each([false, true])(
  'only commits changes to the hydrated room set (StrictMode: %s)',
  async (mode) => {
    const commits: ReadonlyArray<string>[] = [];
    const mx = {} as MatrixClient;
    const steps = [[], ['$row0'], ['$row0', '$row1'], ['$row0'], ['$row2'], []];
    function Cards({ onRoomMounted }: CardProps) {
      const [step, setStep] = useState(0);
      return (
        <>
          <button type="button" onClick={() => setStep((n) => n + 1)}>
            Next
          </button>
          {steps[step]?.map((id) => (
            <Card key={id} onRoomMounted={onRoomMounted} />
          ))}
        </>
      );
    }
    function Parent() {
      const { onRoomMounted } = useVisibleThreadMembers({
        mx,
        rooms: [],
        activeRoomIds: [],
        paused: false,
        hydrateForSearch: false,
      });
      useLayoutEffect(() => {
        commits.push(vi.mocked(useLoadedRoomMembers).mock.lastCall![1]);
      });
      return <Cards onRoomMounted={onRoomMounted} />;
    }

    const { getByRole } = render(<Parent />, { reactStrictMode: mode });
    expect(commits.at(-1)).toEqual([]);
    commits.length = 0;
    const button = getByRole('button', { name: 'Next' });
    const next = () =>
      act(async () => {
        fireEvent.click(button);
      });
    await next(); // First card adds the room.
    expect(commits).toEqual([[roomId]]);
    for (const step of ['second card mounts', 'second card unmounts', 'same-commit card swap']) {
      await next();
      expect(commits, step).toEqual([[roomId]]);
    }
    await next(); // Last card removes the room.
    expect(commits).toEqual([[roomId], []]);
  }
);
