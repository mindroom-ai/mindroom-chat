import { createStore } from 'jotai';
import { expect, it } from 'vitest';
import { openJobPanel, pendingRoomDestinationAtom } from './destinationContext';
import { subagentsPanelAtom } from './subagentsPanel';

it('publishes a fresh wildcard workflow request without touching the open Sub-agents panel', () => {
  const store = createStore();
  const existing = { roomId: '!other:example.org', run: 'existing' };
  store.set(subagentsPanelAtom, existing);

  const roomId = '!room:example.org';
  const run = 'wf-11111111111111111111111111111111';
  openJobPanel(store, 'workflow', roomId, undefined, run, 'presentation');
  const first = store.get(pendingRoomDestinationAtom);
  expect(first).toEqual({ roomId, id: 'workflow', request: run, mode: 'presentation' });
  openJobPanel(store, 'workflow', roomId, undefined, run, 'presentation');
  const second = store.get(pendingRoomDestinationAtom);
  expect(second).toEqual(first);
  expect(second).not.toBe(first);
  expect(store.get(subagentsPanelAtom)).toBe(existing);
});
