// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createClient, MatrixEvent, Room, type MatrixClient } from 'matrix-js-sdk';
import {
  createBrowserRouter,
  createHashRouter,
  RouterProvider,
  useLocation,
} from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../config/useClientConfig';
import { closeClient } from '../matrix/client/closeClient';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { getMatrixToRoomEvent } from '../matrix/matrix-to';
import { renderMatrixMention } from '../messages/html/react-custom-html-parser';
import { useHistoryStackRecorder } from '../routes/historyStack';
import { getHomeRoomPath, withSearchParam } from '../routes/pathUtils';
import { getRoomThreadExitTargetFromHistoryState } from '../routes/roomNavigateState';
import { HOVER_CARD_DELAY_MS, MessageLinkCards } from './MessageLinkCards';

const ME = '@reader:example.org';
const ROOM = '!room:example.org';
const SOURCE = '$source';
const TARGET = '$target';
const REPLY = '$reply';
const from = withSearchParam(getHomeRoomPath(ROOM), { threadId: SOURCE });

function ThreadRoute({ mx, eventId }: { mx: MatrixClient; eventId: string }) {
  useHistoryStackRecorder(undefined);
  const { search } = useLocation();
  if (new URLSearchParams(search).get('threadId') !== SOURCE) return <p>Destination thread</p>;
  return (
    <MessageLinkCards roomId={ROOM}>
      {renderMatrixMention(mx, ROOM, getMatrixToRoomEvent(ROOM, eventId), {}, 'Read update')}
    </MessageLinkCards>
  );
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

it.each([
  ['browser', TARGET, createBrowserRouter, '/chat'],
  ['hash', TARGET, createHashRouter, '#/chat'],
  ['browser', REPLY, createBrowserRouter, '/chat'],
  ['hash', REPLY, createHashRouter, '#/chat'],
] as const)(
  'opens the linked event under a %s router with a basename (%s)',
  async (_mode, eventId, makeRouter, prefix) => {
    const to = withSearchParam(getHomeRoomPath(ROOM, eventId === TARGET ? undefined : eventId), {
      threadId: TARGET,
    });
    const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
    const room = new Room(ROOM, mx, ME);
    room.updateMyMembership('join');
    mx.store.storeRoom(room);
    const root = new MatrixEvent({
      room_id: ROOM,
      event_id: TARGET,
      sender: ME,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'Target root' },
    });
    room.createThread(TARGET, root, [], false);
    room.addKnownEvent(
      new MatrixEvent({
        ...root.event,
        event_id: REPLY,
        content: {
          msgtype: 'm.text',
          body: 'Target reply',
          'm.relates_to': { rel_type: 'm.thread', event_id: TARGET },
        },
      })
    );
    window.history.replaceState(
      null,
      '',
      prefix.startsWith('#') ? `/${prefix}${from}` : `${prefix}${from}`
    );

    const router = makeRouter([{ path: '*', element: <ThreadRoute mx={mx} eventId={eventId} /> }], {
      basename: '/chat',
    });
    try {
      render(
        <MatrixClientProvider value={mx}>
          <ClientConfigProvider value={{}}>
            <RouterProvider router={router} />
          </ClientConfigProvider>
        </MatrixClientProvider>
      );
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        void act(() => {
          screen.getByRole('link', { name: 'Read update' }).focus();
          vi.advanceTimersByTime(HOVER_CARD_DELAY_MS);
        });
      } finally {
        vi.useRealTimers();
      }
      const open = screen.getByRole('link', { name: 'Open thread' });
      if (eventId === REPLY) {
        expect(screen.getByText('Target reply')).toBeTruthy();
        void act(() => {
          room.forgetKnownEvent(REPLY);
        });
        expect(screen.getByText('No reply preview available.')).toBeTruthy();
        expect(screen.queryByText('Target reply')).toBeNull();
      }
      expect(open.getAttribute('href')).toBe(`${prefix}${to}`);

      const useNativeLink = vi.fn((event: MouseEvent) => {
        const allowed = !event.defaultPrevented;
        event.preventDefault(); // Don't ask jsdom to open a new tab.
        return allowed;
      });
      window.addEventListener('click', useNativeLink, { once: true });
      fireEvent.click(open, { metaKey: true });
      expect(useNativeLink).toHaveReturnedWith(true);
      expect(screen.queryByText('Destination thread')).toBeNull();

      fireEvent.click(open);
      expect(await screen.findByText('Destination thread')).toBeTruthy();
      const { pathname, search } = router.state.location;
      expect(pathname + search).toBe(`${prefix.replace(/^#/, '')}${to}`);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(getRoomThreadExitTargetFromHistoryState(window.history.state)).toMatchObject({
        exitPath: from,
        roomId: ROOM,
        threadId: TARGET,
        useHistoryBack: true,
      });

      await act(async () => {
        await new Promise(requestAnimationFrame);
        await router.navigate(-1);
      });
      expect(await screen.findByRole('link', { name: 'Read update' })).toBeTruthy();
    } finally {
      cleanup();
      router.dispose();
      closeClient(mx);
    }
  }
);
