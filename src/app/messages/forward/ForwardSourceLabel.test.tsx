// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { KnownMembership, MatrixEvent, RoomEvent } from 'matrix-js-sdk';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { readForwardSourceRef, type ForwardSourceRef } from '../../matrix/protocol/forwardSource';
import { getHomeRoomPath } from '../../routes/pathUtils';
import { makeUiEvent, makeUiRoom, roomId } from '../../ui-actions/testUtils';
import { ForwardSourceLabel } from './ForwardSourceLabel';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ref = { room_id: roomId, event_id: '$source', thread_root_id: '$origin' };

function renderLabel(source: ForwardSourceRef, membership: KnownMembership = KnownMembership.Join) {
  const { mx, room } = makeUiRoom();
  room.name = 'المخطط A\u202e';
  const getMembership = vi.spyOn(room, 'getMyMembership').mockReturnValue(membership);
  vi.spyOn(mx, 'getRoom').mockReturnValue(room);
  const router = createMemoryRouter(
    [
      {
        path: '/home/:roomIdOrAlias/:eventId?',
        element: (
          <MatrixClientProvider value={mx}>
            <ForwardSourceLabel source={source} />
            <blockquote>Independent copy</blockquote>
          </MatrixClientProvider>
        ),
      },
    ],
    { initialEntries: [getHomeRoomPath(roomId)] }
  );
  const view = render(<RouterProvider router={router} />);
  const changeMembership = async (next: KnownMembership) => {
    getMembership.mockReturnValue(next);
    await act(() => mx.emit(RoomEvent.MyMembership, room, next));
  };
  return { ...view, router, room, changeMembership };
}

it('uses joined membership and local room names, even before the source event is loaded', async () => {
  const { container, router, changeMembership } = renderLabel(ref, KnownMembership.Invite);
  const link = () => screen.getByRole('button', { name: 'Forwarded from المخطط A<U+202E>' });
  expect(container.textContent).toBe('Forwarded messageIndependent copy');
  expect(container.querySelector('[title],button')).toBeNull();
  await changeMembership(KnownMembership.Join);
  expect(link().querySelector('bdi')?.textContent).toBe('المخطط A<U+202E>');
  fireEvent.click(link());
  expect(router.state.location).toMatchObject({
    pathname: getHomeRoomPath(roomId, '$source'),
    search: '?threadId=%24origin',
  });
  await changeMembership(KnownMembership.Leave);
  expect(container.textContent).toBe('Forwarded messageIndependent copy');
  expect(container.querySelector('[title],button')).toBeNull();
});

it('opens the exact thread root or a standalone message and degrades a known redaction', async () => {
  const { router, room, unmount } = renderLabel({ ...ref, thread_root_id: '$source' });
  fireEvent.click(screen.getByRole('button'));
  expect(router.state.location).toMatchObject({
    pathname: getHomeRoomPath(roomId, '$source'),
    search: '?threadId=%24source',
  });
  unmount();
  const { container, router: standaloneRouter, room: standaloneRoom } = renderLabel({
    room_id: room.roomId,
    event_id: '$source',
  });
  fireEvent.click(screen.getByRole('button'));
  expect(standaloneRouter.state.location).toMatchObject({
    pathname: getHomeRoomPath(roomId, '$source'),
    search: '?focusEvent=1',
  });
  const redaction = new MatrixEvent({ type: 'm.room.redaction', redacts: '$source' });
  const original = makeUiEvent(
    {},
    { event_id: '$source', unsigned: { redacted_because: redaction.event } }
  );
  vi.spyOn(standaloneRoom, 'findEventById').mockReturnValue(original);
  await act(() => standaloneRoom.emit(RoomEvent.Redaction, redaction, standaloneRoom));
  expect(container.textContent).toBe('Forwarded messageIndependent copy');
  expect(container.querySelector('[title],button')).toBeNull();
});

it.each([undefined, '$origin'])(
  'reopens the already routed source within the same view (thread: %s)',
  async (threadId) => {
    const { router } = renderLabel({ ...ref, thread_root_id: threadId });
    const link = () => screen.getByRole('button', { name: /^Forwarded from/ });
    fireEvent.click(link());
    const permalink = router.state.location;
    const state: unknown = permalink.state;
    expect(permalink.pathname).toBe(getHomeRoomPath(roomId, '$source'));

    const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
    fireEvent.click(link());
    expect(router.state.historyAction).toBe('REPLACE');
    expect(router.state.location).toMatchObject({
      pathname: getHomeRoomPath(roomId),
      search: threadId ? '?threadId=%24origin' : '',
      state,
    });
    await act(() => frame.mock.calls[0]?.[0](0));
    expect(router.state.historyAction).toBe('REPLACE');
    expect(router.state.location).toMatchObject({
      pathname: permalink.pathname,
      search: permalink.search,
      state,
    });
  }
);

it('accepts only room and confirmed event identifiers and projects only the source fields', () => {
  expect(
    readForwardSourceRef({ ...ref, room_name: 'Spoofed', sender: '@sample:example.org' })
  ).toEqual(ref);
  for (const raw of [
    null,
    [],
    { ...ref, room_id: '#alias:example.org' },
    { ...ref, room_id: '!bad\0' },
    { ...ref, event_id: '$' },
    { ...ref, event_id: '$\ud800' },
    { ...ref, thread_root_id: '~pending' },
  ]) {
    expect(readForwardSourceRef(raw)).toBeUndefined();
  }
});
