import { Activity, useLayoutEffect, useMemo } from 'react';
import { createStore, Provider } from 'jotai';
import { act, create } from 'react-test-renderer';
import {
  createClient,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  buildPerTagStateKey,
  MINDROOM_THREAD_TAGS_EVENT,
} from '../../event-store/threads/threadTags';
import type { CompactThreadCardViewModel, ThreadRecord } from '../../event-store/threads/types';
import { AI_RUN_METADATA_KEY } from '../../matrix/protocol/aiRun';
import { ORIGINAL_SENDER_KEY } from '../../matrix/protocol/originalSender';
import { HOOK_SOURCE_KEY } from '../../matrix/protocol/todoPoke';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../../matrix/protocol/toolApproval';
import { SOURCE_KIND_KEY } from '../../matrix/protocol/triggerWake';
import { QUESTION_WAITS_MS } from '../cross-room/threadSignals';
import { crossRoomThreadIndexAtom } from '../cross-room/crossRoomThreadIndex';
import { makeSpaceThreadEntry } from '../all/allThreads.test.shared';
import { useCompactThreadCardViewModels } from './compactThreadCardViewModel';

const state = vi.hoisted(() => ({
  mx: undefined as MatrixClient | undefined,
  locale: 'en',
  authenticated: false,
  t: vi.fn((key: string, options?: Record<string, unknown>) =>
    options ? key + JSON.stringify(options) : key
  ),
}));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => state.mx }));
vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => state.authenticated,
}));
vi.mock('../../i18n/useAppLanguageCode', () => ({ useAppLanguageCode: () => state.locale }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: state.t }) }));

const record = (id: string, count = 1000): ThreadRecord => ({
  roomId: '!room:server',
  threadRootId: id,
  absoluteIndex: 0,
  presentation: {
    summaryInfo: undefined,
    summaryText: undefined,
    rootPreviewText: 'Conversation with @alice:server',
    latestReplyPreviewText: 'Reply from @bob:server',
    lastSenderId: '@alice:server',
    lastSenderDisplayName: undefined,
    messageCount: count,
    participantIds: ['@alice:server'],
    replyParticipantIds: ['@alice:server'],
    primarySummaryText: undefined,
    recentThreadSummaryText: undefined,
  },
  status: {
    isKnownThreadRoot: true,
    replyCount: count,
    isResolved: false,
    isUnread: false,
    isStreaming: false,
    scheduledTaskCount: 0,
    lastActivityTs: 1000,
    tags: [],
  },
});

const memberEvent = (room: Room, userId: string, name: string, avatar = 'mxc://server/avatar') =>
  new MatrixEvent({
    type: 'm.room.member',
    room_id: room.roomId,
    state_key: userId,
    sender: userId,
    event_id: '$' + name,
    content: { membership: 'join', displayname: name, avatar_url: avatar },
  });
const setMember = (...args: Parameters<typeof memberEvent>) =>
  args[0].currentState.setStateEvents([memberEvent(...args)]);

function mount(
  room: Room,
  records: ThreadRecord[],
  store = createStore(),
  beforeSubscribe?: () => void
) {
  let renders = 0;
  let latest: CompactThreadCardViewModel[] = [];
  const Harness = ({ values, active }: { values: ThreadRecord[]; active: Room }) => {
    const threadRootIds = useMemo(() => values.map((value) => value.threadRootId), [values]);
    const threadRecordMap = useMemo(
      () => new Map(values.map((value) => [value.threadRootId, value])),
      [values]
    );
    renders += 1;
    latest = useCompactThreadCardViewModels({ room: active, threadRootIds, threadRecordMap });
    useLayoutEffect(() => {
      beforeSubscribe?.();
    }, []);
    return null;
  };
  const tree = (values: ThreadRecord[], active = room, hidden = false) => (
    <Provider store={store}>
      <Activity mode={hidden ? 'hidden' : 'visible'}>
        <Harness values={values} active={active} />
      </Activity>
    </Provider>
  );
  let renderer: ReturnType<typeof create>;
  act(() => {
    renderer = create(tree(records));
  });
  return {
    get renders() {
      return renders;
    },
    get models() {
      return latest;
    },
    update(values: ThreadRecord[], active = room, hidden = false) {
      act(() => renderer.update(tree(values, active, hidden)));
    },
    unmount() {
      act(() => renderer.unmount());
    },
  };
}

let room: Room;
beforeEach(() => {
  state.mx = createClient({
    baseUrl: 'https://matrix.example',
    userId: '@me:server',
    accessToken: 'first-token',
  });
  state.locale = 'en';
  state.authenticated = false;
  state.t.mockClear();
  room = new Room('!room:server', state.mx, '@me:server');
  setMember(room, '@alice:server', 'Alice');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('only compacts a positively identified hook root until its first reply or enrichment', () => {
  const unanswered = record('$a', 0);
  unanswered.presentation.latestReplyPreviewText = undefined;
  unanswered.presentation.replyParticipantIds = [];
  const neighbor = record('$b');
  let root: MatrixEvent | undefined;
  vi.spyOn(room, 'findEventById').mockImplementation((id) => (id === '$a' ? root : undefined));
  const harness = mount(room, [unanswered, neighbor]);
  const ordinary = harness.models;
  const updateRoot = (markers: Record<string, unknown>) => {
    root = new MatrixEvent({
      room_id: room.roomId,
      event_id: '$a',
      origin_server_ts: 1000,
      sender: '@alice:server',
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'A check completed', ...markers },
    });
    harness.update([unanswered, neighbor]);
  };
  expect(ordinary[0]?.isPlainHookAlert).toBeUndefined();
  updateRoot({});
  expect(harness.models[0]).toBe(ordinary[0]);
  updateRoot({ [SOURCE_KIND_KEY]: 'scheduled', [HOOK_SOURCE_KEY]: 'monitor' });
  expect(harness.models[0]).toBe(ordinary[0]);
  updateRoot({ [SOURCE_KIND_KEY]: 'hook', [HOOK_SOURCE_KEY]: true });
  expect(harness.models[0]).toBe(ordinary[0]);
  updateRoot({
    [SOURCE_KIND_KEY]: 'hook',
    [HOOK_SOURCE_KEY]: 'comment',
    [ORIGINAL_SENDER_KEY]: { name: 'Taylor' },
  });
  expect(harness.models[0]).toBe(ordinary[0]);
  updateRoot({ [SOURCE_KIND_KEY]: 'hook', [HOOK_SOURCE_KEY]: 'monitor' });
  const plain = harness.models;
  expect(plain[0]?.isPlainHookAlert).toBe(true);
  expect(plain[1]).toBe(ordinary[1]);
  harness.update([unanswered, neighbor]);
  expect(harness.models).toBe(plain);

  const enriched = [
    { ...unanswered, status: { ...unanswered.status, replyCount: 1 } },
    { ...unanswered, status: { ...unanswered.status, scheduledTaskCount: 1 } },
    { ...unanswered, status: { ...unanswered.status, tags: ['review'] } },
    { ...unanswered, status: { ...unanswered.status, hasBackgroundApproval: true } },
    { ...unanswered, presentation: { ...unanswered.presentation, summaryText: 'Check report' } },
    record('$a', 1),
  ];
  enriched.forEach((value) => {
    harness.update([value, neighbor]);
    expect(harness.models[0]?.isPlainHookAlert).toBeUndefined();
    expect(harness.models[1]).toBe(ordinary[1]);
  });
  harness.unmount();
});

it.each([
  { when: 'before', requestedTs: 100, waitingKind: undefined },
  { when: 'after', requestedTs: 300, waitingKind: 'approval' },
])(
  'only shows approvals requested after resolution without an index entry ($when)',
  ({ requestedTs, waitingKind }) => {
    vi.useFakeTimers();
    vi.setSystemTime(400);
    vi.spyOn(state.mx!, 'supportsThreads').mockReturnValue(true);
    vi.spyOn(state.mx!.http, 'authedRequest').mockResolvedValue({ chunk: [] });
    const root = new MatrixEvent({
      room_id: room.roomId,
      event_id: '$a',
      origin_server_ts: 10,
      type: 'm.room.message',
      sender: room.myUserId,
      content: { msgtype: 'm.text', body: 'Draft' },
    });
    const approval = new MatrixEvent({
      room_id: room.roomId,
      event_id: '$approval',
      origin_server_ts: requestedTs,
      type: MINDROOM_TOOL_APPROVAL_EVENT,
      sender: '@mindroom_helper:server',
      content: {
        'm.relates_to': { rel_type: 'm.thread', event_id: '$a' },
        approval_id: 'example-approval',
        tool_name: 'example_tool',
        arguments: {},
        agent_name: 'helper',
        requester_id: room.myUserId,
        approver_user_id: room.myUserId,
        approvable: true,
        status: 'pending',
        requested_at: new Date(requestedTs).toISOString(),
        expires_at: new Date(1000).toISOString(),
        thread_id: '$a',
      },
    });
    room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
    room.createThread('$a', root, [approval], false);
    room.currentState.setStateEvents([
      new MatrixEvent({
        room_id: room.roomId,
        event_id: '$resolved',
        origin_server_ts: 200,
        type: MINDROOM_THREAD_TAGS_EVENT,
        state_key: buildPerTagStateKey('$a', 'resolved'),
        sender: room.myUserId,
        content: { set_by: room.myUserId, set_at: new Date(200).toISOString() },
      }),
    ]);
    const resolved = record('$a');
    resolved.status.isResolved = true;
    const harness = mount(room, [resolved]);
    onTestFinished(harness.unmount);
    expect(harness.models[0]?.waitingKind).toBe(waitingKind);
  }
);

describe('compact card formatting work', () => {
  it('skips formatting unchanged cards after a sync with no member updates', () => {
    // `format` is a getter on the prototype, which lib.es5 types as a method.
    const format = vi.spyOn(Intl.NumberFormat.prototype as { format: unknown }, 'format', 'get');
    const harness = mount(room, [record('$a'), record('$b')]);
    const original = harness.models;
    // Each built card formats its count twice: the label and the bare number.
    expect(format).toHaveBeenCalledTimes(4);
    const getMembers = vi.spyOn(room, 'getMembers');
    const rebuilt = [record('$a'), record('$b')];
    rebuilt[0]!.absoluteIndex = 10;
    rebuilt[0]!.eventBounds = { newestTs: 500 };
    room.currentState.setStateEvents([]);
    harness.update(rebuilt);
    expect(harness.models).toBe(original);
    expect(format).toHaveBeenCalledTimes(4);
    expect(getMembers).not.toHaveBeenCalled();

    harness.update([record('$a', 1001), record('$b')]);
    expect(harness.models[0]!.messageCount).toBe(1001);
    expect(harness.models[1]).toBe(original[1]);
    expect(format).toHaveBeenCalledTimes(6);
    harness.unmount();
  });

  const emit = (current: Room, id: string) =>
    act(() => {
      state.mx!.emit(
        MatrixEventEvent.Decrypted,
        new MatrixEvent({
          room_id: current.roomId,
          event_id: id,
          type: 'm.room.message',
          content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } },
        })
      );
    });

  it('coalesces Compact refreshes as an open thread decrypts a page, including the last change', () => {
    vi.useFakeTimers();
    const mx = state.mx!;
    mx.store.storeRoom(room);
    vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    const harness = mount(room, [record('$root')]);
    const before = harness.renders;
    try {
      for (let i = 0; i < 20; i += 1) emit(room, `$reply-${i}`);
      expect(harness.renders - before).toBe(1);
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(harness.renders - before).toBe(2);
    } finally {
      harness.unmount();
    }
  });

  it.each(['hide and reveal', 'room switch'])(
    'refreshes Compact after a %s inside the throttle window',
    (change) => {
      vi.useFakeTimers();
      const mx = state.mx!;
      const next = new Room('!next:server', mx, room.myUserId);
      for (const current of [room, next]) {
        mx.store.storeRoom(current);
        vi.spyOn(current, 'hasEncryptionStateEvent').mockReturnValue(true);
      }
      const records = [record('$root')];
      const harness = mount(room, records);
      onTestFinished(harness.unmount);
      emit(room, '$first');
      emit(room, '$pending');
      const active = change === 'room switch' ? next : room;
      if (active === room) harness.update(records, room, true);
      harness.update(records, active);
      const before = harness.renders;
      emit(active, '$latest');
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(harness.renders - before).toBe(1);
    }
  );

  it('only looks up the edited card even when sync replays its sender', () => {
    const mx = state.mx!;
    mx.store.storeRoom(room);
    const agent = '@mindroom_larch:server';
    setMember(room, agent, 'Larch');
    const run = (provider: string) => ({
      [AI_RUN_METADATA_KEY]: { version: 1, model: { provider } },
    });
    const reply = (rootId: string, id: string, ts: number, sender: string) =>
      new MatrixEvent({
        room_id: room.roomId,
        event_id: id,
        origin_server_ts: ts,
        type: 'm.room.message',
        sender,
        content: {
          msgtype: 'm.text',
          body: 'Workshop notes',
          'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
          ...(sender === agent && run('openai')),
        },
      });
    const older = reply('$a', '$older', 10, agent);
    const untouched = reply('$b', '$untouched', 10, agent);
    const threads = new Map([
      ['$a', { events: [older, reply('$a', '$last-a', 20, '@alice:server')] }],
      ['$b', { events: [untouched, reply('$b', '$last-b', 20, '@alice:server')] }],
    ]);
    const getThread = vi
      .spyOn(room, 'getThread')
      .mockImplementation((id) => threads.get(id) as ReturnType<Room['getThread']>);
    const lookup = vi.spyOn(room, 'findEventById');
    const readOlder = vi.spyOn(older, 'getOriginalContent');
    const readUntouchedId = vi.spyOn(untouched, 'getId');
    const values = [record('$a'), record('$b')];
    values.forEach(({ presentation }) => {
      presentation.participantIds = [agent];
    });
    const store = createStore();
    const entries = values.map(({ threadRootId }) =>
      makeSpaceThreadEntry({ roomId: room.roomId, threadRootId })
    );
    store.set(crossRoomThreadIndexAtom, {
      ...store.get(crossRoomThreadIndexAtom),
      entries: new Map(entries.map((entry) => [entry.key, entry])),
    });
    const harness = mount(room, values, store);
    const initial = harness.models;
    expect(initial[0]?.participants[0]?.model?.provider).toBe('openai');
    expect(initial[1]?.participants[0]?.model?.provider).toBe('openai');
    lookup.mockClear();
    readOlder.mockClear();
    readUntouchedId.mockClear();

    act(() => {
      setMember(room, agent, 'Larch');
      older.makeReplaced(
        new MatrixEvent({
          room_id: room.roomId,
          event_id: '$edit',
          origin_server_ts: 30,
          type: 'm.room.message',
          sender: agent,
          content: {
            'm.relates_to': { rel_type: 'm.replace', event_id: '$older' },
            'm.new_content': { msgtype: 'm.text', body: 'Updated notes', ...run('google') },
          },
        })
      );
      mx.emit(MatrixEventEvent.Replaced, older);
    });
    expect(harness.models[0]?.participants[0]?.model?.provider).toBe('google');
    expect(harness.models[1]).toBe(initial[1]);
    expect(lookup.mock.calls.flat()).toContain('$a');
    expect(lookup.mock.calls.flat()).not.toContain('$b');
    expect(readUntouchedId).not.toHaveBeenCalled();

    readOlder.mockClear();
    const afterEdit = harness.models;
    getThread.mockClear();
    act(() => {
      mx.emit(
        RoomEvent.Receipt,
        new MatrixEvent({
          type: 'm.receipt',
          room_id: room.roomId,
          content: { '$last-a': { 'm.read': { '@me:server': { ts: 40 } } } },
        }),
        room
      );
    });
    expect(getThread).not.toHaveBeenCalled();
    expect(readOlder).not.toHaveBeenCalled();
    expect(harness.models).toBe(afterEdit);
    act(() => {
      mx.emit(MatrixEventEvent.Replaced, reply('$unrelated', '$other', 40, agent));
    });
    expect(harness.models).toBe(afterEdit);
    // The next signal read can refresh room receipt evidence without changing any cards.
    readOlder.mockClear();
    readUntouchedId.mockClear();
    harness.update(values.map((value) => structuredClone(value)));
    expect(readOlder).not.toHaveBeenCalled();
    expect(readUntouchedId).not.toHaveBeenCalled();
    expect(harness.models).toBe(afterEdit);
    harness.unmount();
  });

  it('invalidates an agent root badge when its edit revision changes without a signal', () => {
    const sender = '@mindroom_larch:server';
    const content = (provider: string) => ({
      msgtype: 'm.text',
      body: 'Workshop notes',
      [AI_RUN_METADATA_KEY]: { version: 1, model: { provider } },
    });
    const root = new MatrixEvent({
      event_id: '$a',
      room_id: room.roomId,
      sender,
      origin_server_ts: 10,
      type: 'm.room.message',
      content: content('openai'),
    });
    const lookup = vi.spyOn(room, 'findEventById').mockReturnValue(root);
    const value = record('$a');
    value.presentation.participantIds = [sender];
    const harness = mount(room, [value]);
    expect(harness.models[0]?.participants[0]?.model?.provider).toBe('openai');

    root.makeReplaced(
      new MatrixEvent({
        ...root.event,
        event_id: '$edit',
        origin_server_ts: 20,
        content: {
          'm.relates_to': { rel_type: 'm.replace', event_id: '$a' },
          'm.new_content': content('google'),
        },
      })
    );
    lookup.mockClear();
    harness.update([structuredClone(value)]);
    expect(harness.models[0]?.participants[0]?.model?.provider).toBe('google');
    expect(lookup).toHaveBeenCalledExactlyOnceWith('$a');
    harness.unmount();
  });

  it('refreshes mutable member names, avatars, resolver names, and newly loaded inline mentions', () => {
    const first = record('$a');
    first.status.isResolved = true;
    first.status.resolvedByUserId = '@alice:server';
    const harness = mount(room, [first]);
    expect(harness.models[0]!.titleText).toContain('Alice');
    expect(harness.models[0]!.previewText).toContain('@bob:server');
    const oldAvatar = harness.models[0]!.participants[0]!.avatarUrl;

    act(() => {
      setMember(room, '@alice:server', 'Alicia', 'mxc://server/new-avatar');
      setMember(room, '@bob:server', 'Bob');
    });
    expect(harness.models[0]!.titleText).toContain('Alicia');
    expect(harness.models[0]!.previewText).toContain('Bob');
    expect(harness.models[0]!.resolvedByDisplayName).toBe('Alicia');
    expect(harness.models[0]!.participants[0]!.avatarUrl).not.toBe(oldAvatar);
    harness.unmount();
  });

  it('invalidates on out-of-band member loading with one SDK observer per room', () => {
    const listeners = () => room.listenerCount(RoomStateEvent.Members);
    const initial = listeners();
    const records = [record('$a')];
    const first = mount(room, records, undefined, () => expect(listeners()).toBe(initial));
    const other = mount(room, records);
    expect(first.renders).toBe(1);
    expect(other.renders).toBe(1);
    expect(listeners()).toBe(initial + 1);
    expect(first.models[0]!.previewText).toContain('@bob:server');
    expect(other.models[0]!.previewText).toContain('@bob:server');

    act(() => {
      room.currentState.markOutOfBandMembersStarted();
      room.currentState.setOutOfBandMembers([memberEvent(room, '@bob:server', 'Bob')]);
    });
    expect(first.models[0]!.previewText).toContain('Bob');
    expect(other.models[0]!.previewText).toContain('Bob');
    first.unmount();
    expect(listeners()).toBe(initial + 1);
    other.unmount();
    expect(listeners()).toBe(initial);
  });

  it('reads an out-of-band member loaded between render and the first subscription', () => {
    const harness = mount(room, [record('$a')], undefined, () => {
      room.currentState.markOutOfBandMembersStarted();
      room.currentState.setOutOfBandMembers([memberEvent(room, '@bob:server', 'Bob')]);
    });
    onTestFinished(harness.unmount);
    expect(harness.models[0]!.previewText).toContain('Bob');
  });

  it.each(['en-US', 'de-DE', 'ja-JP', 'ar-EG', 'th-TH', 'en-GB-u-hc-h12'])(
    'preserves the full activity title in %s',
    (locale) => {
      state.locale = locale;
      const values = [record('$a'), record('$b')];
      values[1]!.status.lastActivityTs = Date.UTC(2026, 10, 22, 17, 8, 7);
      const harness = mount(room, values);
      expect(harness.models.map((model) => model.lastActivityTitle)).toEqual(
        values.map((value) => new Date(value.status.lastActivityTs!).toLocaleString(locale))
      );
      harness.unmount();
    }
  );

  it('refreshes locale and media authentication without embedding tokens on Capacitor', () => {
    const harness = mount(room, [record('$a')]);
    expect(harness.models[0]!.messageCountLabel).toContain('1,000');
    const publicAvatar = harness.models[0]!.participants[0]!.avatarUrl;
    state.locale = 'de';
    state.authenticated = true;
    harness.update([record('$a')]);
    expect(harness.models[0]!.messageCountLabel).toContain('1.000');
    expect(harness.models[0]!.participants[0]!.avatarUrl).not.toBe(publicAvatar);

    vi.stubGlobal('window', { location: { protocol: 'capacitor:' } });
    const getAccessToken = vi.spyOn(state.mx!, 'getAccessToken');
    const stableRecord = record('$a');
    harness.update([stableRecord]);
    const capacitorModel = harness.models[0]!;
    expect(capacitorModel.participants[0]!.avatarUrl).toContain('/_matrix/client/v1/media/');
    expect(capacitorModel.participants[0]!.avatarUrl).not.toContain('access_token');
    state.mx!.setAccessToken('second-token');
    harness.update([stableRecord]);
    expect(harness.models[0]).toBe(capacitorModel);
    expect(getAccessToken).not.toHaveBeenCalled();
    harness.unmount();
  });

  it('keeps access tokens out of desktop avatar URLs and cache keys on capacitor://localhost', () => {
    state.authenticated = true;
    vi.stubGlobal('window', {
      location: { protocol: 'capacitor:' },
      mindroomDesktop: { onShellEvent: vi.fn(() => vi.fn()) },
    });
    const getAccessToken = vi.spyOn(state.mx!, 'getAccessToken');
    const r = record('$a');
    const harness = mount(room, [r]);
    const firstModel = harness.models[0]!;
    expect(firstModel.participants[0]!.avatarUrl).not.toContain('access_token');
    expect(getAccessToken).not.toHaveBeenCalled();

    state.mx!.setAccessToken('rotated-token');
    harness.update([r]);
    expect(harness.models[0]).toBe(firstModel);
    expect(getAccessToken).not.toHaveBeenCalled();
    harness.unmount();
  });

  it('expires structured questions in deadline order while preserving unchanged card identity', () => {
    vi.useFakeTimers();
    vi.setSystemTime(QUESTION_WAITS_MS);
    vi.spyOn(state.mx!, 'supportsThreads').mockReturnValue(true);
    vi.spyOn(state.mx!.http, 'authedRequest').mockResolvedValue({ chunk: [] });
    const addThread = (id: string, ts: number, structured: boolean) => {
      const root = new MatrixEvent({
        room_id: room.roomId,
        event_id: id,
        origin_server_ts: 10,
        type: 'm.room.message',
        sender: room.myUserId,
        content: { msgtype: 'm.text', body: 'Draft' },
      });
      const question = new MatrixEvent({
        ...root.event,
        event_id: `${id}-reply`,
        origin_server_ts: ts,
        sender: '@mindroom_helper:server',
        content: {
          msgtype: 'm.text',
          body: 'Continue?',
          'm.relates_to': { rel_type: 'm.thread', event_id: id },
          ...(structured && {
            'io.mindroom.interactive': {
              question_text: 'Continue?',
              options: { '👍': 'yes' },
              source_event_id: id,
            },
          }),
        },
      });
      room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
      room.createThread(id, root, [question], false);
      return record(id);
    };
    const records = [
      addThread('$first', 100, true),
      addThread('$second', 200, true),
      addThread('$plain', 100, false),
    ];
    const harness = mount(room, records);
    const original = harness.models;
    const kinds = () => harness.models.map(({ waitingKind }) => waitingKind);
    expect(kinds()).toEqual(['question', 'question', undefined]);
    harness.update([...records]);
    expect(harness.models).toBe(original);

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(kinds()).toEqual([undefined, 'question', undefined]);
    expect(harness.models[1]).toBe(original[1]);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(kinds()).toEqual([undefined, undefined, undefined]);
    expect(harness.models[2]).toBe(original[2]);
    harness.unmount();
  });

  it('refreshes attention when a snooze expires without a record change', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10000);
    const snoozed = record('$a');
    snoozed.status.snoozedUntilTs = 20000;
    const harness = mount(room, [snoozed]);
    expect(harness.models[0]!.attentionState).toBe('idle');
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(harness.models[0]!.attentionState).toBe('needs-attention');
    harness.update([structuredClone(snoozed)]);
    expect(harness.models[0]!.attentionState).toBe('needs-attention');
    harness.unmount();
  });

  it('builds attention with the same snooze clock as its cache key', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10000);
    const snoozed = record('$a');
    snoozed.status.snoozedUntilTs = 20000;
    const harness = mount(room, [snoozed]);
    vi.setSystemTime(30000); // The wall clock moves before the snooze timer fires.
    snoozed.presentation.messageCount += 1; // Force a fresh model, not a cache hit.
    harness.update([snoozed]);
    expect(harness.models[0]!.attentionState).toBe('idle');
    harness.unmount();
  });

  it('keeps scheduled countdowns current when record values stay unchanged', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10000);
    const scheduled = record('$a');
    scheduled.status.scheduledTaskCount = 1;
    scheduled.status.nextScheduledTs = 20000;
    const harness = mount(room, [scheduled]);
    const previous = harness.models[0]!.scheduledDisplayText;
    vi.setSystemTime(15000);
    harness.update([structuredClone(scheduled)]);
    expect(harness.models[0]!.scheduledDisplayText).not.toBe(previous);
    harness.unmount();
  });

  it('refreshes the scheduled time and cached activity title when only the device timezone changes', () => {
    state.locale = 'en-US';
    vi.stubEnv('TZ', 'America/Los_Angeles');
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 0, 10, 18));
    const ordinary = record('$a');
    const scheduled = record('$b');
    const records = [ordinary, scheduled];
    const activity = new Date(Date.UTC(2026, 0, 10, 17));
    ordinary.status.lastActivityTs = activity.getTime();
    scheduled.status.scheduledTaskCount = 1;
    scheduled.status.nextScheduledTs = Date.UTC(2026, 0, 11, 1, 30);
    const harness = mount(room, records);
    const expectTimes = (timeZone: string, schedule: string) => {
      expect(harness.models[0]!.lastActivityTitle).toBe(
        activity.toLocaleString(state.locale, { timeZone })
      );
      expect(harness.models[1]!.scheduledDisplayText).toContain(schedule);
    };
    expectTimes('America/Los_Angeles', '5:30 PM');
    vi.stubEnv('TZ', 'America/New_York');
    harness.update(records);
    expectTimes('America/New_York', '8:30 PM');
    harness.unmount();
  });

  it('refreshes action, unread, streaming, and pending-send state mutated in place', () => {
    const value = record('$a');
    const harness = mount(room, [value]);
    Object.assign(value.status, {
      isUnread: true,
      isStreaming: true,
      isResolved: true,
      hasPendingSend: true,
      hasFailedSend: true,
      tags: ['urgent'],
    });
    harness.update([value]);
    expect(harness.models[0]).toMatchObject({
      isUnread: true,
      isStreaming: true,
      isResolved: true,
      hasPendingSend: true,
      hasFailedSend: true,
      tags: ['urgent'],
    });
    harness.unmount();
  });

  it('refreshes attention and avatar URLs when the account changes', () => {
    const harness = mount(room, [record('$a')]);
    expect(harness.models[0]!.attentionState).toBe('needs-attention');
    state.mx = createClient({ baseUrl: 'https://other.example', userId: '@alice:server' });
    harness.update([record('$a')]);
    expect(harness.models[0]!.attentionState).toBe('waiting');
    expect(harness.models[0]!.participants[0]!.avatarUrl).toContain('https://other.example/');
    harness.unmount();
  });
});
