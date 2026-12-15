// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { MatrixEvent, RoomStateEvent } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { StateEvent } from '../../matrix/types/room';
import { setup, WRITER } from './test-utils/checkpointFixtures';
import { ThreadRoomAvatar } from './ThreadRoomAvatar';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('loads the DM menu avatar on visibility and follows partner changes', () => {
  let reveal: (() => void) | undefined;
  class Observer {
    constructor(private readonly report: (entries: Partial<IntersectionObserverEntry>[]) => void) {}

    observe(target: Element) {
      reveal = () => this.report([{ target, isIntersecting: true }]);
    }

    unobserve = vi.fn();
    disconnect = vi.fn();
  }
  vi.stubGlobal('IntersectionObserver', Observer);
  const room = setup();
  const mx = room.client;
  mx.reEmitter.reEmit(room.currentState, [RoomStateEvent.Events]);
  const partnerAvatar = (id: string) =>
    room.currentState.setStateEvents([
      new MatrixEvent({
        event_id: `$${id}`,
        room_id: room.roomId,
        sender: WRITER,
        type: StateEvent.RoomMember,
        state_key: WRITER,
        content: { membership: 'join', avatar_url: `mxc://example.org/${id}` },
      }),
    ]);
  partnerAvatar('before');
  const { container } = render(
    <MatrixClientProvider value={mx}>
      <ThreadRoomAvatar item={{ room, kind: 'dm', name: 'Writer' }} />
    </MatrixClientProvider>
  );
  const image = () => container.querySelector('img');
  expect(image()).toBeNull();
  expect(container.textContent).toBe('W');
  act(() => reveal?.());
  expect(image()?.getAttribute('src')).toContain('/example.org/before?');
  act(() => partnerAvatar('after'));
  expect(image()?.getAttribute('src')).toContain('/example.org/after?');
});
