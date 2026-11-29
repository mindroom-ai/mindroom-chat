// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import type { MessageRenderer } from '../../plugins/messageRenderers';
import { buildCrossRoomThreadIndexEntry } from '../cross-room/crossRoomThreadIndex';
import { AllThreadCardRow } from './AllThreadCardRow';

vi.mock('../../plugins/pluginEntries', () => ({
  pluginEntries: [
    {
      id: 'example-preview',
      version: '1.0.0',
      plugin: {
        messageRenderers: [
          {
            match: ({ content }) => 'com.example.preview' in content,
            Component: () => null,
            preview: ({ content }) => {
              const text = content['com.example.preview'];
              return typeof text === 'string' ? text : undefined;
            },
          },
        ] satisfies MessageRenderer[],
      },
    },
  ],
}));

afterEach(cleanup);

it('shows renderer previews in the card and its accessible name, but keeps AI titles', () => {
  const userId = '@reader:example.org';
  const roomId = '!studio:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room(roomId, mx, userId, { timelineSupport: true });
  mx.store.storeRoom(room);
  const message = (id: string, ts: number, content: Record<string, unknown>) =>
    new MatrixEvent({
      room_id: roomId,
      event_id: id,
      origin_server_ts: ts,
      type: 'm.room.message',
      sender: '@mindroom_helper:example.org',
      content,
    });
  const root = message('$root', 1000, {
    msgtype: 'm.text',
    body: 'Studio notes',
    'com.example.preview': 'Studio card',
  });
  const reply = message('$reply', 2000, {
    msgtype: 'm.audio',
    body: 'sample.ogg',
    'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    'org.matrix.msc3245.voice': {},
    'com.example.preview': '  Listen to\n the excerpt  ',
  });
  room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
  room.createThread('$root', root, [reply], false);

  const noop = () => undefined;
  const row = (summaryText?: string, config: ClientConfig = {}) => (
    <MatrixClientProvider value={mx}>
      <ClientConfigProvider value={config}>
        <AllThreadCardRow
          entry={buildCrossRoomThreadIndexEntry({
            room,
            threadRootId: '$root',
            currentUserId: userId,
            summaryInfo: summaryText ? { summaryText } : undefined,
          })!}
          roomItem={{ room, name: 'Studio', accentColor: 'blue' }}
          scrollRootRef={{ current: null }}
          showRoomBadge
          pinned={false}
          canToggle={false}
          canPin={false}
          resolving={false}
          pinning={false}
          menuOpen={false}
          passive={false}
          snoozeNow={3000}
          metaVersion={0}
          onOpenThread={noop}
          onSetResolved={noop}
          onUnsnooze={noop}
          onPin={noop}
          onOpenMenu={noop}
        />
      </ClientConfigProvider>
    </MatrixClientProvider>
  );

  const view = render(row());
  expect(screen.getByText('Studio card')).toBeTruthy();
  expect(screen.getByText(/: Listen to the excerpt$/)).toBeTruthy();
  expect(
    screen.getByRole('button', { name: /Open thread: Studio card.*Listen to the excerpt/ })
  ).toBeTruthy();

  view.rerender(row('Recording session'));
  expect(
    screen.getByRole('button', { name: /Open thread: Recording session.*Listen to the excerpt/ })
  ).toBeTruthy();

  const disabled = {
    homeserverList: ['example.org'],
    plugins: { 'example-preview': { enabled: false } },
  };
  view.rerender(row(undefined, disabled));
  expect(
    screen.getByRole('button', { name: /Open thread: Studio notes.*Voice message/ })
  ).toBeTruthy();
});
