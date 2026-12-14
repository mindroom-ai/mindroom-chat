// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import i18next from 'i18next';
import { KnownMembership, MatrixEvent, RoomEvent, type IEvent } from 'matrix-js-sdk';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import ar from '../../i18n/locales/additions/ar.json';
import { mergeSameIdEventRevision } from '../../matrix/eventRevision';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { readForwardSourceRef, type ForwardSourceRef } from '../../matrix/protocol/forwardSource';
import { withRoomThreadExitTargetState } from '../../routes/roomNavigateState';
import { getHomeRoomPath } from '../../routes/pathUtils';
import { makeUiEvent, makeUiRoom, roomId } from '../../ui-actions/testUtils';
import { ForwardSourceLabel } from './ForwardSourceLabel';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ref = { room_id: roomId, event_id: '$source', thread_root_id: '$origin' };

function renderLabel(
  source: ForwardSourceRef,
  membership: KnownMembership = KnownMembership.Join,
  initialEntries: NonNullable<Parameters<typeof createMemoryRouter>[1]>['initialEntries'] = [
    getHomeRoomPath(roomId),
  ]
) {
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
    { initialEntries }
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
  const standalone = renderLabel({
    room_id: room.roomId,
    event_id: '$source',
  });
  fireEvent.click(screen.getByRole('button'));
  expect(standalone.router.state.location).toMatchObject({
    pathname: getHomeRoomPath(roomId, '$source'),
    search: '?focusEvent=1',
  });
  const redaction = new MatrixEvent({ type: 'm.room.redaction', redacts: '$source' });
  const original = makeUiEvent(
    {},
    { event_id: '$source', unsigned: { redacted_because: redaction.event } }
  );
  vi.spyOn(standalone.room, 'findEventById').mockReturnValue(original);
  await act(() => standalone.room.emit(RoomEvent.Redaction, redaction, standalone.room));
  expect(standalone.container.textContent).toBe('Forwarded messageIndependent copy');
  expect(standalone.container.querySelector('[title],button')).toBeNull();
});

it('drops the link when a cached revision redacts the locally held source in place', async () => {
  const { room } = renderLabel(ref);
  const original = makeUiEvent({}, { event_id: '$source' });
  act(() => {
    room.addKnownEvent(original);
  });
  expect(screen.getByRole('button', { name: /^Forwarded from/ })).toBeTruthy();

  const redaction: IEvent = {
    event_id: '$redaction',
    room_id: room.roomId,
    sender: '@moderator:example.org',
    origin_server_ts: 100_001,
    type: 'm.room.redaction',
    redacts: '$source',
    content: {},
    unsigned: {},
  };
  await act(async () => {
    mergeSameIdEventRevision({
      room,
      liveEvent: original,
      rawEvent: { ...original.event, unsigned: { redacted_because: redaction } },
      mapEvent: (raw) => new MatrixEvent(raw),
    });
    await Promise.resolve();
  });
  expect(original.isRedacted()).toBe(true);
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.getByText('Forwarded message')).toBeTruthy();
});

it('drops the link when an already redacted source is added to the timeline', async () => {
  const { room } = renderLabel(ref);
  expect(screen.getByRole('button')).toBeTruthy();
  const redaction = new MatrixEvent({ type: 'm.room.redaction', redacts: '$source' });
  const original = makeUiEvent(
    {},
    { event_id: '$source', content: {}, unsigned: { redacted_because: redaction.event } }
  );
  await act(() => room.addLiveEvents([original], { addToState: false }));
  expect(room.findEventById('$source')).toBe(original);
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.getByText('Forwarded message')).toBeTruthy();
});

it('renders the Arabic room name in a bdi without hidden controls in copied text', async () => {
  i18next.addResourceBundle('ar', 'translation', ar);
  await i18next.changeLanguage('ar');
  try {
    renderLabel(ref);
    const link = screen.getByRole('button', { name: /^تمت إعادة التوجيه من/ });
    expect(link.querySelector('bdi')?.textContent).toBe('المخطط A<U+202E>');
    expect(link.textContent).not.toMatch(/[\u2068\u2069]/u);
  } finally {
    cleanup();
    await i18next.changeLanguage('en');
    i18next.removeResourceBundle('ar', 'translation');
  }
});

it('replaces a thread opened from All Threads, keeping its exit target on the source thread', () => {
  const origin = { roomId, threadId: '$current', exitPath: '/threads/', returnToOrigin: true };
  const { router } = renderLabel(ref, KnownMembership.Join, [
    {
      pathname: getHomeRoomPath(roomId),
      search: '?threadId=%24current',
      state: withRoomThreadExitTargetState(null, origin),
    },
  ]);
  fireEvent.click(screen.getByRole('button', { name: /^Forwarded from/ }));
  expect(router.state.historyAction).toBe('REPLACE');
  expect(router.state.location.state).toEqual(
    withRoomThreadExitTargetState(null, {
      ...origin,
      threadId: '$origin',
      useHistoryBack: true,
    })
  );
});

it.each([undefined, '$origin'])(
  'reopens the already routed source within the same view (thread: %s)',
  (threadId) => {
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
    act(() => frame.mock.calls.slice().forEach(([callback]) => callback(0)));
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
