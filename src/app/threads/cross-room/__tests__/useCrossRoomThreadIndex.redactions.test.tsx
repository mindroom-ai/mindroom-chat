// @vitest-environment jsdom

import { createStore, Provider } from 'jotai';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
  RoomStateEvent,
  type IEvent,
} from 'matrix-js-sdk';
import { RelationType } from 'matrix-js-sdk/lib/@types/event';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createPreferLiveHydrator } from '../../../event-store/cache/preferLiveHydrator';
import {
  buildPerTagStateKey,
  MINDROOM_THREAD_TAGS_EVENT,
} from '../../../event-store/threads/threadTags';
import { keepThreadReplyCounts } from '../../../matrix/client/threadReplyCounts';
import { useMatrixClient } from '../../../matrix/hooks/useMatrixClient';
import { installEventContentGuard } from '../../../matrix/protocol/untrustedContent';
import { registerScopedKnownEvent } from '../../../matrix/scopedKnownEvent';
import { allRoomsAtom } from '../../../matrix/state/roomList';
import { entrySearchText } from '../../all/allThreads.test.shared';
import * as threadIndex from '../crossRoomThreadIndex';
import { useCrossRoomThreadIndex } from '../useCrossRoomThreadIndex';

vi.mock('../../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: vi.fn() }));
vi.mock('../../../matrix/session/useSessionStore', () => ({
  useActiveSession: () => ({ sessionId: 'session', userId }),
}));

// The guard patches the SDK prototype for the lifetime of the test file, as it does in the app.
installEventContentGuard();

const userId = '@bob:example.org';
const roomId = '!deletions:example.org';

const sdkMessage = (id: string, ts: number, extraContent = {}) =>
  new MatrixEvent({
    event_id: id,
    room_id: roomId,
    sender: userId,
    origin_server_ts: ts,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: id, ...extraContent },
  });

const edit = (id: string, target: string, body: string, ts = 300) =>
  sdkMessage(id, ts, {
    body: `* ${body}`,
    'm.new_content': { msgtype: 'm.text', body },
    'm.relates_to': { rel_type: RelationType.Replace, event_id: target },
  });
const originalRoot = () => sdkMessage('$root', 100, { body: 'Check the seed tray' });

const rawRedaction = (target: string): IEvent => ({
  event_id: `$delete-${target}`,
  room_id: roomId,
  sender: userId,
  type: 'm.room.redaction',
  origin_server_ts: 500,
  redacts: target,
  content: { redacts: target },
  unsigned: {},
});

function Probe() {
  useCrossRoomThreadIndex();
  return null;
}

const flushScheduledWork = async () => {
  await act(async () => {
    await vi.runOnlyPendingTimersAsync();
  });
};

const startRedactionIndex = async (initialEvents: MatrixEvent[] = []) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room(roomId, mx, userId, { timelineSupport: true });
  room.updateMyMembership('join');
  const mapEvent = mx.getEventMapper();
  onTestFinished(keepThreadReplyCounts(mx));
  // Both initial and saved sync insert a new room's events before storing the room.
  const initial = initialEvents.map((event) => mapEvent(event.event));
  await room.addLiveEvents(initial, { addToState: false });
  mx.store.storeRoom(room);
  mx.emit(ClientEvent.Room, room);
  initial.forEach((event) => mx.emit(ClientEvent.Event, event));
  mx.reEmitter.reEmit(room.currentState, [RoomStateEvent.Events]);
  vi.mocked(useMatrixClient).mockReturnValue(mx);
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [roomId] });
  await act(async () => {
    const view = create(
      <Provider store={store}>
        <Probe />
      </Provider>
    );
    onTestFinished(async () => act(() => view.unmount()));
  });
  await flushScheduledWork();
  const entry = (id: string) =>
    store
      .get(threadIndex.crossRoomThreadIndexAtom)
      .entries.get(threadIndex.getCrossRoomThreadIndexKey(roomId, id));
  const add = async (...events: MatrixEvent[]) => {
    await act(async () =>
      room.addLiveEvents(
        events.map((event) => mapEvent(event.event)),
        { addToState: false }
      )
    );
    await flushScheduledWork();
  };
  const redaction = (target: string) => new MatrixEvent(rawRedaction(target));
  const tag = async () => {
    const event = new MatrixEvent({
      event_id: '$planning-tag',
      room_id: roomId,
      sender: userId,
      type: MINDROOM_THREAD_TAGS_EVENT,
      state_key: buildPerTagStateKey('$root', 'planning'),
      content: { set_by: userId, set_at: '2026-11-20T00:00:00Z' },
    });
    act(() => room.currentState.setStateEvents([event]));
    await flushScheduledWork();
  };
  return { add, entry, redaction, room, root: originalRoot(), tag };
};

describe('useCrossRoomThreadIndex redactions', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('drops a deleted tagged root without an SDK thread', async () => {
    const { add, entry, redaction, room, root, tag } = await startRedactionIndex();
    await add(root);
    await tag();
    expect(room.getThread('$root')).toBeNull();
    expect(entry('$root')?.rootPreviewText).toBe('Check the seed tray');

    await add(redaction('$root'));
    expect(entry('$root')).toBeUndefined();
  });

  it('drops a tagged root registered by a cached permalink when sync redacts it', async () => {
    const { add, entry, redaction, room, root, tag } = await startRedactionIndex();
    const { release } = registerScopedKnownEvent(room, root, { displayOnly: true });
    onTestFinished(() => release?.());
    await tag();
    expect(room.getTimelineForEvent('$root')).toBeNull();
    expect(entry('$root')?.rootPreviewText).toBe('Check the seed tray');

    const beforeRedaction = vi.fn();
    room.on(MatrixEventEvent.BeforeRedaction, beforeRedaction);
    await add(redaction('$root'));
    expect(root.isRedacted()).toBe(true);
    expect(beforeRedaction).not.toHaveBeenCalled();
    expect(entry('$root')).toBeUndefined();
  });

  it('keeps a deleted off-timeline tagged root with bundled replies and no SDK thread', async () => {
    const { entry, room, root, tag } = await startRedactionIndex();
    const reply = sdkMessage('$reply', 200, {
      'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' },
    });
    const threadBundle = { count: 1, latest_event: reply.event };
    root.setUnsigned({ 'm.relations': { [RelationType.Thread]: threadBundle } });
    const held = room.addKnownEvent(room.client.getEventMapper()(root.event));
    await tag();
    expect(room.getThread('$root')?.id).toBeUndefined();
    expect(entry('$root')?.rootPreviewText).toBe('Check the seed tray');

    const hydrate = createPreferLiveHydrator(room);
    await act(async () => {
      await hydrate({
        ...root.event,
        content: {},
        unsigned: { redacted_because: rawRedaction('$root') },
      });
    });
    await flushScheduledWork();
    expect(held.isRedacted()).toBe(true);
    expect(held.getServerAggregatedRelation(RelationType.Thread)).toEqual(threadBundle);
    expect(room.getThread('$root')?.id).toBeUndefined();
    expect(entry('$root')?.rootPreviewText).toBe('');
  });

  it.each(['off-timeline', 'from initial sync'])(
    'drops an indexed standalone root %s when hydration learns its tombstone in place',
    async (source) => {
      const { entry, room, root, tag } = await startRedactionIndex(
        source === 'from initial sync' ? [originalRoot()] : []
      );
      const held =
        room.findEventById('$root') ?? room.addKnownEvent(room.client.getEventMapper()(root.event));
      await tag();
      expect(room.getThread('$root')).toBeNull();
      expect(entry('$root')?.rootPreviewText).toBe('Check the seed tray');

      const onRedaction = vi.fn();
      room.on(RoomEvent.Redaction, onRedaction);
      const hydrate = createPreferLiveHydrator(room);
      await act(async () => {
        const tombstone = await hydrate({
          ...root.event,
          content: {},
          unsigned: { redacted_because: rawRedaction('$root') },
        });
        expect(tombstone).toBe(held);
      });
      await flushScheduledWork();

      expect(held.isRedacted()).toBe(true);
      expect(onRedaction).not.toHaveBeenCalled();
      expect(entry('$root')).toBeUndefined();
    }
  );

  it.each(['live sync', 'initial sync'])(
    'restores older and original text as edits from %s are deleted',
    async (source) => {
      const events = [
        originalRoot(),
        edit('$first-edit', '$root', 'Check the seedlings'),
        edit('$edit', '$root', 'Check the greenhouse', 400),
      ];
      const { add, entry, redaction, room, tag } = await startRedactionIndex(
        source === 'initial sync' ? events : []
      );
      if (source === 'live sync') await add(...events);
      await tag();
      expect(entry('$root')?.rootPreviewText).toBe('Check the greenhouse');

      await add(redaction('$edit'));
      expect.soft(entry('$root')?.rootPreviewText).toBe('Check the seedlings');
      await add(redaction('$first-edit'));
      expect(room.findEventById('$root')?.getContent().body).toBe('Check the seed tray');
      expect(entry('$root')?.rootPreviewText).toBe('Check the seed tray');
    }
  );

  it('restores the original text of a tagged main-timeline reply to an unloaded message', async () => {
    const { add, entry, redaction, room, tag } = await startRedactionIndex();
    await add(
      sdkMessage('$root', 100, {
        body: 'Water the seed tray',
        'm.relates_to': { 'm.in_reply_to': { event_id: '$unloaded-parent' } },
      })
    );
    await tag();
    expect(room.getThread('$root')).toBeNull();
    await add(edit('$edit', '$root', 'Water the seedlings'));
    expect(entry('$root')?.rootPreviewText).toBe('Water the seedlings');

    await add(redaction('$edit'));
    expect(room.findEventById('$root')?.getContent().body).toBe('Water the seed tray');
    expect(entry('$root')?.rootPreviewText).toBe('Water the seed tray');
  });

  it('does not rebuild an indexed root again when the SDK applies a new edit', async () => {
    const { add, entry, room, root, tag } = await startRedactionIndex();
    await add(root);
    await tag();
    const held = room.findEventById('$root')!;
    // Let Timeline finish its rebuild before the SDK's asynchronous replacement is applied.
    const apply = vi.spyOn(held, 'makeReplaced').mockImplementationOnce(() => {});
    const rebuild = vi.spyOn(threadIndex, 'buildCrossRoomThreadIndexEntry');
    onTestFinished(() => rebuild.mockRestore());
    await add(edit('$edit', '$root', 'Check the seedlings'));
    expect(entry('$root')?.rootPreviewText).toBe('Check the seedlings');
    expect(rebuild).toHaveBeenCalledTimes(1);
    const replacement = apply.mock.calls[0]?.[0];
    expect(replacement?.getId()).toBe('$edit');
    apply.mockRestore();
    await act(async () => held.makeReplaced(replacement));
    await flushScheduledWork();
    expect(rebuild).toHaveBeenCalledTimes(1);
  });

  it('restores the original text after a bundled-only edit is deleted', async () => {
    const { add, entry, redaction, room, root, tag } = await startRedactionIndex();
    const bundled = edit('$edit', '$root', 'Check the greenhouse');
    root.setUnsigned({ 'm.relations': { [RelationType.Replace]: bundled.event } });
    await add(root);
    await tag();
    expect(room.getThread('$root')).toBeNull();
    expect(room.findEventById('$edit')).toBeUndefined();
    expect(entry('$root')?.rootPreviewText).toBe('Check the greenhouse');

    await add(redaction('$edit'));
    expect(entry('$root')?.rootPreviewText).toBe('Check the seed tray');
  });

  it('keeps the replies when their root is deleted and drops text when a reply edit is deleted', async () => {
    const { add, entry, redaction, root } = await startRedactionIndex();
    await add(
      root,
      sdkMessage('$reply', 200, {
        body: 'The seeds have sprouted',
        'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' },
      })
    );
    await add(edit('$edit', '$reply', 'The sprouts need water'));
    expect(entrySearchText(entry('$root')!)).toContain('the sprouts need water');

    await add(redaction('$root'));
    expect(entry('$root')?.rootPreviewText).toBe('');
    expect(entrySearchText(entry('$root')!)).toContain('the sprouts need water');
    await add(redaction('$edit'));
    expect(entrySearchText(entry('$root')!)).not.toContain('the sprouts need water');
    expect(entrySearchText(entry('$root')!)).toContain('the seeds have sprouted');

    await add(redaction('$reply'));
    expect(entry('$root')).toBeUndefined();
  });

  it.each([
    { source: 'live sync', count: 1, remainingPreview: undefined },
    { source: 'live sync', count: 2, remainingPreview: '' },
    { source: 'startup sync', count: 1, remainingPreview: undefined },
  ])(
    'keeps a deleted root in an unopened thread only while replies remain ($source, count $count)',
    async ({ source, count, remainingPreview }) => {
      const previousSupport = Thread.hasServerSideSupport;
      Thread.hasServerSideSupport = FeatureSupport.Stable;
      onTestFinished(() => {
        Thread.hasServerSideSupport = previousSupport;
      });
      const root = originalRoot();
      const reply = sdkMessage('$reply', 200, {
        'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' },
      });
      root.setUnsigned({
        'm.relations': { [RelationType.Thread]: { count, latest_event: reply.event } },
      });
      const { add, entry, redaction, room } = await startRedactionIndex(
        source === 'startup sync' ? [root] : []
      );
      if (source === 'live sync') await add(root);
      const thread = room.getThread('$root');
      expect(thread?.length).toBe(count);
      expect(thread?.initialEventsFetched).toBe(false);
      expect(thread?.events.map((event) => event.getId())).toEqual(['$root']);
      expect(thread?.replyToEvent?.getId()).toBe('$reply');
      expect(entry('$root')?.rootPreviewText).toBe('Check the seed tray');

      await add(redaction('$root'));
      expect(entry('$root')?.rootPreviewText).toBe('');
      expect(entry('$root')?.threadRecord.status.replyCount).toBe(count);

      await add(redaction('$reply'));
      expect(thread?.replyToEvent?.isRedacted()).toBe(true);
      expect(thread?.length).toBe(count - 1);
      expect(entry('$root')?.rootPreviewText).toBe(remainingPreview);
    }
  );
});
