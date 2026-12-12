// @vitest-environment jsdom
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import {
  EventType,
  MatrixEvent,
  MsgType,
  RelationType,
  type IContent,
  type Room,
} from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveEditableRevisionState, useEditableContent } from './useEditableContent';

vi.mock('../../matrix/hooks/useMatrixClient', () => {
  const mx = {};
  return { useMatrixClient: () => mx };
});

afterEach(cleanup);

const base = { msgtype: MsgType.Image, body: 'old.png', url: 'mxc://example.org/original' };
const latest = { msgtype: MsgType.File, body: 'new.pdf', url: 'mxc://example.org/replacement' };
const text = { msgtype: MsgType.Text, body: 'Edited text' };
const longText = {
  ...latest,
  body: 'Edited long-text preview',
  'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
};
const sender = '@me:example.org';
const roomId = '!room:example.org';
const edit = (
  event_id: string,
  origin_server_ts: number,
  type = EventType.RoomMessage,
  content: IContent = latest
) =>
  new MatrixEvent({
    event_id,
    sender,
    room_id: roomId,
    type,
    origin_server_ts,
    content: {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: '$target' },
      ...(type === EventType.RoomMessage ? { 'm.new_content': content } : {}),
    },
  });
const target = (thread: boolean, bundled?: MatrixEvent, content: IContent = base) =>
  new MatrixEvent({
    event_id: '$target',
    sender,
    room_id: roomId,
    type: EventType.RoomMessage,
    origin_server_ts: 1,
    content: {
      ...content,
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

describe.each(['undecrypted', 'pending decryption'])('with a newer edit that is %s', (kind) => {
  const resolve = (original: IContent, content: IContent) => {
    const readable = edit('$readable', 2, EventType.RoomMessage, content);
    const unreadable = edit('$unreadable', 3, EventType.RoomMessageEncrypted);
    if (kind === 'undecrypted') vi.spyOn(unreadable, 'isDecryptionFailure').mockReturnValue(true);
    const room = makeRoom(undefined, timelineSet(readable, unreadable));
    return resolveEditableRevisionState(
      room as unknown as Room,
      target(false, undefined, original)
    );
  };

  it.each([
    ['text', text],
    ['long text', longText],
  ])('resolves the latest readable %s revision', (_, content) => {
    expect(resolve({ ...content, body: 'Original preview' }, content)).toMatchObject({
      content,
      revision: { id: '$readable' },
    });
  });

  it.each([
    ['original and latest content', base, latest],
    ['only the original content', base, text],
    ['only the latest readable content', text, latest],
  ])('does not expose a stale revision when %s is media', (_, original, content) => {
    expect(resolve(original, content)).toBeUndefined();
  });
});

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
