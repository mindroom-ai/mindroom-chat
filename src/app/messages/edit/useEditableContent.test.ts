// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { EventType, MatrixEvent, MsgType, RelationType, type Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { useEditableContent } from './useEditableContent';

vi.mock('../../matrix/hooks/useMatrixClient', () => {
  const mx = {};
  return { useMatrixClient: () => mx };
});

afterEach(cleanup);

const base = { msgtype: MsgType.Image, body: 'old.png', url: 'mxc://example.org/original' };
const latest = { msgtype: MsgType.File, body: 'new.pdf', url: 'mxc://example.org/replacement' };
const sender = '@me:example.org';
const roomId = '!room:example.org';
const edit = (event_id: string, origin_server_ts: number, type = EventType.RoomMessage) =>
  new MatrixEvent({
    event_id,
    sender,
    room_id: roomId,
    type,
    origin_server_ts,
    content: {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: '$target' },
      ...(type === EventType.RoomMessage ? { 'm.new_content': latest } : {}),
    },
  });
const target = (thread: boolean, bundled?: MatrixEvent) =>
  new MatrixEvent({
    event_id: '$target',
    sender,
    room_id: roomId,
    type: EventType.RoomMessage,
    origin_server_ts: 1,
    content: {
      ...base,
      ...(thread ? { 'm.relates_to': { rel_type: RelationType.Thread, event_id: '$thread' } } : {}),
    },
    unsigned: bundled ? { 'm.relations': { 'm.replace': bundled.event } } : {},
  });
const timelineSet = (...edits: MatrixEvent[]) => ({
  relations: { getChildEventsForEvent: () => ({ getRelations: () => edits }) },
});
const makeRoom = (
  threadSet?: ReturnType<typeof timelineSet>,
  eventSet?: ReturnType<typeof timelineSet>,
  mainSet = timelineSet()
) => ({
  getThread: vi.fn(() => threadSet && { getUnfilteredTimelineSet: () => threadSet }),
  getTimelineForEvent: vi.fn(() => eventSet && { getTimelineSet: () => eventSet }),
  getUnfilteredTimelineSet: vi.fn(() => mainSet),
});

it('exposes the original event as the revision when the message has not been edited', async () => {
  const room = makeRoom();
  const event = target(false);
  const { result } = renderHook(() => useEditableContent(room as unknown as Room, event));
  await waitFor(() =>
    expect(result.current).toEqual({
      content: base,
      revision: { event, id: '$target' },
      failed: false,
    })
  );
});

it('opens a thread reply from the relations in its thread timeline', async () => {
  const room = makeRoom(timelineSet(edit('$threadEdit', 2)));
  const event = target(true);
  const { result } = renderHook(() => useEditableContent(room as unknown as Room, event));
  await waitFor(() =>
    expect(result.current).toMatchObject({
      content: latest,
      revision: { id: '$threadEdit' },
      failed: false,
    })
  );
  expect(room.getThread).toHaveBeenCalledWith('$thread');
  expect(room.getTimelineForEvent).not.toHaveBeenCalled();
});

it('opens a thread root from an unbundled edit in the main timeline', async () => {
  // The SDK's per-event lookup can also pick the thread timeline for the root.
  const threadSet = timelineSet();
  const room = makeRoom(threadSet, threadSet, timelineSet(edit('$rootEdit', 2)));
  const event = target(false);
  event.setThreadId('$target');
  const { result } = renderHook(() => useEditableContent(room as unknown as Room, event));
  await waitFor(() =>
    expect(result.current).toMatchObject({
      content: latest,
      revision: { id: '$rootEdit' },
      failed: false,
    })
  );
  expect(room.getThread).not.toHaveBeenCalled();
  expect(room.getTimelineForEvent).not.toHaveBeenCalled();
});

it('finds a server bundle even without a thread or event timeline', async () => {
  const room = makeRoom();
  const event = target(true, edit('$bundle', 2));
  const { result } = renderHook(() => useEditableContent(room as unknown as Room, event));
  await waitFor(() =>
    expect(result.current).toMatchObject({
      content: latest,
      revision: { id: '$bundle' },
      failed: false,
    })
  );
  expect(room.getUnfilteredTimelineSet).toHaveBeenCalledOnce();
});

it.each(['failed', 'pending'])(
  'does not expose a stale revision while a newer edit is %s',
  async (kind) => {
    const unreadable = edit('$unreadable', 3, EventType.RoomMessageEncrypted);
    if (kind === 'failed') vi.spyOn(unreadable, 'isDecryptionFailure').mockReturnValue(true);
    const room = makeRoom(undefined, timelineSet(edit('$readable', 2), unreadable));
    const event = target(false);
    const { result } = renderHook(() => useEditableContent(room as unknown as Room, event));
    await waitFor(() => expect(result.current).toEqual({ failed: true }));
  }
);

it('does not block a readable edit because of an older undecrypted edit', async () => {
  const unreadable = edit('$unreadable', 2, EventType.RoomMessageEncrypted);
  const room = makeRoom(undefined, timelineSet(unreadable, edit('$readable', 3)));
  const event = target(false);
  const { result } = renderHook(() => useEditableContent(room as unknown as Room, event));
  await waitFor(() =>
    expect(result.current).toMatchObject({
      content: latest,
      revision: { id: '$readable' },
      failed: false,
    })
  );
});
