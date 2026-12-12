import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import { ClientEvent, SyncState, ThreadEvent, type Room } from 'matrix-js-sdk';
import { useInitializeOpenThread } from './useInitializeOpenThread';

const makeThread = (id: string) => ({ id, initialize: vi.fn() });

const makeRoom = (threads: Record<string, ReturnType<typeof makeThread>>) => {
  return Object.assign(new EventEmitter(), {
    client: new EventEmitter(),
    getThread: (id: string) => threads[id] ?? null,
  });
};

const render = (room: unknown, threadId: string | undefined): ReactTestRenderer => {
  function Probe() {
    useInitializeOpenThread(room as Room, threadId);
    return null;
  }
  let renderer: ReactTestRenderer | undefined;
  act(() => {
    renderer = create(React.createElement(Probe));
  });
  return renderer as ReactTestRenderer;
};

describe('useInitializeOpenThread', () => {
  it('initializes the open thread when its model already exists', () => {
    const thread = makeThread('$root');
    const renderer = render(makeRoom({ $root: thread }), '$root');
    expect(thread.initialize).toHaveBeenCalledTimes(1);
    act(() => renderer.unmount());
  });

  it("initializes the open thread's model when the SDK creates it later, and no other", () => {
    const threads: Record<string, ReturnType<typeof makeThread>> = {};
    const room = makeRoom(threads);
    const renderer = render(room, '$root');
    const other = makeThread('$other');
    const created = makeThread('$root');
    act(() => {
      room.emit(ThreadEvent.New, other, false);
      room.emit(ThreadEvent.New, created, false);
    });
    expect(other.initialize).not.toHaveBeenCalled();
    expect(created.initialize).toHaveBeenCalledTimes(1);

    act(() => renderer.unmount());
    expect(room.listenerCount(ThreadEvent.New)).toBe(0);
  });

  it.each([SyncState.Reconnecting, SyncState.Error])(
    'retries an offline open when sync resumes from %s and unsubscribes on unmount',
    async (previous) => {
      const thread = makeThread('$root');
      thread.initialize.mockRejectedValueOnce(new Error('Offline'));
      const room = makeRoom({ $root: thread });
      const renderer = render(room, '$root');
      try {
        expect(thread.initialize).toHaveBeenCalledTimes(1);
        await act(async () => {
          room.client.emit(ClientEvent.Sync, previous, SyncState.Syncing);
        });
        expect(thread.initialize).toHaveBeenCalledTimes(1);

        act(() => {
          room.client.emit(ClientEvent.Sync, SyncState.Syncing, previous);
        });
        expect(thread.initialize).toHaveBeenCalledTimes(2);

        act(() => {
          room.client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
        });
        expect(thread.initialize).toHaveBeenCalledTimes(2);
      } finally {
        act(() => renderer.unmount());
      }
      expect(room.client.listenerCount(ClientEvent.Sync)).toBe(0);
    }
  );

  it('does nothing without an open thread', () => {
    const room = makeRoom({});
    const renderer = render(room, undefined);
    expect(room.listenerCount(ThreadEvent.New)).toBe(0);
    expect(room.client.listenerCount(ClientEvent.Sync)).toBe(0);
    act(() => renderer.unmount());
  });
});
