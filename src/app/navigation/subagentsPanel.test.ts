import { createStore } from 'jotai';
import { describe, expect, it } from 'vitest';
import { openJobPanel, pendingRoomDestinationAtom } from './destinationContext';
import { subagentsPanelAtom } from './subagentsPanel';

const ROOM = '!room:example.org';

describe('Sub-agents handoff', () => {
  it.each([undefined, null, '$thread'])(
    'hands off exactly the conversation %s without taking the open panel',
    (threadId) => {
      const store = createStore();
      const current = { roomId: '!other:example.org', run: 'existing' };
      store.set(subagentsPanelAtom, current);

      openJobPanel(store, 'subagents', ROOM, threadId, 'target', 'presentation');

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
