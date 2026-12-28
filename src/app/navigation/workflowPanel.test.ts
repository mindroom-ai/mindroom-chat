import { createStore } from 'jotai';
import { describe, expect, it } from 'vitest';
import { pendingRoomDestinationAtom } from './destinationContext';
import { openWorkflowRunPanel } from './workflowPanel';

const ROOM = '!room:example.org';
const RUN = 'wf-11111111111111111111111111111111';
const THREAD = '$thread-1';

describe('workflowPanel navigation state', () => {
  it('hands the run, thread and mode to the owning room', () => {
    const store = createStore();
    openWorkflowRunPanel(store, ROOM, RUN, THREAD, 'presentation');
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
    openWorkflowRunPanel(store, ROOM, RUN, null);
    const first = store.get(pendingRoomDestinationAtom);
    openWorkflowRunPanel(store, ROOM, RUN, null);
    const second = store.get(pendingRoomDestinationAtom);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });
});
