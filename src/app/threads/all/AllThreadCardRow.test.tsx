// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import { createDefaultThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { buildThreadRecord } from '../../event-store/threads/threadRecord';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import type { MessageRenderer } from '../../plugins/messageRenderers';
import {
  buildCrossRoomThreadIndexEntry,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { getCompactThreadTitleText } from '../overview/compactThreadCardUtils';
import { AllThreadCardRow } from './AllThreadCardRow';
import { makeSpaceThreadEntry } from './allThreads.test.shared';
import { filterAndSortMultiRoomThreads } from './allThreadsModel';
import { createCrossRoomThreadMatcher } from './crossRoomThreadMatch';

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

const NOW = 3000;

const makeCardFixture = () => {
  const userId = '@reader:example.org';
  const roomId = '!studio:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room(roomId, mx, userId, { timelineSupport: true });
  mx.store.storeRoom(room);

  const noop = () => undefined;
  const card = (entry: CrossRoomThreadIndexEntry, config: ClientConfig = {}) => (
    <MatrixClientProvider value={mx}>
      <ClientConfigProvider value={config}>
        <AllThreadCardRow
          entry={entry}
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
          snoozeNow={NOW}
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

  return { room, userId, mx, card };
};

it('shows renderer previews in the card and its accessible name, but keeps AI titles', () => {
  const { room, userId, card } = makeCardFixture();
  const message = (id: string, ts: number, content: Record<string, unknown>) =>
    new MatrixEvent({
      room_id: room.roomId,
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

  const row = (summaryText?: string, config?: ClientConfig) =>
    card(
      buildCrossRoomThreadIndexEntry({
        room,
        threadRootId: '$root',
        currentUserId: userId,
        summaryInfo: summaryText ? { summaryText } : undefined,
      })!,
      config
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

it.each([
  { delivery: 'sync', aiTitle: false },
  { delivery: 'sync', aiTitle: true },
  { delivery: 'mapper', aiTitle: false },
  { delivery: 'mapper', aiTitle: true },
])('hides a redacted root edit ($delivery, AI title: $aiTitle)', async ({ delivery, aiTitle }) => {
  const { room, userId, mx, card } = makeCardFixture();
  const original = 'Hazelnut';
  const edited = 'Pomegranate';
  const title = 'Orchard plans';
  const threadRootId = '$root';
  const threadLink = { rel_type: 'm.thread', event_id: threadRootId };
  const rawRoot = {
    room_id: room.roomId,
    event_id: threadRootId,
    origin_server_ts: 1000,
    type: 'm.room.message',
    sender: userId,
    content: { msgtype: 'm.text', body: original },
  };
  const root = new MatrixEvent(rawRoot);
  const reply = new MatrixEvent({
    ...rawRoot,
    event_id: '$reply',
    origin_server_ts: 1100,
    content: { msgtype: 'm.text', body: 'See you there', 'm.relates_to': threadLink },
  });
  const titleEvent = new MatrixEvent({
    ...rawRoot,
    event_id: '$title',
    origin_server_ts: 1200,
    sender: '@mindroom_helper:example.org',
    content: {
      msgtype: 'm.notice',
      body: title,
      'm.relates_to': threadLink,
      'io.mindroom.thread_summary': { version: 1, summary: title },
    },
  });
  const edit = new MatrixEvent({
    ...rawRoot,
    event_id: '$edit',
    origin_server_ts: 1300,
    content: {
      msgtype: 'm.text',
      body: `* ${edited}`,
      'm.new_content': { msgtype: 'm.text', body: edited },
      'm.relates_to': { rel_type: 'm.replace', event_id: threadRootId },
    },
  });
  const redaction = {
    ...rawRoot,
    event_id: '$redaction',
    origin_server_ts: 2000,
    type: 'm.room.redaction',
    redacts: threadRootId,
    content: { redacts: threadRootId },
    unsigned: {},
  };
  await room.addLiveEvents([root], { addToState: false });
  room.createThread(threadRootId, root, aiTitle ? [reply, titleEvent] : [reply], false);
  await room.addLiveEvents([edit], { addToState: false });
  expect(root.replacingEvent()).toBe(edit);

  const build = () =>
    buildCrossRoomThreadIndexEntry({ room, threadRootId, currentUserId: userId })!;
  const matches = (entry: CrossRoomThreadIndexEntry, freeText: string) =>
    createCrossRoomThreadMatcher({
      state: { ...createDefaultThreadFilterState(), freeText },
      now: NOW,
      roomsById: new Map([[room.roomId, { name: 'Studio' }]]),
    }).matches(entry);
  const before = build();
  const cardName = () =>
    screen.getByRole('button', { name: /Open thread:/ }).getAttribute('aria-label');
  const view = render(card(before));
  expect(cardName()).toContain(`Open thread: ${aiTitle ? title : edited}`);
  expect(matches(before, edited)).toBe(true);

  if (delivery === 'sync') {
    await room.addLiveEvents([new MatrixEvent(redaction)], { addToState: false });
    expect(root.replacingEvent()).toBeNull();
  } else {
    // A fetch can return the already-redacted root before its redaction arrives in sync.
    // The SDK mapper reuses the timeline event and merges unsigned without pruning it.
    expect(
      mx.getEventMapper()({
        ...rawRoot,
        content: {},
        unsigned: { redacted_because: redaction },
      })
    ).toBe(root);
    expect(root.replacingEvent()).toBe(edit);
  }
  expect(root.isRedacted()).toBe(true);

  const after = build();
  view.rerender(card(after));
  const expectedTitle = aiTitle ? title : 'Thread started';
  expect.soft(cardName(), 'All Threads title').toContain(`Open thread: ${expectedTitle}`);
  expect.soft(cardName(), 'surviving reply').toContain('See you there');
  expect
    .soft(
      getCompactThreadTitleText(room, buildThreadRecord({ room, threadRootId }).presentation),
      'room title'
    )
    .toBe(expectedTitle);
  expect.soft(matches(after, edited), 'All Threads search for edit').toBe(false);
  expect.soft(matches(after, original), 'All Threads search for original').toBe(false);
  if (aiTitle) expect.soft(matches(after, title), 'All Threads search for AI title').toBe(true);
});

it('drops Later styling while a scheduled thread has an unanswered question', () => {
  const { room, card } = makeCardFixture();
  const { roomId } = room;
  const entry = makeSpaceThreadEntry({
    roomId,
    threadRootId: '$scheduled',
    summaryText: 'Weekly draft',
    lastActivityTs: NOW - 1000,
    scheduledTaskCount: 1,
  });
  const question = {
    eventId: '$question',
    senderId: '@mindroom_helper:example.org',
    text: 'Use this draft?',
    options: [{ key: '👍', label: 'Yes' }],
  };
  const row = (waiting: boolean) => {
    const { entryByKey } = filterAndSortMultiRoomThreads({
      entries: [entry],
      roomsById: new Map([[roomId, { name: 'Studio' }]]),
      allowedRoomIds: new Set([roomId]),
      filterState: createDefaultThreadFilterState(),
      hasMindroomAgents: true,
      snoozeNow: NOW,
      signalsOf: () => ({
        mentionedMe: false,
        newCount: 0,
        newSenderIds: [],
        automation: false,
        pendingQuestion: waiting ? question : undefined,
      }),
    });
    return card(entryByKey.get(entry.key)!);
  };
  const laterResting = () =>
    screen
      .getByRole('button', { name: /Open thread: Weekly draft/ })
      .getAttribute('data-thread-later-resting');

  const view = render(row(false));
  expect(laterResting()).toBe('true');
  view.rerender(row(true));
  expect(laterResting()).toBeNull();
  view.rerender(row(false));
  expect(laterResting()).toBe('true');
});
