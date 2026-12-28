import { createStore } from 'jotai';
import { describe, expect, it } from 'vitest';
import { openJobPanel, pendingRoomDestinationAtom } from './destinationContext';
import { subagentsPanelAtom } from './subagentsPanel';

const ROOM = '!room:example.org';
const RUN = 'wf-11111111111111111111111111111111';

describe.each(['subagents', 'workflow'] as const)('openJobPanel(%s)', (id) => {
  it.each([undefined, null, '$thread'])('hands off exactly the conversation %s', (threadId) => {
    const store = createStore();
    const existing = { roomId: '!other:example.org', run: 'existing' };
    store.set(subagentsPanelAtom, existing);

    openJobPanel(store, id, ROOM, threadId, RUN, 'presentation');
    const first = store.get(pendingRoomDestinationAtom);
    expect(first).toEqual({ roomId: ROOM, id, threadId, request: RUN, mode: 'presentation' });
    openJobPanel(store, id, ROOM, threadId, RUN, 'presentation');
    const second = store.get(pendingRoomDestinationAtom);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(store.get(subagentsPanelAtom)).toBe(existing);
  });
});
