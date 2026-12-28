import { act, create } from 'react-test-renderer';
import { describe, expect, it } from 'vitest';
import { createStore, Provider } from 'jotai';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { roomToUnreadAtom } from '../../matrix/state/roomToUnread';
import { archivedRoomsAtom } from '../../matrix/state/archivedRooms';
import { useSpaceRailUnread } from './spaceRailRooms';

const SPACE = '!garden';

describe('a space on the rail', () => {
  it('counts only the rooms its page lists, not the archived ones', () => {
    const store = createStore();
    store.set(roomToParentsAtom, {
      type: 'INITIALIZE',
      roomToParents: new Map([
        ['!seedlings', new Set([SPACE])],
        ['!old-harvest', new Set([SPACE])],
      ]),
    });
    store.set(roomToUnreadAtom, {
      type: 'RESET',
      unreadInfos: [
        { roomId: '!seedlings', total: 2, highlight: 0 },
        { roomId: '!old-harvest', total: 5, highlight: 1 },
      ],
    });
    store.set(archivedRoomsAtom, new Set(['!old-harvest']));
    let seen: ReturnType<typeof useSpaceRailUnread> | undefined;
    function Probe() {
      seen = useSpaceRailUnread(SPACE);
      return null;
    }

    act(() => {
      create(
        <Provider store={store}>
          <Probe />
        </Provider>
      );
    });

    expect(seen).toMatchObject({ total: 2, highlight: 0 });
  });
});
