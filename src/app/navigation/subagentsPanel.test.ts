import { createStore } from 'jotai';
import { describe, expect, it } from 'vitest';
import { pendingRoomDestinationAtom } from './destinationContext';
import { openSubagentsPanel, subagentsPanelAtom } from './subagentsPanel';

const ROOM = '!room:example.org';

describe('openSubagentsPanel', () => {
  it.each([undefined, null, '$thread'])(
    'hands off exactly the conversation %s without taking the open panel',
    (threadId) => {
      const store = createStore();
      const current = { roomId: '!other:example.org', run: 'existing' };
      store.set(subagentsPanelAtom, current);

      openSubagentsPanel(store, ROOM, threadId, 'target', 'presentation');

      expect(store.get(subagentsPanelAtom)).toBe(current);
      expect(store.get(pendingRoomDestinationAtom)).toEqual({
        roomId: ROOM,
        id: 'subagents',
        ...(threadId === undefined ? {} : { threadId }),
        request: 'target',
        mode: 'presentation',
      });
    }
  );
});
