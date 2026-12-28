// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import {
  ClientEvent,
  createClient,
  EventStatus,
  KnownMembership,
  MatrixEvent,
  MatrixEventEvent,
  type MatrixClient,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { getDefaultStore } from 'jotai';
import { useLayoutEffect } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { getEventAttachmentOwner } from '../matrix/protocol/eventAttachments';
import { describeAttachment } from '../messages/viewers/attachmentDock';
import {
  conversationKey,
  conversationPanelsAtom,
  useBindConversationPanels,
  useConversationPanel,
} from '../navigation/conversationPanels';
import { MAX_DOCKED_TABS, useAttachmentTabs } from './useAttachmentTabs';
import { forgetAccountState } from '../shell/accountState';

const userId = '@reader:example.org';
const client = createClient({ baseUrl: 'https://example.org', userId });
const createRoom = (name: string) => new Room(`!${name}:example.org`, client, userId);
const file = (room: Room, n: number) =>
  describeAttachment(
    {
      url: `mxc://example.org/fixture${n}`,
      mimeType: 'text/html',
      owner: { roomId: room.roomId, eventId: `$file${n}`, revisionTs: 0 },
    },
    'html',
    `fixture${n}.html`
  );

afterEach(() => {
  cleanup();
  getDefaultStore().set(conversationPanelsAtom, {});
});

function useFixtureTabs(mx: MatrixClient, room: Room) {
  useLayoutEffect(() => {
    const events: (RoomEvent.Redaction | RoomEvent.MyMembership)[] = [
      RoomEvent.Redaction,
      RoomEvent.MyMembership,
    ];
    mx.reEmitter.reEmit(room, events);
    return () => mx.reEmitter.stopReEmitting(room, events);
  }, [mx, room]);
  useBindConversationPanels(mx);
  const [panel, update] = useConversationPanel(mx.getSafeUserId(), conversationKey(room.roomId));
  return useAttachmentTabs(room, panel, update);
}

it('keeps tabs on room return, closes the popout, and starts the next account without tabs', () => {
  const alpha = createRoom('alpha');
  const beta = createRoom('beta');
  const commits: string[][] = [];
  const { result, rerender } = renderHook(
    ({ room, mx }) => {
      const dock = useFixtureTabs(mx, room);
      useLayoutEffect(() => {
        commits.push([
          ...(dock.poppedOut ? [dock.poppedOut.descriptor.name] : []),
          ...dock.tabs.map((tab) => tab.descriptor.name),
        ]);
      });
      return dock;
    },
    { initialProps: { room: alpha, mx: client } }
  );
  act(() => {
    result.current.dock(file(alpha, 1));
    result.current.dock(file(alpha, 2));
    result.current.popOutActive();
  });
  expect(commits.at(-1)).toEqual(['fixture2.html', 'fixture1.html']);
  commits.length = 0;
  rerender({ room: beta, mx: client });
  expect(commits).toEqual([[]]);
  rerender({ room: alpha, mx: client });
  expect(result.current.tabs.map(({ descriptor }) => descriptor.name)).toEqual(['fixture1.html']);
  expect(result.current.poppedOut).toBeUndefined();

  const otherUser = '@other:example.org';
  const otherClient = createClient({ baseUrl: 'https://example.org', userId: otherUser });
  commits.length = 0;
  act(() => {
    forgetAccountState(getDefaultStore());
    rerender({ room: new Room(alpha.roomId, otherClient, otherUser), mx: otherClient });
  });
  expect(commits).toEqual([[]]);
});

it('deduplicates and updates the mode; the 13th dock evicts the least recently used inactive tab', () => {
  const room = createRoom('test');
  const { result } = renderHook(() => useFixtureTabs(client, room));
  const files = Array.from({ length: MAX_DOCKED_TABS }, (_, index) => file(room, index));
  const [first, second, third] = [file(room, 0), file(room, 1), file(room, 2)];
  const extra = file(room, MAX_DOCKED_TABS);
  act(() => files.forEach((descriptor) => result.current.dock(descriptor)));
  const firstId = result.current.tabs[0]?.id;
  act(() => {
    result.current.dock(file(room, 0), 'raw');
    result.current.select(third.key);
    result.current.dock(extra);
  });
  expect(result.current.tabs).toHaveLength(12);
  expect(result.current.tabs.some((tab) => tab.descriptor.key === second.key)).toBe(false);
  expect(result.current.tabs[0]).toMatchObject({ id: firstId, descriptor: first, mode: 'raw' });
  expect(result.current.tabs[1]?.descriptor).toEqual(third);
  expect(result.current.activeTab?.descriptor).toBe(extra);
});

it('preserves mode through pop-out and re-dock, and evicts redacted or left-room attachments', () => {
  const room = createRoom('test');
  room.updateMyMembership(KnownMembership.Join);
  const { result, unmount } = renderHook(() => useFixtureTabs(client, room));
  const first = file(room, 1);
  const second = file(room, 2);
  act(() => {
    result.current.dock(first, 'raw');
    result.current.popOutActive();
  });
  const popped = result.current.poppedOut;
  expect(popped).toMatchObject({ descriptor: first, mode: 'raw' });
  expect(result.current.activeTab).toBeUndefined();
  act(() => {
    result.current.setMode(first.key, 'rendered');
    result.current.dock(first);
    result.current.dock(second, 'raw');
    result.current.popOutActive();
  });
  expect(result.current.activeTab).toMatchObject({ ...popped, mode: 'rendered' });
  expect(result.current.poppedOut).toMatchObject({ descriptor: second, mode: 'raw' });
  const redact = (eventId: string) =>
    act(() => {
      room.emit(
        MatrixEventEvent.BeforeRedaction,
        new MatrixEvent({ event_id: eventId }),
        new MatrixEvent()
      );
    });
  redact('$file2');
  expect(result.current.poppedOut).toBeUndefined();
  redact('$file1');
  expect(result.current.tabs).toEqual([]);
  // The canvas panel relies on this listener for deletions of another copy of its request.
  const key = conversationKey(room.roomId, '$thread');
  const event = new MatrixEvent({ event_id: '$canvas' });
  act(() => getDefaultStore().set(conversationPanelsAtom, { [key]: { kind: 'canvas', event } }));
  redact('$canvas');
  expect(getDefaultStore().get(conversationPanelsAtom)[key]).toBeNull();
  act(() => {
    result.current.dock(second);
    room.updateMyMembership(KnownMembership.Leave);
  });
  expect(result.current.activeTab).toBeUndefined();
  unmount();
  expect(room.listenerCount(MatrixEventEvent.BeforeRedaction)).toBe(0);
  expect(room.listenerCount(RoomEvent.Redaction)).toBe(0);
});

it.each([
  ['docked tab', false],
  ['popped-out attachment', true],
] as const)('evicts a %s when the SDK redacts an initial-sync attachment', async (_, popOut) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room('!initial-sync:example.org', mx, userId);
  const descriptor = file(room, 1);
  const map = mx.getEventMapper({ decrypt: false });
  // Initial sync maps events before storing the room, so this event doesn't re-emit
  // BeforeRedaction on the room.
  const message = map({
    event_id: '$file1',
    room_id: room.roomId,
    sender: userId,
    type: 'm.room.message',
    content: { msgtype: 'm.file', body: descriptor.name, url: descriptor.source.url },
  });
  mx.store.storeRoom(room);
  await room.addLiveEvents([message], { addToState: false });
  const beforeRedaction = vi.fn();
  room.on(MatrixEventEvent.BeforeRedaction, beforeRedaction);
  const { result } = renderHook(() => useFixtureTabs(mx, room));
  act(() => {
    result.current.dock(descriptor);
    if (popOut) result.current.popOutActive();
  });
  const shown = popOut ? result.current.poppedOut : result.current.activeTab;
  expect(shown?.descriptor).toBe(descriptor);

  await act(async () => {
    await room.addLiveEvents(
      [
        map({
          event_id: '$redaction',
          room_id: room.roomId,
          sender: userId,
          type: 'm.room.redaction',
          redacts: '$file1',
          content: {},
        }),
      ],
      { addToState: false }
    );
  });

  expect(message.isRedacted()).toBe(true);
  expect(beforeRedaction).not.toHaveBeenCalled();
  expect(result.current.tabs).toEqual([]);
  expect(result.current.poppedOut).toBeUndefined();
});

it('evicts attachments of cached replies on the SDK client announcement when no room event fires', async () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room('!cached-thread:example.org', mx, userId);
  mx.store.storeRoom(room);
  const onRoomRedaction = vi.fn();
  room.on(RoomEvent.Redaction, onRoomRedaction);
  const first = file(room, 1);
  const second = file(room, 2);
  const kept = file(room, 3);
  await room.addLiveEvents(
    [
      new MatrixEvent({
        event_id: '$file3',
        room_id: room.roomId,
        sender: userId,
        type: 'm.room.message',
        content: { msgtype: 'm.file', body: kept.name, url: kept.source.url },
      }),
    ],
    { addToState: false }
  );
  const { result, unmount } = renderHook(() => useFixtureTabs(mx, room));
  act(() => {
    result.current.dock(kept);
    result.current.dock(first);
    result.current.dock(second);
    result.current.popOutActive();
  });

  const redact = (n: number, roomId = room.roomId) =>
    new MatrixEvent({
      event_id: `$redaction${n}`,
      room_id: roomId,
      sender: userId,
      type: 'm.room.redaction',
      redacts: `$file${n}`,
      content: { redacts: `$file${n}` },
    });
  const pending = redact(1);
  pending.setStatus(EventStatus.SENDING);
  act(() => {
    mx.emit(ClientEvent.Event, pending);
    mx.emit(ClientEvent.Event, redact(2, '!other:example.org'));
  });
  expect(result.current.activeTab?.descriptor).toBe(first);
  expect(result.current.poppedOut?.descriptor).toBe(second);

  // Only the cache-backed view has these replies, not the SDK room. Sync processes
  // the redactions through the room before announcing them to the client.
  expect(room.findEventById('$file1')).toBeUndefined();
  expect(room.findEventById('$file2')).toBeUndefined();
  const redactions = [redact(1), redact(2)];
  const denied = new MatrixEvent({ ...redact(3).event, sender: '@other:elsewhere.org' });
  await act(async () => {
    await room.addLiveEvents([...redactions, denied], { addToState: false });
    expect(denied.getAssociatedId()).toBeUndefined();
    mx.emit(ClientEvent.Event, denied);
    for (const event of redactions) {
      expect(room.findEventById(event.getId()!)).toBeUndefined();
      mx.emit(ClientEvent.Event, event);
    }
  });

  expect(onRoomRedaction).not.toHaveBeenCalled();
  expect(result.current.tabs.map((tab) => tab.descriptor)).toEqual([kept]);
  expect(result.current.poppedOut).toBeUndefined();
  unmount();
  expect(mx.listenerCount(ClientEvent.Event)).toBe(0);
});

it.each([
  ['docked tab', false],
  ['popped-out attachment', true],
] as const)('evicts the %s of a redacted replacement but keeps the original', async (_, popOut) => {
  const room = createRoom('edited-attachment');
  const original = file(room, 1);
  const message = {
    room_id: room.roomId,
    sender: userId,
    type: 'm.room.message',
    origin_server_ts: 1,
    content: { msgtype: 'm.file', body: original.name, url: original.source.url },
  };
  const root = new MatrixEvent({ ...message, event_id: '$file1' });
  const editedUrl = 'mxc://example.org/edited';
  const edit = new MatrixEvent({
    ...message,
    event_id: '$edit',
    origin_server_ts: 2,
    content: {
      ...message.content,
      'm.relates_to': { rel_type: 'm.replace', event_id: '$file1' },
      'm.new_content': { ...message.content, url: editedUrl },
    },
  });
  await room.addLiveEvents([root, edit], { addToState: false });
  const owner = getEventAttachmentOwner(edit, root);
  expect(owner).toMatchObject({ eventId: '$file1', revisionId: '$edit' });
  const edited = describeAttachment(
    { ...original.source, owner, url: editedUrl },
    'html',
    'edited.html'
  );
  const { result } = renderHook(() => useFixtureTabs(client, room));
  act(() => {
    result.current.dock(original);
    result.current.dock(edited);
    if (popOut) result.current.popOutActive();
  });
  await act(async () => {
    await room.addLiveEvents(
      [
        new MatrixEvent({
          ...message,
          event_id: '$redaction',
          origin_server_ts: 3,
          type: 'm.room.redaction',
          redacts: '$edit',
          content: {},
        }),
      ],
      { addToState: false }
    );
  });
  expect(edit.isRedacted()).toBe(true);
  expect(result.current.tabs.map((tab) => tab.descriptor)).toEqual([original]);
  expect(result.current.activeTab?.descriptor).toBe(original);
  expect(result.current.poppedOut).toBeUndefined();
});
