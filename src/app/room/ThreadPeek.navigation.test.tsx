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
import { translateFromEn } from '../../test/utils/i18n';
import { ClientConfigProvider } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { getMatrixToRoomEvent } from '../matrix/matrix-to';
import { renderMatrixMention } from '../messages/html/react-custom-html-parser';
import { useHistoryStackRecorder } from '../routes/historyStack';
import { getHomeRoomPath, withSearchParam } from '../routes/pathUtils';
import { getRoomThreadExitTargetFromHistoryState } from '../routes/roomNavigateState';
import { MessageLinkCards } from './MessageLinkCards';

vi.mock('react-i18next', async (original) => ({
  ...(await original<object>()),
  useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }),
}));

const ME = '@reader:example.org';
const ROOM = '!room:example.org';
const SOURCE = '$source';
const TARGET = '$target';
const from = withSearchParam(getHomeRoomPath(ROOM), { threadId: SOURCE });
const to = withSearchParam(getHomeRoomPath(ROOM), { threadId: TARGET });

function ThreadRoute({ mx }: { mx: MatrixClient }) {
  useHistoryStackRecorder(undefined);
  const { search } = useLocation();
  if (new URLSearchParams(search).get('threadId') !== SOURCE) return <p>Destination thread</p>;
  return (
    <MessageLinkCards roomId={ROOM}>
      {renderMatrixMention(mx, ROOM, getMatrixToRoomEvent(ROOM, TARGET), {}, 'Read update')}
    </MessageLinkCards>
  );
}

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

it.each([
  ['browser', createBrowserRouter, '/chat'],
  ['hash', createHashRouter, '#/chat'],
] as const)(
  'opens from a source thread under a %s router with a basename',
  async (_mode, makeRouter, prefix) => {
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
    window.history.replaceState(
      null,
      '',
      prefix.startsWith('#') ? `/${prefix}${from}` : `${prefix}${from}`
    );

    const router = makeRouter([{ path: '*', element: <ThreadRoute mx={mx} /> }], {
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
      void act(() => screen.getByRole('link', { name: 'Read update' }).focus());
      const open = await screen.findByRole('link', { name: 'Open thread' });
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
      mx.stopClient();
    }
  }
);
