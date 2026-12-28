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
import { useMentionClickHandler } from '../messages/useMentionClickHandler';
import {
  renderMatrixMention,
  renderTextWithLatex,
} from '../messages/html/react-custom-html-parser';
import { useHistoryStackRecorder } from '../routes/historyStack';
import { getHomeRoomPath, withSearchParam } from '../routes/pathUtils';
import { getRoomThreadExitTargetFromHistoryState } from '../routes/roomNavigateState';
import { HOVER_CARD_DELAY_MS, MessageLinkCards } from './MessageLinkCards';

const ME = '@reader:example.org';
const LEGACY_ROOM = '!room:example.org';
const V12_ROOM = `!${'Ab_-'.repeat(10)}AbQ`;
const SOURCE = '$source';
const TARGET = '$TargetReference0001';
const REPLY = '$ReplyReference00001';

function ThreadRoute({
  mx,
  roomId,
  eventId,
  raw,
}: {
  mx: MatrixClient;
  roomId: string;
  eventId: string;
  raw: boolean;
}) {
  const handleMentionClick = useMentionClickHandler(roomId);
  useHistoryStackRecorder(undefined);
  const { search } = useLocation();
  if (new URLSearchParams(search).get('threadId') !== SOURCE) return <p>Destination thread</p>;
  return (
    <MessageLinkCards roomId={roomId}>
      {raw
        ? renderTextWithLatex(eventId, {
            matrixReferences: { client: mx, roomId, handleMentionClick },
          })
        : renderMatrixMention(mx, roomId, getMatrixToRoomEvent(roomId, eventId), {}, 'Read update')}
    </MessageLinkCards>
  );
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

it.each([
  ['browser', TARGET, createBrowserRouter, '/chat', false],
  ['hash', TARGET, createHashRouter, '#/chat', false],
  ['browser', REPLY, createBrowserRouter, '/chat', false],
  ['hash', REPLY, createHashRouter, '#/chat', false],
  ['raw thread', TARGET, createBrowserRouter, '/chat', true],
  ['raw reply', REPLY, createHashRouter, '#/chat', true],
] as const)(
  'opens the linked event under a %s router with a basename (%s)',
  async (_mode, eventId, makeRouter, prefix, raw) => {
    const roomId = raw ? V12_ROOM : LEGACY_ROOM;
    const from = withSearchParam(getHomeRoomPath(roomId), { threadId: SOURCE });
    const to = withSearchParam(getHomeRoomPath(roomId, eventId === TARGET ? undefined : eventId), {
      threadId: TARGET,
    });
    const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
    const room = new Room(roomId, mx, ME);
    room.name = 'The room';
    room.updateMyMembership('join');
    mx.store.storeRoom(room);
    const root = new MatrixEvent({
      room_id: roomId,
      event_id: TARGET,
      sender: ME,
      origin_server_ts: 1000,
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

    const router = makeRouter(
      [{ path: '*', element: <ThreadRoute mx={mx} roomId={roomId} eventId={eventId} raw={raw} /> }],
      {
        basename: '/chat',
      }
    );
    try {
      render(
        <MatrixClientProvider value={mx}>
          <ClientConfigProvider value={{}}>
            <RouterProvider router={router} />
          </ClientConfigProvider>
        </MatrixClientProvider>
      );
      const pill = () =>
        screen.getByRole('link', {
          name: raw ? (eventId === REPLY ? /^Message in/ : /^Thread in/) : 'Read update',
        });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        void act(() => {
          pill().focus();
          vi.advanceTimersByTime(HOVER_CARD_DELAY_MS);
        });
      } finally {
        vi.useRealTimers();
      }
      const open = screen.getByRole('link', { name: 'Open thread' });
      if (eventId === REPLY) {
        expect(screen.getByText('Target reply')).toBeTruthy();
        if (!raw) {
          void act(() => {
            room.forgetKnownEvent(REPLY);
          });
          expect(screen.getByText('No reply preview available.')).toBeTruthy();
          expect(screen.queryByText('Target reply')).toBeNull();
        }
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

      fireEvent.click(raw ? pill() : open);
      expect(await screen.findByText('Destination thread')).toBeTruthy();
      const { pathname, search } = router.state.location;
      const expected = raw ? getHomeRoomPath(roomId, eventId) : to;
      expect(pathname + search).toBe(`${prefix.replace(/^#/, '')}${expected}`);
      expect(screen.queryByRole('dialog')).toBeNull();
      if (!raw) {
        expect(getRoomThreadExitTargetFromHistoryState(window.history.state)).toMatchObject({
          exitPath: from,
          roomId,
          threadId: TARGET,
          useHistoryBack: true,
        });
      }

      await act(async () => {
        await new Promise(requestAnimationFrame);
        await router.navigate(-1);
      });
      if (raw) expect(pill()).toBeTruthy();
      else expect(await screen.findByRole('link', { name: 'Read update' })).toBeTruthy();
    } finally {
      cleanup();
      router.dispose();
      closeClient(mx);
    }
  }
);
