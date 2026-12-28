import { createStore } from 'jotai';
import { describe, expect, it } from 'vitest';
import { openJobPanel, pendingRoomDestinationAtom } from './destinationContext';

const ROOM = '!room:example.org';
const RUN = 'wf-11111111111111111111111111111111';
const THREAD = '$thread-1';

describe('workflowPanel navigation state', () => {
  it('hands the run, thread and mode to the owning room', () => {
    const store = createStore();
    openJobPanel(store, 'workflow', ROOM, THREAD, RUN, 'presentation');
    expect(store.get(pendingRoomDestinationAtom)).toEqual({
      roomId: ROOM,
      id: 'workflow',
      request: RUN,
      threadId: THREAD,
      mode: 'presentation',
    });
  });

  it('produces a fresh object on every opening so subscriptions always fire', () => {
    const store = createStore();
    openJobPanel(store, 'workflow', ROOM, null, RUN);
    const first = store.get(pendingRoomDestinationAtom);
    openJobPanel(store, 'workflow', ROOM, null, RUN);
    const second = store.get(pendingRoomDestinationAtom);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });
});
