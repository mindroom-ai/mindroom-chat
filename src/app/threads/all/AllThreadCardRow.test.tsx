// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { Direction, MatrixEvent, MatrixEventEvent, RoomStateEvent } from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import { createDefaultThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { AI_RUN_METADATA_KEY } from '../../matrix/protocol/aiRun';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { JoinRule, StateEvent } from '../../matrix/types/room';
import type { MessageRenderer } from '../../plugins/messageRenderers';
import {
  buildCrossRoomThreadIndexEntry,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { loadRoomThreads, getThreadListRoot } from '../../event-store/threads/roomThreadList';
import { restoreCachedRoomThreads } from '../../event-store/sdk/roomTimelineSdk';
import type { LocalThreadSignalEvents } from '../cross-room/threadSignals';
import { getThreadSignalsReader } from '../cross-room/threadSignalsReader';
import { createCheckpointRoomReader } from './allThreadsCheckpointModel';
import { captureLive, liveEntry, reply, root, saved, setup } from './test-utils/checkpointFixtures';
import { AllThreadCardRow } from './AllThreadCardRow';
import { entrySearchText, makeSpaceThreadEntry } from './allThreads.test.shared';
import { filterAndSortMultiRoomThreads } from './allThreadsModel';

vi.mock('../../plugins/pluginEntries', () => ({
  pluginEntries: [
    {
      id: 'example-preview',
      version: '1.0.0',
      plugin: {
        messageRenderers: [
          {
            trust: 'server',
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

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const NOW = 3000;
const disabled = {
  homeserverList: ['example.org'],
  plugins: { 'example-preview': { enabled: false } },
};

const makeCardFixture = (kind: 'dm' | 'room' = 'dm') => {
  const room = setup();
  const { client: mx, myUserId: userId } = room;
  const roomItem = {
    room,
    name: 'Studio',
    kind,
    badgeLabel: kind === 'dm' ? 'DM · Studio' : 'Studio',
  };
  const noop = () => undefined;
  const card = (
    entry: CrossRoomThreadIndexEntry,
    config: ClientConfig = {},
    local?: LocalThreadSignalEvents,
    showRoomBadge = true
  ) => (
    <MatrixClientProvider value={mx}>
      <ClientConfigProvider value={config}>
        <AllThreadCardRow
          entry={entry}
          local={local}
          roomItem={roomItem}
          scrollRootRef={{ current: null }}
          showRoomBadge={showRoomBadge}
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

  return { mx, room, userId, card };
};

it('shows the DM tile with its disambiguated room name only when the room badge is enabled', () => {
  const { room, card } = makeCardFixture();
  const entry = makeSpaceThreadEntry({ roomId: room.roomId, threadRootId: '$root' });
  const view = render(card(entry));
  const badge = view.container.querySelector('[data-space-thread-room-badge]');
  expect(badge?.querySelector('[data-avatar-fallback-id]')?.textContent).toBe('S');
  expect(badge?.textContent).toContain('DM · Studio');
  view.rerender(card(entry, {}, undefined, false));
  expect(view.container.querySelector('[data-space-thread-room-badge]')).toBeNull();
});

it('shows a detached approval only to its approver and clears the pill at expiry', () => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  const { room, userId, card } = makeCardFixture();
  const entry = makeSpaceThreadEntry({
    roomId: room.roomId,
    threadRootId: '$root',
    isInvolved: false,
  });
  const approval = (approver: string) =>
    new MatrixEvent({
      ...reply('$approval', NOW - 100, '').event,
      type: 'io.mindroom.tool_approval',
      sender: '@mindroom_helper:example.org',
      content: {
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
        tool_name: 'example_tool',
        arguments: {},
        agent_name: 'helper',
        requester_id: userId,
        approver_user_id: approver,
        approvable: true,
        status: 'pending',
        approval_id: 'example-approval',
        requested_at: new Date(NOW - 100).toISOString(),
        expires_at: new Date(NOW + 100).toISOString(),
        thread_id: '$root',
      },
    });
  const row = (approver: string) => card(entry, disabled, { waiting: [approval(approver)] });
  const view = render(row('@other:example.org'));
  const badge = () => view.container.querySelector('[data-compact-card-waiting-badge="approval"]');
  expect(badge()).toBeNull();
  view.rerender(row(userId));
  expect(badge()?.textContent).toBe('Waiting for approval');
  expect(screen.getByRole('button', { name: /Open thread: .*Waiting for approval/ })).toBeTruthy();

  act(() => {
    vi.advanceTimersByTime(100);
  });
  expect(badge()).toBeNull();
  expect(screen.queryByRole('button', { name: /Waiting for approval/ })).toBeNull();
});

it('refreshes a mounted room badge when its avatar or join rule changes', () => {
  const { room, mx, card } = makeCardFixture('room');
  mx.reEmitter.reEmit(room.currentState, [RoomStateEvent.Events]);
  const src = 'https://example.org/studio.png';
  vi.spyOn(mx, 'mxcUrlToHttp').mockReturnValue(src);
  const update = (eventId: string, type: StateEvent, content: Record<string, string>) =>
    act(() =>
      room.currentState.setStateEvents([
        new MatrixEvent({
          event_id: eventId,
          room_id: room.roomId,
          type,
          state_key: '',
          content,
        }),
      ])
    );

  const view = render(card(makeSpaceThreadEntry({ roomId: room.roomId, threadRootId: '$root' })));
  const badge = view.container.querySelector('[data-space-thread-room-badge]')!;
  const icon = () =>
    badge.querySelector('[data-avatar-fallback-id] svg path[d]')!.getAttribute('d');
  const privateIcon = icon();
  update('$public', StateEvent.RoomJoinRules, { join_rule: JoinRule.Public });
  expect(icon()).not.toBe(privateIcon);
  update('$avatar', StateEvent.RoomAvatar, { url: 'mxc://example.org/studio' });
  expect(badge.querySelector('img')?.getAttribute('src')).toBe(src);
  update('$removed', StateEvent.RoomAvatar, {});
  expect(badge.querySelector('img')).toBeNull();
  expect(icon()).not.toBe(privateIcon);
  update('$private', StateEvent.RoomJoinRules, { join_rule: JoinRule.Invite });
  expect(icon()).toBe(privateIcon);
});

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
  // An ordinary notice is not the last reply for a renderer, even when it comes later.
  const notice = message('$notice', 3000, {
    msgtype: 'm.notice',
    body: '---',
    'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
  });
  room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
  room.createThread('$root', root, [reply, notice], false);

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

  view.rerender(row(undefined, disabled));
  expect(
    screen.getByRole('button', { name: /Open thread: Studio notes.*Voice message/ })
  ).toBeTruthy();
});

it('shows a reply renderer even when the original has no plain preview', async () => {
  const { room, card } = makeCardFixture();
  const note = reply('$note', 300, '---', { 'com.example.preview': 'Water the basil' });
  await room.addLiveEvents([root(), note], { addToState: false, fromCache: true });
  const entry = liveEntry(room);
  const view = render(card(entry));
  expect(screen.getByRole('button', { name: /Open thread:.*Water the basil/ })).toBeTruthy();
  expect(screen.getByText(/: Water the basil$/)).toBeTruthy();
  expect(captureLive(room, entry).replyId).toBeUndefined();

  // The signal can still have the original while the card already knows it was removed.
  room.redactedBundledEdits.add('$note');
  view.rerender(card(liveEntry(room)));
  expect(screen.queryByText(/Water the basil/)).toBeNull();
});

it('shows the latest renderer but keeps the older readable reply when disabled', async () => {
  const { room, card } = makeCardFixture();
  const note = reply('$note', 300, '---', { 'com.example.preview': 'Water the basil' });
  const notice = reply('$notice', 400, '---', { msgtype: 'm.notice' });
  await room.addLiveEvents([root(), reply('$pot', 200, 'Clay pot'), note, notice], {
    addToState: false,
    fromCache: true,
  });
  const entry = liveEntry(room);
  const view = render(card(entry));
  expect(screen.getByText(/: Water the basil$/)).toBeTruthy();
  expect(captureLive(room, entry).replyId).toBe('$pot');
  view.rerender(card(entry, disabled));
  expect(screen.getByText(/: Clay pot$/)).toBeTruthy();
  expect(screen.queryByText(/Water the basil/)).toBeNull();
});

it('does not render an older signal over a newer saved reply', async () => {
  const { room, userId, card } = makeCardFixture();
  const note = reply('$note', 200, '---', { 'com.example.preview': 'Water the basil' });
  await room.addLiveEvents([root(), note], { addToState: false, fromCache: true });
  const timeline = room.getThread('$root')!.getUnfilteredTimelineSet().getLiveTimeline();
  timeline.setPaginationToken('limited', Direction.Backward);
  const row = createCheckpointRoomReader(room, userId)(saved, liveEntry(room));
  expect(row.entry!.threadRecord.presentation.replySource?.eventId).toBe('$reply');
  render(card(row.entry!, {}, row.local));
  expect(screen.getByText(/: Use the wooden planter$/)).toBeTruthy();
  expect(screen.queryByText(/Water the basil/)).toBeNull();
});

it('does not render a plugin preview from an SDK reply superseded by a saved clear', async () => {
  const { room, userId, card } = makeCardFixture();
  const original = reply('$reply', 300, 'Old answer', { 'com.example.preview': 'Old renderer' });
  await room.addLiveEvents([root(), original], { addToState: false, fromCache: true });
  const row = createCheckpointRoomReader(room, userId)(
    {
      ...saved,
      replyEdit: { eventId: '$clear', ts: 400 },
      presentation: { ...saved.presentation!, preview: undefined },
    },
    liveEntry(room)
  );
  expect(entrySearchText(row.entry!)).not.toContain('old answer');
  render(card(row.entry!, {}, row.local));
  expect(
    screen.getByRole('button', { name: /Open thread:/ }).getAttribute('aria-label')
  ).not.toContain('Old renderer');
  expect(screen.queryByText(/Old renderer/)).toBeNull();
});

it('discards a detached root edit on removal, including the plugin and search input', () => {
  const { room, userId, card } = makeCardFixture();
  const event = root();
  event.makeReplaced(
    reply('$removed', 200, '* Stale', {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Stale',
        'com.example.preview': 'Stale renderer',
      },
    })
  );
  const read = createCheckpointRoomReader(room, userId);
  const before = read(saved, undefined, { root: event });
  expect(before.entry?.rootPreviewText).toBe('Stale');
  room.redactedBundledEdits.add('$removed');
  const live = liveEntry(room, event);
  expect(entrySearchText(live)).not.toContain('stale');
  const row = read(
    {
      ...saved,
      rootEdit: { eventId: '$removed', ts: 200 },
      presentation: { ...saved.presentation!, root: 'Stale' },
    },
    live,
    { root: event }
  );
  expect(entrySearchText(row.entry!)).not.toContain('stale');
  expect(row.next?.fact.rootEdit).toBeUndefined();
  render(card(row.entry!, {}, row.local));
  expect(screen.queryByText(/Stale/)).toBeNull();
});

it('uses the listed root edit even when the SDK keeps a more recent reply', async () => {
  const { mx, room, userId, card } = makeCardFixture();
  const support = Thread.hasServerSideSupport;
  const listing = Thread.hasServerSideListSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  Thread.hasServerSideListSupport = FeatureSupport.Stable;
  try {
    const cached = root();
    const bundle = { count: 1, latest_event: reply('$old', 200, 'Wooden pot').event };
    cached.setUnsigned({ 'm.relations': { 'm.thread': bundle } });
    restoreCachedRoomThreads(room, [{ rootEvent: cached }]);
    await room.addLiveEvents([reply('$new', 400, 'Clay pot')], { addToState: false });
    const before = createCheckpointRoomReader(room, userId)(undefined, liveEntry(room)).next!;
    const edit = reply('$edit', 300, '* Rosemary', {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Rosemary',
        'm.mentions': { user_ids: [userId] },
        'com.example.preview': 'Rosemary card',
      },
    });
    const relations = { 'm.thread': bundle, 'm.replace': edit.event };
    vi.mocked(mx.http.authedRequest).mockResolvedValueOnce({
      chunk: [{ ...root().event, unsigned: { 'm.relations': relations } }],
    });
    await loadRoomThreads(room);
    expect(room.getThread('$root')?.rootEvent).toBe(cached);
    expect(getThreadListRoot(room, '$root')?.replacingEventId()).toBe('$edit');
    const row = createCheckpointRoomReader(room, userId)(undefined, liveEntry(room));
    expect(row.entry).toMatchObject({ rootPreviewText: 'Rosemary', isInvolved: true });
    expect(row.next?.fact.rootEdit?.eventId).toBe('$edit');
    expect(row.next?.fact.replyId).toBe('$new');
    const again = createCheckpointRoomReader(room, userId)(before.fact, liveEntry(room));
    expect(again.next?.fact.replyId).toBe('$new');
    const signals = getThreadSignalsReader(mx).read(room, row.entry!, userId, NOW, row.local);
    expect.soft(signals.mentionedMe).toBe(true);
    render(card(row.entry!, {}, row.local));
    expect(screen.getByRole('button', { name: /Open thread: Rosemary card/ })).toBeTruthy();
  } finally {
    Thread.hasServerSideSupport = support;
    Thread.hasServerSideListSupport = listing;
  }
});

it('reacts to a non-latest agent reply edit without a new index entry or meta version', () => {
  const { mx, room, userId, card } = makeCardFixture();
  const agent = '@mindroom_larch:example.org';
  const run = (provider: string) => ({
    [AI_RUN_METADATA_KEY]: { version: 1, model: { provider } },
  });
  const message = (id: string, ts: number, sender: string, content: Record<string, unknown> = {}) =>
    new MatrixEvent({
      room_id: room.roomId,
      event_id: id,
      origin_server_ts: ts,
      type: 'm.room.message',
      sender,
      content: { msgtype: 'm.text', body: 'Workshop notes', ...content },
    });
  const relation = { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } };
  const root = message('$root', 1000, userId);
  const older = message('$older', 2000, agent, { ...relation, ...run('openai') });
  const newer = message('$newer', 3000, userId, relation);
  room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
  room.createThread('$root', root, [older, newer], false);
  const entry = buildCrossRoomThreadIndexEntry({
    room,
    threadRootId: '$root',
    currentUserId: userId,
  })!;
  const { container } = render(card(entry));
  const provider = () =>
    container.querySelector('[data-compact-card-model-badge]')?.getAttribute('data-model-provider');
  expect(provider()).toBe('openai');

  act(() => {
    older.makeReplaced(
      message('$edit', 4000, agent, {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$older' },
        'm.new_content': { msgtype: 'm.text', body: 'Updated notes', ...run('google') },
      })
    );
    mx.emit(MatrixEventEvent.Replaced, older);
  });
  expect(provider()).toBe('google');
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
